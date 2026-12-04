import type {DetailColumn,DetailIndex,Driver,ForeignKey,TableDetails} from './sidecar';
import {qualifiedName,quoteIdent} from './dialect';

export type SchemaTableSnapshot={name:string;kind:string;details:TableDetails};
export type DiffStatus='added'|'removed'|'modified'|'same';

export type ColumnDiff={
  name:string;
  status:DiffStatus;
  left?:DetailColumn;
  right?:DetailColumn;
  changes:string[];
};

export type IndexDiff={
  name:string;
  status:DiffStatus;
  left?:DetailIndex;
  right?:DetailIndex;
  changes:string[];
};

export type FkDiff={
  signature:string;
  status:'added'|'removed'|'same';
  fk:ForeignKey;
};

export type TableDiff={
  name:string;
  status:DiffStatus;
  leftKind?:string;
  rightKind?:string;
  columns:ColumnDiff[];
  indexes:IndexDiff[];
  foreignKeys:FkDiff[];
  migrationSql:string[];
};

export type SchemaDiffReport={
  leftLabel:string;
  rightLabel:string;
  targetDriver:Driver;
  targetSchema:string;
  tables:TableDiff[];
  summary:{added:number;removed:number;modified:number;same:number};
  fullSql:string;
};

const normType=(t:string)=>t.trim().toLowerCase().replace(/\s+/g,' ');
const fkSig=(fk:ForeignKey)=>`(${fk.columns.join(',')}) -> ${fk.refSchema}.${fk.refTable}(${fk.refColumns.join(',')})`;

function colDef(col:DetailColumn,driver:Driver):string {
  const parts=[quoteIdent(col.name,driver),col.dataType||'TEXT'];
  if(!col.nullable)parts.push('NOT NULL');
  if(col.default!==null&&col.default!=='')parts.push('DEFAULT '+col.default);
  return parts.join(' ');
}

function createTableSql(table:SchemaTableSnapshot,schema:string,driver:Driver):string {
  const target=qualifiedName(driver,schema,table.name);
  const lines=table.details.columns.map(c=>'  '+colDef(c,driver));
  const pks=table.details.columns.filter(c=>c.primaryKey).map(c=>quoteIdent(c.name,driver));
  if(pks.length)lines.push(`  PRIMARY KEY (${pks.join(', ')})`);
  return `CREATE TABLE ${target} (\n${lines.join(',\n')}\n);`;
}

function createIndexSql(table:string,idx:DetailIndex,schema:string,driver:Driver):string {
  const target=qualifiedName(driver,schema,table);
  const cols=idx.columns.map(c=>quoteIdent(c,driver)).join(', ');
  return `CREATE ${idx.unique?'UNIQUE ':''}INDEX ${quoteIdent(idx.name,driver)} ON ${target} (${cols});`;
}

/**
 * Compares `left` (source/reference schema) against `right` (target schema to migrate).
 * Migration SQL brings `right` in line with `left` (review-only, never executed automatically).
 */
export function compareSchemas(input:{
  leftLabel:string;
  rightLabel:string;
  leftTables:SchemaTableSnapshot[];
  rightTables:SchemaTableSnapshot[];
  targetDriver:Driver;
  targetSchema:string;
}):SchemaDiffReport {
  const {leftLabel,rightLabel,leftTables,rightTables,targetDriver,targetSchema}=input;
  const leftMap=new Map(leftTables.map(t=>[t.name,t]));
  const rightMap=new Map(rightTables.map(t=>[t.name,t]));
  const allNames=[...new Set([...leftMap.keys(),...rightMap.keys()])].sort((a,b)=>a.localeCompare(b));

  const tables:TableDiff[]=[];
  const summary={added:0,removed:0,modified:0,same:0};

  for(const name of allNames){
    const L=leftMap.get(name),R=rightMap.get(name);
    if(L&&!R){
      const sql=[createTableSql(L,targetSchema,targetDriver)];
      for(const idx of L.details.indexes){
        if(!idx.key)sql.push(createIndexSql(name,idx,targetSchema,targetDriver));
      }
      tables.push({
        name,status:'added',leftKind:L.kind,
        columns:L.details.columns.map(c=>({name:c.name,status:'added',left:c,changes:['Only in source']})),
        indexes:L.details.indexes.map(i=>({name:i.name,status:'added',left:i,changes:['Only in source']})),
        foreignKeys:L.details.foreignKeys.map(fk=>({signature:fkSig(fk),status:'added',fk})),
        migrationSql:sql
      });
      summary.added++;
      continue;
    }
    if(!L&&R){
      const target=qualifiedName(targetDriver,targetSchema,name);
      const kind=R.kind==='view'?'VIEW':'TABLE';
      tables.push({
        name,status:'removed',rightKind:R.kind,
        columns:R.details.columns.map(c=>({name:c.name,status:'removed',right:c,changes:['Only in target']})),
        indexes:R.details.indexes.map(i=>({name:i.name,status:'removed',right:i,changes:['Only in target']})),
        foreignKeys:R.details.foreignKeys.map(fk=>({signature:fkSig(fk),status:'removed',fk})),
        migrationSql:[`-- Review before running: drops ${kind.toLowerCase()} missing from source`, `DROP ${kind} ${target};`]
      });
      summary.removed++;
      continue;
    }
    if(!L||!R)continue;

    // Both exist — compare columns, indexes, FKs
    const migrationSql:string[]=[];
    const target=qualifiedName(targetDriver,targetSchema,name);
    const lCols=new Map(L.details.columns.map(c=>[c.name,c]));
    const rCols=new Map(R.details.columns.map(c=>[c.name,c]));
    const colNames=[...new Set([...lCols.keys(),...rCols.keys()])];
    const columns:ColumnDiff[]=[];
    for(const cn of colNames){
      const lc=lCols.get(cn),rc=rCols.get(cn);
      if(lc&&!rc){
        columns.push({name:cn,status:'added',left:lc,changes:['Column missing in target']});
        migrationSql.push(`ALTER TABLE ${target} ADD COLUMN ${colDef(lc,targetDriver)};`);
      }else if(!lc&&rc){
        columns.push({name:cn,status:'removed',right:rc,changes:['Extra column in target']});
        migrationSql.push(`-- Review before running:\nALTER TABLE ${target} DROP COLUMN ${quoteIdent(cn,targetDriver)};`);
      }else if(lc&&rc){
        const changes:string[]=[];
        if(normType(lc.dataType)!==normType(rc.dataType))changes.push(`Type: ${rc.dataType} -> ${lc.dataType}`);
        if(lc.nullable!==rc.nullable)changes.push(`Nullable: ${rc.nullable?'NULL':'NOT NULL'} -> ${lc.nullable?'NULL':'NOT NULL'}`);
        if((lc.default??'')!==(rc.default??''))changes.push(`Default: ${rc.default??'(none)'} -> ${lc.default??'(none)'}`);
        if(lc.primaryKey!==rc.primaryKey)changes.push(`Primary key: ${rc.primaryKey?'yes':'no'} -> ${lc.primaryKey?'yes':'no'}`);
        columns.push({name:cn,status:changes.length?'modified':'same',left:lc,right:rc,changes});
        if(changes.length){
          migrationSql.push(`-- Column ${cn} differs (${changes.join('; ')}): verify dialect-specific ALTER syntax`);
        }
      }
    }

    const lIdx=new Map(L.details.indexes.map(i=>[i.name,i]));
    const rIdx=new Map(R.details.indexes.map(i=>[i.name,i]));
    const idxNames=[...new Set([...lIdx.keys(),...rIdx.keys()])];
    const indexes:IndexDiff[]=[];
    for(const iname of idxNames){
      const li=lIdx.get(iname),ri=rIdx.get(iname);
      if(li&&!ri){
        indexes.push({name:iname,status:'added',left:li,changes:['Index missing in target']});
        if(!li.key)migrationSql.push(createIndexSql(name,li,targetSchema,targetDriver));
      }else if(!li&&ri){
        indexes.push({name:iname,status:'removed',right:ri,changes:['Extra index in target']});
        if(!ri.key)migrationSql.push(`-- DROP INDEX ${quoteIdent(iname,targetDriver)};`);
      }else if(li&&ri){
        const changes:string[]=[];
        if(li.unique!==ri.unique)changes.push(`Unique: ${ri.unique} -> ${li.unique}`);
        if(li.columns.join(',')!==ri.columns.join(','))changes.push(`Columns: (${ri.columns.join(', ')}) -> (${li.columns.join(', ')})`);
        indexes.push({name:iname,status:changes.length?'modified':'same',left:li,right:ri,changes});
      }
    }

    const lFks=new Map(L.details.foreignKeys.map(f=>[fkSig(f),f]));
    const rFks=new Map(R.details.foreignKeys.map(f=>[fkSig(f),f]));
    const fkSigs=[...new Set([...lFks.keys(),...rFks.keys()])];
    const foreignKeys:FkDiff[]=[];
    for(const sig of fkSigs){
      const lf=lFks.get(sig),rf=rFks.get(sig);
      if(lf&&!rf)foreignKeys.push({signature:sig,status:'added',fk:lf});
      else if(!lf&&rf)foreignKeys.push({signature:sig,status:'removed',fk:rf});
      else if(lf)foreignKeys.push({signature:sig,status:'same',fk:lf});
    }

    const dirty=columns.some(c=>c.status!=='same')||indexes.some(i=>i.status!=='same')||foreignKeys.some(f=>f.status!=='same');
    const status:DiffStatus=dirty?'modified':'same';
    summary[status]++;
    tables.push({name,status,leftKind:L.kind,rightKind:R.kind,columns,indexes,foreignKeys,migrationSql});
  }

  const fullSql=tables.flatMap(t=>t.migrationSql).join('\n\n')||'-- No schema differences detected.';
  return {leftLabel,rightLabel,targetDriver,targetSchema,tables,summary,fullSql};
}
