import type {Driver,Grid,Sidecar,Source,TableDetails} from './sidecar';
import {tokenizeSql,type SqlToken} from './sql-tools';
import {safeKeyType,type CellChange,type TableData} from './table-model';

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

function matchType(type:string,driver:Driver):boolean {
  return safeKeyType(type)||(driver==='mysql'&&/^(?:mediumint|tinytext|mediumtext|longtext|date|datetime|timestamp|year)\b/i.test(type));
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
    return {name:metadata.name,typeName:metadata.dataType,primaryKey:metadata.primaryKey,generated:metadata.generated};
  });
  if(new Set(columns.map(column=>column.name)).size!==columns.length)throw new Error('Select each table column only once to edit this result.');
  const guarded=driver==='mysql'||driver==='sqlite';
  if(driver==='mysql'&&details.engine?.toLowerCase()!=='innodb')
    throw new Error('Saving a MySQL result requires a verified InnoDB base table.');
  const primary=details.columns.filter(c=>c.primaryKey).map(c=>c.name);
  const positions=new Map(columns.map((c,i)=>[c.name,i]));
  const selected=(names:string[])=>names.length>0&&names.every(name=>{
    const i=positions.get(name);
    return i!==undefined&&matchType(columns[i].typeName,driver);
  });
  const mark=(names:string[]):TableData['columns']=>columns.map(c=>names.includes(c.name)?{...c,resultKey:'key'}:c);
  if(selected(primary))return mark(primary);
  if(guarded){
    const unique=details.indexes.find(i=>i.unique&&!i.incomplete&&i.key!=='primary'&&selected(i.columns)&&
      i.columns.every(name=>!details.columns.find(c=>c.name===name)!.nullable||
        grid.rows.every(row=>row[positions.get(name)!]!==null)));
    if(unique)return mark(unique.columns);
  }
  if(primary.length){
    if(primary.some(name=>!columns.some(c=>c.name===name)))
      throw new Error('Include every supported primary key column or a complete unique key in the SELECT.');
    throw new Error('The primary key contains a type that cannot be matched safely.');
  }
  if(!guarded)throw new Error('This driver requires a supported primary key to edit results.');
  if(projection!=='star'||columns.length!==details.columns.length)
    throw new Error('No complete unique key is available. Select all columns with SELECT * from one base table.');
  const unsupported=columns.find(c=>!matchType(c.typeName,driver));
  if(unsupported)throw new Error('Cannot safely match the complete row because '+unsupported.name+' has type '+unsupported.typeName+'.');
  return columns.map(c=>({...c,resultKey:'original'}));
}

export async function resultEditTarget(context:ResultEditContext,select:SelectTarget,grid:Grid) {
  const {source,db}=context;
  const {driver,id}=source;
  let schema=select.schema;
  if(!schema){
    if(driver==='sqlite')schema='main';
    else if(driver==='mysql')schema=context.schema||source.options?.defaultSchema||source.database;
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
  if(safeKeyType(type)||(driver==='mysql'&&/^(?:mediumint|tinytext|mediumtext|longtext)\b/i.test(type)))return true;
  if(driver==='postgres')return /^jsonb$/i.test(type);
  return (driver==='mysql'||driver==='sqlite')&&/^json$/i.test(type);
}

function validateValue(type:string,value:string|null,driver:Driver){
  if(!editableValue(value,driver))throw new Error('This value is unsupported for result editing.');
  if(value!==null&&/^jsonb?$/i.test(type))JSON.parse(value);
}

function editableValue(value:string|null,driver:Driver):boolean {
  return value===null||(!value.includes('\0')&&value.length<=65_536&&
    (driver!=='postgres'||!value.includes('\\'))&&
    (driver!=='sqlServer'||/^[\x00-\x7f]*$/.test(value)));
}

function originalRow(data:TableData,row:TableData['rows'][number],driver:Driver){
  return data.columns.flatMap((c,i)=>c.resultKey||resultValueType(c.typeName,driver)||matchType(c.typeName,driver)
    ?[{column:c.name,value:row[i]}]:[]);
}

export function resultEditCells(data:TableData,grid:Grid,driver:Driver){
  const cut=new Set(grid.cutCells.map(cell=>cell.row));
  const full=data.columns.some(c=>c.resultKey==='original');
  const seen=new Set<string>(),duplicates=new Set<string>();
  if(full)for(const row of grid.rows){
    const token=JSON.stringify(row);
    if(seen.has(token))duplicates.add(token);
    seen.add(token);
  }
  const reasons=data.rows.map((row,index)=>{
    if(cut.has(data.offset+index))return 'This row contains truncated values. Increase the capture limit and rerun the SELECT.';
    if(row.length!==data.columns.length||!originalRow(data,row,driver).every(k=>editableValue(k.value,driver)))
      return 'The original row is incomplete or contains an unsupported value.';
    if(data.columns.some((c,i)=>c.resultKey==='key'&&row[i]===null))return 'The row key contains NULL.';
    if(full&&duplicates.has(JSON.stringify(row)))return 'Multiple rows have identical original values. This row cannot be identified safely.';
  });
  const cells=data.rows.map((row,index)=>row.map((value,i):string|null|false=>{
    const c=data.columns[i];
    return !reasons[index]&&!c.generated&&!c.primaryKey&&c.resultKey!=='key'&&resultValueType(c.typeName,driver)?value:false;
  }));
  return {cells,reasons};
}

export function resultUpdates(
  data:TableData,cells:(string|null|false)[][],changes:CellChange[],driver:Driver
){
  const grouped=new Map<number,{kind:'update';key:ReturnType<typeof originalRow>;values:{column:string;value:string|null}[]}>();
  for(const {row,column,value} of changes){
    const original=cells[row]?.[column];
    if(original===false||original===undefined)throw new Error('A cell or value is unsupported for result editing.');
    validateValue(data.columns[column].typeName,value,driver);
    if(original===value)continue;
    let edit=grouped.get(row);
    if(!edit){
      edit={kind:'update',key:originalRow(data,data.rows[row],driver),values:[]};
      grouped.set(row,edit);
    }
    const name=data.columns[column].name;
    if(edit.values.some(v=>v.column===name))throw new Error('Duplicate result cell.');
    edit.values.push({column:name,value});
  }
  return [...grouped.values()];
}

export function resultDeleteKeys(data:TableData,grid:Grid,driver:Driver){
  const cut=new Set(grid.cutCells.map(cell=>cell.row));
  return data.rows.map((row,index)=>{
    if(cut.has(data.offset+index)||data.columns.some((c,i)=>c.resultKey==='original'||(c.resultKey==='key'&&row[i]===null)))return;
    const key=originalRow(data,row,driver);
    if(key.length===data.columns.length&&key.every(k=>editableValue(k.value,driver)))return key;
  });
}

export function resultRowEdits(data:TableData,cells:ReturnType<typeof resultEditCells>['cells'],
  keys:ReturnType<typeof resultDeleteKeys>,changes:CellChange[],deleted:number[],added:number[],driver:Driver){
  const removed=new Set(deleted);
  if(removed.size!==deleted.length||removed.size>100)throw new Error('Invalid row deletion or more than 100 rows selected.');
  const deletions=deleted.map(row=>{
    const key=keys[row];
    if(!key?.length)throw new Error('Delete requires a complete row locator.');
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
    if(!values||!field||field.generated||field.resultKey==='original'||!resultValueType(field.typeName,driver)||values.has(field.name)){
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
