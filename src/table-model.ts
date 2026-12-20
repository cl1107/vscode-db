import type {Driver,ForeignKey} from './sidecar';
import {positionOf,quoteIdent,quoteLiteral} from './dialect';
export type Cell=string|null;
export type TableColumn={name:string;typeName:string;generated?:boolean;primaryKey:boolean;resultKey?:'key'|'original'};
export type TableData={columns:TableColumn[];rows:Cell[][];hasMore:boolean;offset:number};
export type CellChange={row:number;column:number;value:Cell};
type Key={column:string;value:string}[];
type Values={column:string;value:Cell}[];
type Update={kind:'update';key:Key;values:Values};
export type TableEdit=Update|{kind:'delete';key:Key}|{kind:'insert';values:Values};
export const filterOperators=['equals','null','notNull','gte','lte','between','contains','prefix'] as const;
export type Operator=typeof filterOperators[number];
export function isFilterOperator(v:unknown):v is Operator{return filterOperators.some(op=>v===op);}
export type Predicate={column:string;op:Operator;text:string;end?:string};
export type RelatedTarget={schema:string;table:string;filters:Predicate[]};

const exactNumericType=/^(?:tinyint|smallint|int|integer|bigint|serial|smallserial|bigserial|number|numeric|decimal)(?:\b|\()/i;
const exactNumericValue=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const validFilterValue=(value:string)=>value.length<=1024&&!/[;\\\u0000-\u001f]/.test(value);

export function referencedRows(
  target:{schema:string;table:string},foreignKeys:ForeignKey[],page:TableData,rowIndex:number,driver:Driver
):RelatedTarget[] {
  const row=page.rows[rowIndex];
  if(!row)return [];
  const targets:RelatedTarget[]=[];
  for(const key of foreignKeys){
    if(key.schema!==target.schema||key.table!==target.table||!key.refTable||
      !key.columns.length||key.columns.length>12||key.columns.length!==key.refColumns.length)continue;
    // In v0.1.57 an implicit SQLite reference can report composite PK columns in declaration order.
    if(driver==='sqlite'&&key.columns.length>1)continue;
    const filters:Predicate[]=[];
    for(const [index,name] of key.columns.entries()){
      const position=page.columns.findIndex(column=>column.name===name);
      const value=row[position];
      if(typeof value!=='string'||!safeKeyType(page.columns[position].typeName)||!validFilterValue(value))break;
      filters.push({column:key.refColumns[index],op:'equals',text:value});
    }
    if(filters.length===key.columns.length)targets.push({schema:key.refSchema,table:key.refTable,filters});
  }
  return targets;
}
export function filterColumns(columns:readonly TableColumn[],query:string):TableColumn[]{
  const trimmed=query.trim().toLowerCase();
  if(!trimmed)return [...columns];
  const tokens=trimmed.split(/\s+/).filter(Boolean);
  const scored:Array<{col:TableColumn;rank:number;index:number}>=[];
  for(let index=0;index<columns.length;index++){
    const col=columns[index];
    const name=col.name.toLowerCase();
    const type=col.typeName.toLowerCase();
    if(tokens.every(t=>name.includes(t))){
      const rank=name===trimmed?0:name.startsWith(trimmed)?1:2;
      scored.push({col,rank,index});
    }else if(tokens.every(t=>name.includes(t)||type.includes(t))){
      scored.push({col,rank:3,index});
    }
  }
  scored.sort((a,b)=>a.rank-b.rank||a.index-b.index);
  return scored.map(x=>x.col);
}
type Dialect=Driver;
const identifier=(value:string,dialect:Dialect)=>quoteIdent(value,dialect);
const literal=(value:string,dialect:Dialect)=>quoteLiteral(value,dialect);
function obj(v:unknown):Record<string,unknown> {
  if(!v||typeof v!=='object'||Array.isArray(v))throw new Error('Invalid table response.');
  return Object.fromEntries(Object.entries(v));
}
function array(v:unknown):unknown[]{if(!Array.isArray(v))throw new Error('Invalid table response.');return v;}
function str(v:unknown):string{if(typeof v!=='string')throw new Error('Invalid table field.');return v;}
export function decodePage(v:unknown):TableData{
  const {result,details,offset}=obj(v);
  const r=obj(result);
  if(r.truncated!=null&&array(r.truncated).length)
    throw new Error('Table page contains truncated values. Select fewer columns or fetch the full values before editing or exporting.');
  const metadata=array(obj(details).columns).map(obj);
  const columns=array(r.columns).map(c=>{
    const {name,typeName}=obj(c);const n=str(name);
    return {name:n,typeName:str(typeName),...(metadata.some(m=>m.name===n&&m.generated===true)?{generated:true}:{}),primaryKey:metadata.some(m=>m.name===n&&m.primaryKey===true)};
  });
  if(typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0||typeof r.hasMore!=='boolean')throw new Error('Invalid table page metadata.');
  const rows=array(r.rows).map(row=>{
    const cells=array(row).map(x=>x===null?null:str(x));
    if(cells.length!==columns.length)throw new Error('Invalid table row.');
    return cells;
  });
  return {columns,rows,offset,hasMore:r.hasMore};
}
export function dataFilter(input:Predicate|Predicate[]|undefined,columns:TableColumn[],engine:Dialect|boolean){
  const filters=input?Array.isArray(input)?input:[input]:[];
  if(!filters.length)return null;
  if(filters.length>12)throw new Error('At most 12 filter conditions are supported.');
  const dialect=engine===true?'mysql':engine===false?'sqlite':engine;
  const text=(value:unknown)=>{
    // The upstream filter adapter strips at the first semicolon, even inside literals.
    if(typeof value!=='string'||!validFilterValue(value))throw new Error('Filter value contains unsupported characters or is too long.');
    return literal(value,dialect);
  };
  const clauses=filters.map(predicate=>{
    const column=columns.find(c=>c.name===predicate.column);
    if(!column||/[;\u0000-\u001f]/.test(predicate.column))throw new Error('Invalid filter column.');
    const ident=identifier(predicate.column,dialect);
    if(predicate.op==='null')return ident+' IS NULL';
    if(predicate.op==='notNull')return ident+' IS NOT NULL';
    const value=text(predicate.text);
    if(predicate.op==='equals'){
      const exactNumber=dialect==='mysql'&&predicate.text.length<=67&&
        exactNumericType.test(column.typeName)&&exactNumericValue.test(predicate.text);
      return ident+' = '+(exactNumber?predicate.text:value);
    }
    if(predicate.op==='gte')return ident+' >= '+value;
    if(predicate.op==='lte')return ident+' <= '+value;
    if(predicate.op==='between')return ident+' BETWEEN '+value+' AND '+text(predicate.end);
    if(predicate.op==='contains'||predicate.op==='prefix'){
      if(!predicate.text)throw new Error('Enter a non-empty text filter.');
      const needle=positionOf(ident,value,dialect);
      return needle+(predicate.op==='contains'?' > 0':' = 1');
    }
    throw new Error('Unknown filter operator.');
  });
  return clauses.length===1?clauses[0]:clauses.map(x=>'('+x+')').join(' AND ');
}
export type Coord={row:number;column:number};
export type Selection={anchor:Coord;focus:Coord};
export function bounds(s:Selection){
  return {top:Math.min(s.anchor.row,s.focus.row),bottom:Math.max(s.anchor.row,s.focus.row),left:Math.min(s.anchor.column,s.focus.column),right:Math.max(s.anchor.column,s.focus.column)};
}
export function formatSelection(data:TableData,s:Selection,format:'tsv'|'insert',target:{dialect:Dialect;schema:string;table:string}){
  const {top,bottom,left,right}=bounds(s);
  if(![top,bottom,left,right].every(Number.isSafeInteger)||top<0||left<0||bottom>=data.rows.length||right>=data.columns.length)throw new Error('Selection is outside the current page.');
  const rows=data.rows.slice(top,bottom+1).map(row=>row.slice(left,right+1));
  if(format==='tsv'){
    const escape=(v:Cell)=>v===null?'NULL':v===''?'""':/[\t\r\n"]/.test(v)?'"'+v.replace(/"/g,'""')+'"':v;
    return rows.map(row=>row.map(escape).join('\t')).join('\n');
  }
  const {dialect,schema,table}=target;
  const name=[schema,table].map(x=>identifier(x,dialect)).join('.');
  const columns=data.columns.slice(left,right+1);
  if(columns.some(c=>/BLOB|BINARY|BYTEA|RAW|GEOMETRY|ARRAY/i.test(c.typeName)))throw new Error('Copy as INSERT is unavailable for binary and complex values.');
  const vars=columns.map(c=>identifier(c.name,dialect)).join(', ');
  return rows.map(row=>'INSERT INTO '+name+' ('+vars+') VALUES ('+row.map(v=>v===null?'NULL':literal(v,dialect)).join(', ')+');').join('\n');
}
export function rowEditable(data:TableData,row:Cell[]):boolean{
  const keys=data.columns.map((c,i)=>({c,i})).filter(x=>x.c.primaryKey);
  return keys.length>0&&keys.every(({c,i})=>typeof row[i]==='string'&&safeKeyType(c.typeName));
}
export function safeKeyType(s:string){
  return /^(?:tinyint|smallint|int|integer|bigint|serial|smallserial|bigserial|number|numeric|decimal|varchar2?|nvarchar2?|char|nchar|text|uuid)(?:\b|\()/i.test(s)&&!/unsigned zerofill/i.test(s);
}
export function cellEditable(data:TableData,row:Cell[],column:number,supported=safeKeyType):boolean{
  const c=data.columns[column];
  return Boolean(c&&!c.generated&&!c.primaryKey&&supported(c.typeName)&&rowEditable(data,row));
}
export function buildEdits(data:TableData,changes:CellChange[],supported=safeKeyType):Update[]{
  const grouped=new Map<number,Update>();
  const keys=data.columns.map((c,i)=>({c,i})).filter(x=>x.c.primaryKey);
  const seen=new Set<string>();
  for(const change of changes){
    const {row,column,value}=change;const source=data.rows[row];
    if(!source||!cellEditable(data,source,column,supported)||seen.has(JSON.stringify([row,column]))||
       (value!==null&&(value.length>65_536||value.includes('\0'))))throw new Error('Only supported non-key cells with a complete primary key can be updated.');
    seen.add(JSON.stringify([row,column]));
    if(source[column]===value)continue;
    let edit=grouped.get(row);
    if(!edit){
      edit={kind:'update',key:keys.map(({c,i})=>({column:c.name,value:str(source[i])})),values:[]};
      grouped.set(row,edit);
    }
    edit.values.push({column:data.columns[column].name,value});
  }
  return [...grouped.values()];
}
export function pageCsvBytes(data:TableData,includeHeader:boolean):string{
  const encode=(s:Cell)=>s===null?'':`"${(/^[\t\r]|^\s*[=+\-@]/.test(s)?"'"+s:s).replace(/"/g,'""')}"`;
  const lines=data.rows.map(r=>r.map(encode).join(','));
  if(includeHeader)lines.unshift(data.columns.map(c=>encode(c.name)).join(','));
  return lines.length?lines.join('\r\n')+'\r\n':'';
}

export const pageCsv=(data:TableData)=>pageCsvBytes(data,true);

export function rowEdits(data:TableData,changes:CellChange[],deleted:number[],inserts:{column:number;value:string}[][]):TableEdit[]{
  const keys=data.columns.map((c,i)=>({c,i})).filter(x=>x.c.primaryKey);
  const rows=new Set(deleted);
  if(rows.size!==deleted.length||rows.size>100||inserts.length>10)throw new Error('Too many row changes.');
  const deletions:TableEdit[]=deleted.map(i=>{
    const row=data.rows[i];
    if(!row||!rowEditable(data,row))throw new Error('Delete requires a complete primary key.');
    return {kind:'delete',key:keys.map(({c,i})=>({column:c.name,value:str(row[i])}))};
  });
  const additions:TableEdit[]=inserts.map(entries=>{
    const seen=new Set<number>();
    if(!entries.length)throw new Error('Fill at least one value for each new row.');
    return {kind:'insert',values:entries.map(({column,value})=>{
      const c=data.columns[column];
      if(!c||c.generated||!safeKeyType(c.typeName)||seen.has(column)||value.length>65_536||value.includes('\0'))throw new Error('Invalid inserted cell.');
      seen.add(column);
      return {column:c.name,value};
    })};
  });
  return [...buildEdits(data,changes.filter(c=>!rows.has(c.row))),...deletions,...additions];
}
