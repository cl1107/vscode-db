export type Cell=string|null;
export type TableColumn={name:string;typeName:string;primaryKey:boolean};
export type TableData={columns:TableColumn[];rows:Cell[][];hasMore:boolean;offset:number};
export type CellChange={row:number;column:number;value:Cell};
type Key={column:string;value:string}[];
type Values={column:string;value:Cell}[];
type Update={kind:'update';key:Key;values:Values};
export type TableEdit=Update|{kind:'delete';key:Key}|{kind:'insert';values:Values};
export type Predicate={column:string;op:'equals'|'null'|'notNull';text:string};
function obj(v:unknown):Record<string,unknown> {
  if(!v||typeof v!=='object'||Array.isArray(v))throw new Error('Invalid table response.');
  return Object.fromEntries(Object.entries(v));
}
function array(v:unknown):unknown[]{if(!Array.isArray(v))throw new Error('Invalid table response.');return v;}
function str(v:unknown):string{if(typeof v!=='string')throw new Error('Invalid table field.');return v;}
export function decodePage(v:unknown):TableData{
  const {result,details,offset}=obj(v);
  const r=obj(result);
  const metadata=array(obj(details).columns).map(obj);
  const columns=array(r.columns).map(c=>{
    const {name,typeName}=obj(c);const n=str(name);
    return {name:n,typeName:str(typeName),primaryKey:metadata.some(m=>m.name===n&&m.primaryKey===true)};
  });
  if(typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0||typeof r.hasMore!=='boolean')throw new Error('Invalid table page metadata.');
  const rows=array(r.rows).map(row=>{
    const cells=array(row).map(x=>x===null?null:str(x));
    if(cells.length!==columns.length)throw new Error('Invalid table row.');
    return cells;
  });
  return {columns,rows,offset,hasMore:r.hasMore};
}
export function dataFilter(predicate:Predicate|undefined,columns:TableColumn[],mysql:boolean){
  if(!predicate)return null;
  if(!columns.some(c=>c.name===predicate.column)||/[;\u0000-\u001f]/.test(predicate.column))throw new Error('Invalid filter column.');
  const quote=mysql?'\x60':'"';
  const ident=quote+predicate.column.split(quote).join(quote+quote)+quote;
  if(predicate.op==='null')return ident+' IS NULL';
  if(predicate.op==='notNull')return ident+' IS NOT NULL';
  if(/[;\\\u0000-\u001f]/.test(predicate.text)||predicate.text.length>1024)throw new Error('This filter value contains unsupported characters or is too long.');
  return ident+" = '"+predicate.text.replace(/'/g,"''")+"'";
}
export function rowEditable(data:TableData,row:Cell[]):boolean{
  const keys=data.columns.map((c,i)=>({c,i})).filter(x=>x.c.primaryKey);
  return keys.length>0&&keys.every(({c,i})=>typeof row[i]==='string'&&safeKeyType(c.typeName));
}
export function safeKeyType(s:string){
  return /^(?:tinyint|smallint|int|integer|bigint|serial|smallserial|bigserial|number|numeric|decimal|varchar2?|nvarchar2?|char|nchar|text|uuid)(?:\b|\()/i.test(s)&&!/unsigned zerofill/i.test(s);
}
export function cellEditable(data:TableData,row:Cell[],column:number):boolean{
  const c=data.columns[column];
  return Boolean(c&&!c.primaryKey&&safeKeyType(c.typeName)&&rowEditable(data,row));
}
export function buildEdits(data:TableData,changes:CellChange[]):TableEdit[]{
  const grouped=new Map<number,Update>();
  const keys=data.columns.map((c,i)=>({c,i})).filter(x=>x.c.primaryKey);
  const seen=new Set<string>();
  for(const change of changes){
    const {row,column,value}=change;const source=data.rows[row];
    if(!source||!cellEditable(data,source,column)||seen.has(JSON.stringify([row,column]))||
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
      if(!c||!safeKeyType(c.typeName)||seen.has(column)||value.length>65_536||value.includes('\0'))throw new Error('Invalid inserted cell.');
      seen.add(column);
      return {column:c.name,value};
    })};
  });
  return [...buildEdits(data,changes.filter(c=>!rows.has(c.row))),...deletions,...additions];
}
