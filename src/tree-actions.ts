import type {DetailColumn,Driver,SourceFolder} from './sidecar';
import {qualifiedName,quoteIdent,selectLimited} from './dialect';

export type ScriptKind='select'|'insert'|'update'|'delete';

/** Generates a dialect-aware starter SQL script for a table. */
export function generateTableScript(
  kind:ScriptKind,
  driver:Driver,
  schema:string,
  table:string,
  columns:DetailColumn[]
):string {
  const target=qualifiedName(driver,schema,table);
  const quote=(c:DetailColumn)=>quoteIdent(c.name,driver);
  if(kind==='select')return selectLimited(driver,target,columns.map(quote).join(', ')||'*',200)+';\n';

  // The parameter tokenizer accepts bare words only. Reserve existing names
  // before assigning aliases so a quoted column never borrows another value.
  const valid=(name:string)=>/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(name);
  const used=new Set(columns.map(c=>c.name).filter(valid).map(n=>n.toLowerCase()));
  const params=new Map(columns.map((c,i)=>{
    let name=c.name;
    if(!valid(name)){
      name='p'+(i+1);
      while(used.has(name.toLowerCase()))name+='_';
      used.add(name.toLowerCase());
    }
    return [c,':'+name];
  }));
  const assign=(c:DetailColumn)=>`${quote(c)} = ${params.get(c)}`;
  if(kind==='insert'){
    const chosen=columns.filter(c=>!c.generated&&!c.autoIncrement&&!(c.primaryKey&&c.default));
    if(!chosen.length){
      if(!columns.length)throw new Error('No column metadata available for INSERT.');
      if(driver==='mysql')return `INSERT INTO ${target} () VALUES ();\n`;
      if(driver==='oracle'||driver==='clickhouse')throw new Error('No writable columns available for INSERT.');
      return `INSERT INTO ${target} DEFAULT VALUES;\n`;
    }
    return `INSERT INTO ${target} (${chosen.map(quote).join(', ')})\nVALUES (${chosen.map(c=>params.get(c)).join(', ')});\n`;
  }
  const keys=columns.filter(c=>c.primaryKey);
  const where=keys.length?keys.map(assign).join(' AND '):'1 = 0';
  if(kind==='update'){
    const chosen=columns.filter(c=>!c.primaryKey&&!c.generated&&!c.autoIncrement&&!c.mutationKey);
    if(!chosen.length)throw new Error('No writable non-key columns available for UPDATE.');
    const sets=chosen.map(c=>'  '+assign(c)).join(',\n');
    const verb=driver==='clickhouse'?`ALTER TABLE ${target} UPDATE`:`UPDATE ${target}\nSET`;
    return `${verb}\n${sets}\nWHERE ${where};\n`;
  }
  const verb=driver==='clickhouse'?`ALTER TABLE ${target} DELETE`:`DELETE FROM ${target}`;
  return `${verb}\nWHERE ${where};\n`;
}

/** Dialect-aware TRUNCATE statement (SQLite uses DELETE FROM). */
export function truncateTableSql(driver:Driver,schema:string,table:string):string {
  const target=qualifiedName(driver,schema,table);
  return driver==='sqlite'?`DELETE FROM ${target};`:`TRUNCATE TABLE ${target};`;
}

/** Dialect-aware DROP TABLE / VIEW statement. */
export function dropTableSql(driver:Driver,schema:string,table:string,tableKind:string):string {
  const target=qualifiedName(driver,schema,table);
  const objectType=tableKind==='view'?'VIEW':'TABLE';
  return `DROP ${objectType} ${target};`;
}

/** Dialect-aware RENAME TABLE statement. */
export function renameTableSql(driver:Driver,schema:string,table:string,newName:string):string {
  const target=qualifiedName(driver,schema,table);
  const nextIdent=quoteIdent(newName,driver);
  if(driver==='sqlServer'){
    const raw=`${schema?schema+'.':''}${table}`.replace(/'/g,"''");
    return `EXEC sp_rename N'${raw}', N'${newName.replace(/'/g,"''")}';`;
  }
  if(driver==='mysql'||driver==='clickhouse'){
    return `RENAME TABLE ${target} TO ${qualifiedName(driver,schema,newName)};`;
  }
  return `ALTER TABLE ${target} RENAME TO ${nextIdent};`;
}

/** PostgreSQL CREATE DATABASE / DROP DATABASE SQL. */
export function createDatabaseSql(name:string,template?:string):string {
  const ident=quoteIdent(name,'postgres');
  return template?`CREATE DATABASE ${ident} TEMPLATE ${quoteIdent(template,'postgres')};`:`CREATE DATABASE ${ident};`;
}

export function dropDatabaseSql(name:string):string {
  return `DROP DATABASE ${quoteIdent(name,'postgres')};`;
}

// --- Pure connection folder state helpers ---

export function addFolder(folders:SourceFolder[],id:string,name:string):SourceFolder[] {
  const trimmed=name.trim();
  if(!trimmed)throw new Error('Enter a folder name.');
  if(folders.some(f=>f.name.toLowerCase()===trimmed.toLowerCase()))throw new Error(`Folder “${trimmed}” already exists.`);
  const order=folders.reduce((max,f)=>Math.max(max,f.order),-1)+1;
  return [...folders,{id,name:trimmed,order,sources:[]}];
}

export function renameFolder(folders:SourceFolder[],folderId:string,name:string):SourceFolder[] {
  const trimmed=name.trim();
  if(!trimmed)throw new Error('Enter a folder name.');
  if(folders.some(f=>f.id!==folderId&&f.name.toLowerCase()===trimmed.toLowerCase()))throw new Error(`Folder “${trimmed}” already exists.`);
  return folders.map(f=>f.id===folderId?{...f,name:trimmed}:f);
}

export function deleteFolder(folders:SourceFolder[],folderId:string):SourceFolder[] {
  return folders.filter(f=>f.id!==folderId);
}

/** Moves a source into `folderId` (or to root when `folderId` is `undefined`). */
export function moveSourceToFolder(folders:SourceFolder[],sourceId:string,folderId?:string):SourceFolder[] {
  return folders.map(f=>{
    const cleaned=f.sources.filter(id=>id!==sourceId);
    if(f.id===folderId)return {...f,sources:[...cleaned,sourceId]};
    return {...f,sources:cleaned};
  });
}

/** Removes a deleted source id from every folder. */
export function pruneSourceFromFolders(folders:SourceFolder[],sourceId:string):SourceFolder[] {
  return folders.map(f=>({...f,sources:f.sources.filter(id=>id!==sourceId)}));
}

/** Case-insensitive multi-token search matcher for table/object names. */
export function matchesNameSearch(name:string,query:string):boolean {
  const tokens=query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if(!tokens.length)return true;
  const hay=name.toLowerCase();
  return tokens.every(token=>hay.includes(token));
}

/** Filters and ranks named items (exact > prefix > substring, preserving order on ties). */
export function filterNamedItems<T extends {name:string}>(items:readonly T[],query:string):T[] {
  const trimmed=query.trim().toLowerCase();
  if(!trimmed)return [...items];
  const tokens=trimmed.split(/\s+/).filter(Boolean);
  const scored:Array<{item:T;rank:number;index:number}>=[];
  for(let index=0;index<items.length;index++){
    const item=items[index];
    const hay=item.name.toLowerCase();
    if(!tokens.every(token=>hay.includes(token)))continue;
    const rank=hay===trimmed?0:hay.startsWith(trimmed)?1:2;
    scored.push({item,rank,index});
  }
  scored.sort((a,b)=>a.rank-b.rank||a.index-b.index);
  return scored.map(x=>x.item);
}
