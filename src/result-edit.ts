import type {Driver,Grid,Sidecar,Source,TableDetails} from './sidecar';
import {literalOrNull,qualifiedName,quoteIdent} from './dialect';
import {tokenizeSql,type SqlToken} from './sql-tools';
import {buildEdits,safeKeyType,type CellChange,type TableData} from './table-model';

type Identifier={name:string;quoted:boolean};
type Projection={column:Identifier;alias?:Identifier};
type SelectTarget={schema?:string;table:Identifier;projection:'star'|Projection[]};
export type ResultEditTarget={id:string;schema:string;table:string};
export type ResultEditContext={
  db:Sidecar;source:Source;revision:number;schema?:string;
  beforeWrite:()=>void;refresh:(sql:string)=>Promise<Grid>;onSaved:(target:ResultEditTarget,count:number)=>void
};

const suffixWords=new Set(['WHERE','ORDER','LIMIT','OFFSET','FETCH']);
const unsupportedWords=new Set([
  'WITH','DISTINCT','DISTINCTROW','TOP','INTO','GROUP','HAVING','WINDOW','OVER','QUALIFY','UNION','INTERSECT',
  'EXCEPT','MINUS','JOIN','STRAIGHT_JOIN','LATERAL','FOR','LOCK','ONLY','TABLESAMPLE','SAMPLE','CONNECT','MODEL',
  'PIVOT','UNPIVOT','OPTION','PROCEDURE','FORMAT','SETTINGS','RETURNING'
]);
const word=(token:SqlToken|undefined)=>token?.kind==='word'?token.text.toUpperCase():undefined;
const symbol=(token:SqlToken|undefined,value:string)=>token?.kind==='symbol'&&token.text===value;

function identifier(token:SqlToken|undefined,driver:Driver):Identifier|undefined {
  if(token?.kind==='word'&&!unsupportedWords.has(token.text.toUpperCase())&&/^[a-zA-Z_][a-zA-Z0-9_$#]*$/.test(token.text)){
    let name=token.text;
    if(driver==='postgres')name=name.toLowerCase();
    if(driver==='oracle')name=name.toUpperCase();
    return {name,quoted:false};
  }
  if(token?.kind!=='quoted')return;
  const open=token.text[0];
  if(open==='['&&driver!=='sqlite'&&driver!=='sqlServer')return;
  if(open==='`'&&driver!=='sqlite'&&driver!=='mysql')return;
  if(open==='"'&&driver==='mysql')return;
  const close=open==='['?']':open;
  const escaped=token.text.slice(1,-1);
  const name=escaped.replaceAll(close+close,close);
  if(name&&token.text.endsWith(close)&&name.replaceAll(close,close+close)===escaped)return {name,quoted:true};
}

function sameName(actual:string,identifier:Identifier,driver:Driver):boolean {
  return (driver==='sqlite'||driver==='sqlServer'||(driver==='mysql'&&!identifier.quoted))
    ?actual.toLowerCase()===identifier.name.toLowerCase():actual===identifier.name;
}

/** Recognize direct projections from a single table. A result label alone cannot identify a source column. */
export function resultSelect(sql:string,driver:Driver):SelectTarget|undefined {
  const lexed=tokenizeSql(sql);
  if(lexed.some(token=>
    (token.kind==='comment'&&(/^\/\*(?:!|M!)/i.test(token.text)||token.text.slice(2).includes('/*')||
      (driver==='mysql'&&(/^--[^\s]/.test(token.text)||/\r[^\s]/.test(token.text)))))||
    (token.kind==='string'&&token.text.includes('\\'))||
    (driver==='postgres'&&token.kind!=='string'&&token.kind!=='quoted'&&token.text.includes('$'))||
    (driver==='mysql'&&token.kind!=='string'&&token.kind!=='quoted'&&token.text.includes('#'))
  ))return;
  const tokens=lexed.filter(t=>t.kind!=='space'&&t.kind!=='comment');
  if(symbol(tokens.at(-1),';'))tokens.pop();
  if(word(tokens[0])!=='SELECT')return;
  const from=tokens.findIndex(token=>word(token)==='FROM');
  if(from<2||tokens.slice(1).some(token=>{
    const keyword=word(token);
    return symbol(token,';')||keyword==='SELECT'||Boolean(keyword&&unsupportedWords.has(keyword));
  }))return;

  let index=from+1;
  const first=identifier(tokens[index++],driver);
  if(!first)return;
  const schema=symbol(tokens[index],'.')?first.name:undefined;
  const table=schema?identifier(tokens[index+1],driver):first;
  if(schema)index+=2;
  if(!table)return;
  let alias:Identifier|undefined;
  if(tokens[index]&&!suffixWords.has(word(tokens[index])??'')){
    if(word(tokens[index])==='AS')index++;
    alias=identifier(tokens[index++],driver);
    if(!alias)return;
  }
  if(tokens[index]&&!suffixWords.has(word(tokens[index])??''))return;

  const projection:Projection[]=[];
  index=1;
  while(index<from){
    let column=identifier(tokens[index],driver);
    const qualifier=column&&symbol(tokens[index+1],'.')?column:undefined;
    if(qualifier){
      if(!sameName((alias??table).name,qualifier,driver))return;
      index+=2;
      column=identifier(tokens[index],driver);
    }
    if(symbol(tokens[index],'*')){
      if(!projection.length&&index+1===from)return {schema,table,projection:'star'};
      return;
    }
    if(!column)return;
    index++;
    let label:Identifier|undefined;
    if(word(tokens[index])==='AS'){
      label=identifier(tokens[index+1],driver);
      if(!label)return;
      index+=2;
    }
    projection.push({column,alias:label});
    if(index===from)break;
    if(!symbol(tokens[index++],',')||index===from)return;
  }
  return {schema,table,projection};
}

function resultColumns(grid:Grid,select:SelectTarget,details:TableDetails,driver:Driver):TableData['columns'] {
  const projection=select.projection;
  if(projection!=='star'&&projection.length!==grid.columns.length)throw new Error('The result columns could not be matched to the table.');
  const columns=grid.columns.map((column,index)=>{
    const item=projection==='star'?undefined:projection[index];
    const name=item?.column??{name:column.name,quoted:true};
    if(item&&!sameName(column.name,item.alias??item.column,driver)){
      throw new Error('The result columns could not be matched to the table.');
    }
    const matches=details.columns.filter(metadata=>sameName(metadata.name,name,driver));
    if(matches.length!==1)throw new Error('The result columns could not be matched to the table.');
    const [metadata]=matches;
    return {name:metadata.name,typeName:metadata.dataType,primaryKey:metadata.primaryKey};
  });
  if(new Set(columns.map(column=>column.name)).size!==columns.length)throw new Error('Select each table column only once to edit this result.');
  const keys=details.columns.filter(column=>column.primaryKey);
  if(!keys.length||!keys.every(key=>columns.some(column=>column.primaryKey&&column.name===key.name&&safeKeyType(column.typeName)))){
    throw new Error('Include every supported primary key column in the SELECT to edit this result.');
  }
  return columns;
}

export async function resultEditTarget(context:ResultEditContext,select:SelectTarget,grid:Grid) {
  const {source,db}=context;
  const {driver,id}=source;
  let schema=select.schema;
  if(!schema){
    if(driver==='sqlite')schema='main';
    else if(driver==='mysql')schema=context.schema||source.database;
    else if(driver==='postgres'||driver==='oracle')schema=context.schema;
  }
  if(!schema)throw new Error('Qualify the table with its schema in the SELECT to edit this result.');
  if([schema,select.table.name].some(name=>/[\\\u0000-\u001f]/.test(name)))throw new Error('This table name is unsupported for result editing.');
  const tables=await db.tables(id,schema);
  const matches=tables.filter(table=>driver==='mysql'?table.name===select.table.name:sameName(table.name,select.table,driver));
  if(matches.length!==1||matches[0].kind!=='table')throw new Error('The SELECT must read a single base table to edit its result.');
  const table=matches[0].name;
  const details=await db.tableDetails(id,schema,table);
  return {target:{id,schema,table},columns:resultColumns(grid,select,details,driver)};
}

export function resultValueType(type:string,driver:Driver){
  if(safeKeyType(type))return true;
  if(driver==='postgres')return /^jsonb$/i.test(type);
  return (driver==='mysql'||driver==='sqlite')&&/^json$/i.test(type);
}

function validateValue(type:string,value:string|null,driver:Driver){
  if(!editableValue(value,driver))throw new Error('This value is unsupported for result editing.');
  if(value!==null&&/^jsonb?$/i.test(type))JSON.parse(value);
}

function editableValue(value:string|null,driver:Driver):boolean {
  return value===null||(!value.includes('\0')&&value.length<=65_536&&
    ((driver!=='mysql'&&driver!=='postgres')||!value.includes('\\'))&&
    (driver!=='sqlServer'||/^[\x00-\x7f]*$/.test(value)));
}

export function resultEditCells(data:TableData,grid:Grid,driver:Driver): (string|null|false)[][] {
  const cut=new Set(grid.cutCells.map(cell=>`${cell.row}:${cell.column}`));
  const keys=data.columns.flatMap((column,index)=>column.primaryKey?[index]:[]);
  return data.rows.map((row,index)=>{
    const offset=data.offset+index;
    const hasKey=keys.every(column=>row[column]!==null&&editableValue(row[column],driver)&&!cut.has(`${offset}:${column}`));
    return row.map((value,column)=>hasKey&&!data.columns[column].primaryKey&&resultValueType(data.columns[column].typeName,driver)&&
      editableValue(value,driver)&&!cut.has(`${offset}:${column}`)?value:false);
  });
}

export function resultUpdates(
  data:TableData,cells:(string|null|false)[][],changes:CellChange[],driver:Driver
){
  for(const {row,column,value} of changes){
    const original=cells[row]?.[column];
    if(original===false||original===undefined)throw new Error('A cell or value is unsupported for result editing.');
    validateValue(data.columns[column].typeName,value,driver);
  }
  const rows=[...new Set(changes.filter(change=>data.rows[change.row][change.column]!==change.value).map(change=>change.row))];
  return buildEdits(data,changes,type=>resultValueType(type,driver)).map((edit,index)=>{
    const row=data.rows[rows[index]];
    const expected=edit.values.map(({column})=>({column,value:row[data.columns.findIndex(item=>item.name===column)]}));
    return {...edit,key:[...edit.key,...expected]};
  });
}

export function resultDeleteKeys(data:TableData,grid:Grid,driver:Driver){
  const cut=new Set(grid.cutCells.map(cell=>cell.row));
  return data.rows.map((row,index)=>{
    if(cut.has(data.offset+index))return;
    const key=[];
    for(const [position,column] of data.columns.entries()){
      const value=row[position];
      if(column.primaryKey&&value===null)return;
      if(!resultValueType(column.typeName,driver))continue;
      if(!editableValue(value,driver))return;
      key.push({column:column.name,value});
    }
    return key;
  });
}

export function resultRowEdits(data:TableData,cells:ReturnType<typeof resultEditCells>,
  keys:ReturnType<typeof resultDeleteKeys>,changes:CellChange[],deleted:number[],added:number[],driver:Driver){
  const removed=new Set(deleted);
  if(removed.size!==deleted.length||removed.size>100)throw new Error('Invalid row deletion or more than 100 rows selected.');
  const deletions=deleted.map(row=>{
    const key=keys[row];
    if(!key?.length)throw new Error('Delete requires a complete row with a primary key.');
    return {kind:'delete' as const,key};
  });
  const additions=new Map<number,Map<string,string|null>>();
  for(const row of added){
    if(row<data.rows.length||row>=data.rows.length+10||additions.has(row))throw new Error('Invalid new row.');
    additions.set(row,new Map());
  }
  const existing:CellChange[]=[];
  for(const change of changes){
    const {row,column,value}=change;
    if(row<data.rows.length){
      if(removed.has(row))throw new Error('Cannot update a deleted row.');
      existing.push(change);
      continue;
    }
    const field=data.columns[column];
    const values=additions.get(row);
    if(!values||!field||!resultValueType(field.typeName,driver)||values.has(field.name)){
      throw new Error('Invalid inserted result cell.');
    }
    validateValue(field.typeName,value,driver);
    values.set(field.name,value);
  }
  const inserts=[...additions.values()].map(values=>{
    if(!values.size)throw new Error('Fill at least one value for each new row.');
    return {kind:'insert' as const,values:Array.from(values,([column,value])=>({column,value}))};
  });
  return {updates:resultUpdates(data,cells,existing,driver),deletions,inserts};
}

/** MySQL permits zero-row updates, so detect already stale values before submitting the transaction. */
export async function checkMysqlResultUpdates(
  db:Sidecar,target:ResultEditTarget,edits:Pick<ReturnType<typeof resultUpdates>[number],'key'>[]
){
  const fields=[...new Set(edits.flatMap(edit=>edit.key.map(field=>field.column)))];
  const quote=(name:string)=>quoteIdent(name,'mysql');
  const conditions=edits.map(edit=>'('+edit.key.map(({column,value})=>
    `${quote(column)} ${value===null?'IS NULL':'= '+literalOrNull(value,'mysql')}`
  ).join(' AND ')+')');
  const sql=`SELECT ${fields.map(quote).join(', ')} FROM ${qualifiedName('mysql',target.schema,target.table)} WHERE ${conditions.join(' OR ')}`;
  const [result]=await db.query({id:target.id,text:sql,from:0,to:sql.length,maxRows:edits.length,capture:{rows:edits.length,cellUnits:65_536}});
  if(result?.kind==='error')throw new Error(result.message);
  if(result?.kind!=='rows'||result.grid.hasMore||result.grid.rows.length!==edits.length||result.grid.truncated||
    edits.some(edit=>!result.grid.rows.some(row=>edit.key.every(key=>row[fields.indexOf(key.column)]===key.value)))){
    throw new Error('A row changed after running the query. Rerun the SELECT before editing.');
  }
}
