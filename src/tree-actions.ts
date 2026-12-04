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
  const names=columns.map(c=>quoteIdent(c.name,driver));
  const pks=columns.filter(c=>c.primaryKey);
  const keyCols=pks.length?pks:columns.slice(0,1);
  const whereClause=keyCols.length
    ?keyCols.map(c=>`${quoteIdent(c.name,driver)} = :${c.name}`).join(' AND ')
    :'1 = 0';

  if(kind==='select'){
    const cols=names.length?names.join(', '):'*';
    return selectLimited(driver,target,cols,200)+';\n';
  }
  if(kind==='insert'){
    const insertCols=columns.filter(c=>!(c.primaryKey&&c.default));
    const chosen=insertCols.length?insertCols:columns;
    const cols=chosen.map(c=>quoteIdent(c.name,driver)).join(', ');
    const vals=chosen.map(c=>`:${c.name}`).join(', ');
    return `INSERT INTO ${target} (${cols})\nVALUES (${vals});\n`;
  }
  if(kind==='update'){
    const nonPk=columns.filter(c=>!c.primaryKey);
    const chosen=nonPk.length?nonPk:columns;
    const sets=chosen.map(c=>`  ${quoteIdent(c.name,driver)} = :${c.name}`).join(',\n');
    return `UPDATE ${target}\nSET\n${sets}\nWHERE ${whereClause};\n`;
  }
  return `DELETE FROM ${target}\nWHERE ${whereClause};\n`;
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
