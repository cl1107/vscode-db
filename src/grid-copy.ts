import type {Driver} from './sidecar';
import {literalOrNull,qualifiedName,quoteIdent} from './dialect';
import {tokenizeSql} from './sql-tools';

export type CopyFormat =
  |'tsv'
  |'tsvHeader'
  |'csv'
  |'oneRow'
  |'rowsTsv'
  |'rowsCsv'
  |'insert'
  |'update'
  |'where'
  |'delete'
  |'json'
  |'markdown';

export const copyFormats:readonly CopyFormat[]=[
  'tsv','tsvHeader','csv','oneRow','rowsTsv','rowsCsv','insert','update','delete','where','json','markdown'
];

export function isCopyFormat(v:unknown):v is CopyFormat {
  return typeof v==='string'&&copyFormats.includes(v as CopyFormat);
}

export type CopyColumn={name:string;typeName:string;primaryKey?:boolean};
export type CopyGrid={columns:CopyColumn[];rows:(string|null)[][]};
export type CopyTarget={dialect:Driver;schema?:string;table:string};
export type CopySelection={rows:number[];columns:number[]};

export type AggregationStats={
  count:number;
  nonNull:number;
  numericCount:number;
  sum:number|null;
  avg:number|null;
  min:number|null;
  max:number|null;
};

export const NUMERIC_TYPE=/\b(int|integer|bigint|smallint|tinyint|mediumint|decimal|numeric|number|float|double|real|dec|fixed|money|serial|uint|int\d+|float\d+)\b/i;
const NUMERIC_VALUE=/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;

function sqlValue(value:string|null,typeName:string,driver:Driver):string {
  if(value===null)return 'NULL';
  if(NUMERIC_TYPE.test(typeName)&&NUMERIC_VALUE.test(value.trim()))return value.trim();
  return literalOrNull(value,driver);
}

export function tsvCell(value:string|null):string {
  return value===null?'':value.replace(/[\t\r\n]+/g,' ');
}

function csvCell(value:string|null):string {
  if(value===null)return '';
  const safe=/^[\t\r]|^\s*[=+\-@]/.test(value)?"'"+value:value;
  return '"'+safe.replace(/"/g,'""')+'"';
}

function normalizeSelection(grid:CopyGrid,sel:CopySelection):{rows:number[];columns:number[]} {
  const rows=[...new Set(sel.rows.filter(r=>Number.isSafeInteger(r)&&r>=0&&r<grid.rows.length))].sort((a,b)=>a-b);
  const columns=[...new Set(sel.columns.filter(c=>Number.isSafeInteger(c)&&c>=0&&c<grid.columns.length))].sort((a,b)=>a-b);
  if(!rows.length||!columns.length)throw new Error('Select at least one cell or row first.');
  return {rows,columns};
}

/**
 * Infers `{schema?, table}` from the first `FROM [schema.]table` in a SQL statement.
 * Falls back to `{table: 'table_name'}` when the statement has no simple FROM target.
 */
export function inferTableFromSql(sql:string):{schema?:string;table:string} {
  const tokens=tokenizeSql(sql).filter(t=>t.kind!=='space'&&t.kind!=='comment');
  const unquote=(raw:string)=>{
    if((raw.startsWith('"')&&raw.endsWith('"'))||(raw.startsWith('`')&&raw.endsWith('`')))return raw.slice(1,-1);
    if(raw.startsWith('[')&&raw.endsWith(']'))return raw.slice(1,-1);
    return raw;
  };
  for(let i=0;i<tokens.length;i++){
    const t=tokens[i];
    if(t.kind==='word'&&t.text.toUpperCase()==='FROM'){
      const first=tokens[i+1];
      if(!first||(first.kind!=='word'&&first.kind!=='quoted'))continue;
      if(tokens[i+2]?.kind==='symbol'&&tokens[i+2].text==='.'){
        const second=tokens[i+3];
        if(second&&(second.kind==='word'||second.kind==='quoted')){
          return {schema:unquote(first.text),table:unquote(second.text)};
        }
      }
      return {table:unquote(first.text)};
    }
  }
  return {table:'table_name'};
}

/** Formats the selected cells/rows into the requested clipboard format. Never executes SQL. */
export function formatGridCopy(
  grid:CopyGrid,
  selection:CopySelection,
  format:CopyFormat,
  target:CopyTarget
):string {
  const {rows,columns}=normalizeSelection(grid,selection);
  const allCols=grid.columns.map((_,i)=>i);
  const activeCols=format==='rowsTsv'||format==='rowsCsv'?allCols:columns;
  const colsMeta=activeCols.map(c=>grid.columns[c]);
  const matrix=rows.map(r=>activeCols.map(c=>grid.rows[r][c]??null));

  if(format==='tsv'||format==='rowsTsv'){
    return matrix.map(row=>row.map(tsvCell).join('\t')).join('\n');
  }
  if(format==='tsvHeader'){
    const header=colsMeta.map(c=>tsvCell(c.name)).join('\t');
    return [header,...matrix.map(row=>row.map(tsvCell).join('\t'))].join('\n');
  }
  if(format==='csv'||format==='rowsCsv'){
    return matrix.map(row=>row.map(csvCell).join(',')).join('\r\n');
  }
  if(format==='oneRow'){
    const flat:string[]=[];
    for(const row of matrix){
      for(let i=0;i<row.length;i++)flat.push(sqlValue(row[i],colsMeta[i].typeName,target.dialect));
    }
    return flat.join(', ');
  }
  if(format==='json'){
    const objects=matrix.map(row=>{
      const obj:Record<string,string|null>={};
      for(let i=0;i<colsMeta.length;i++)obj[colsMeta[i].name]=row[i];
      return obj;
    });
    return JSON.stringify(objects,null,2);
  }
  if(format==='markdown'){
    const esc=(v:string|null)=>v===null?'*NULL*':v.replace(/\|/g,'\\|').replace(/\r?\n/g,' ');
    const header='| '+colsMeta.map(c=>esc(c.name)).join(' | ')+' |';
    const sep='| '+colsMeta.map(()=>'---').join(' | ')+' |';
    const body=matrix.map(row=>'| '+row.map(esc).join(' | ')+' |');
    return [header,sep,...body].join('\n');
  }

  // SQL DML statements (INSERT / UPDATE / DELETE) always use the full row columns when all columns are selected,
  // or the selected columns for INSERT/SET, and primary key columns (or all row columns) for WHERE.
  const tableRef=qualifiedName(target.dialect,target.schema,target.table);
  if(format==='insert'){
    const colList=colsMeta.map(c=>quoteIdent(c.name,target.dialect)).join(', ');
    return matrix.map(row=>{
      const vals=row.map((v,i)=>sqlValue(v,colsMeta[i].typeName,target.dialect)).join(', ');
      return `INSERT INTO ${tableRef} (${colList}) VALUES (${vals});`;
    }).join('\n');
  }

  const pkIndices=grid.columns.map((c,i)=>c.primaryKey?i:-1).filter(i=>i>=0);
  const whereClause=(rowIndex:number)=>{
    const keyCols=pkIndices.length?pkIndices:allCols;
    return keyCols.map(ci=>{
      const col=grid.columns[ci];
      const val=grid.rows[rowIndex][ci]??null;
      const ident=quoteIdent(col.name,target.dialect);
      return val===null?`${ident} IS NULL`:`${ident} = ${sqlValue(val,col.typeName,target.dialect)}`;
    }).join(' AND ');
  };

  if(format==='where')return 'WHERE '+rows.map(r=>'('+whereClause(r)+')').join(' OR ');
  if(format==='update'){
    const setCols=columns.filter(ci=>!pkIndices.includes(ci));
    const chosenSet=setCols.length?setCols:columns;
    return rows.map(r=>{
      const assignments=chosenSet.map(ci=>{
        const col=grid.columns[ci];
        return `${quoteIdent(col.name,target.dialect)} = ${sqlValue(grid.rows[r][ci]??null,col.typeName,target.dialect)}`;
      }).join(', ');
      return `UPDATE ${tableRef} SET ${assignments} WHERE ${whereClause(r)};`;
    }).join('\n');
  }

  // delete
  return rows.map(r=>`DELETE FROM ${tableRef} WHERE ${whereClause(r)};`).join('\n');
}

/** Computes Count, Non-Null, Sum, Avg, Min, Max over the selected cells. */
export function computeAggregation(grid:CopyGrid,selection:CopySelection):AggregationStats {
  const {rows,columns}=normalizeSelection(grid,selection);
  let count=0,nonNull=0,numericCount=0,sum=0;
  let min:number|null=null,max:number|null=null;
  for(const r of rows){
    for(const c of columns){
      count++;
      const val=grid.rows[r][c]??null;
      if(val===null)continue;
      nonNull++;
      const trimmed=val.trim();
      if(trimmed&&NUMERIC_VALUE.test(trimmed)){
        const num=Number(trimmed);
        if(Number.isFinite(num)){
          numericCount++;
          sum+=num;
          min=min===null?num:Math.min(min,num);
          max=max===null?num:Math.max(max,num);
        }
      }
    }
  }
  return {
    count,
    nonNull,
    numericCount,
    sum:numericCount?Number(sum.toPrecision(15)):null,
    avg:numericCount?Number((sum/numericCount).toPrecision(15)):null,
    min,
    max
  };
}
