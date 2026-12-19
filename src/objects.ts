import * as vscode from 'vscode';
import {randomUUID} from 'node:crypto';
import type {Sidecar} from './sidecar';

type Address={id:string;schema:string};
type TableAddress=Address&{table:string};
type DdlKind='procedure'|'function'|'package'|'sequence'|'trigger';
type Definition={kind:'ddl';objectKind:DdlKind;address:Address;name:string}|{kind:'metadata';text:string};
export type CatalogObject={kind:'catalogObject';id:string;label:string;detail?:string;icon:string;definition:Definition};
export type ObjectGroup={kind:'objectGroup';id:string;label:string;icon:string;children:CatalogObject[]};
export type ObjectNode=ObjectGroup|CatalogObject;
export type ObjectCommand='db_table_details'|'db_schema_objects'|'db_object_ddl';
type Engine={objectCommand(cmd:ObjectCommand,args:Record<string,unknown>):Promise<unknown>;tableGrants?:Sidecar['tableGrants']};
type RecordValue=Record<string,unknown>;
function record(x:unknown):x is RecordValue{return typeof x==='object'&&x!==null&&!Array.isArray(x);}
function rows(x:unknown):RecordValue[]{return Array.isArray(x)?x.filter(record):[];}
function values(x:unknown):string[]{return Array.isArray(x)?x.filter((v):v is string=>typeof v==='string'):[];}
function str(x:unknown):string{return typeof x==='string'?x:'';}
function leaf(address:Address,group:string,label:string,detail:string,icon:string,definition:Definition,tag=''):CatalogObject {
  return {kind:'catalogObject',id:JSON.stringify(['object',address,group,label,tag]),label,detail,icon,definition};
}
function meta(address:Address,group:string,label:string,detail:string,icon:string,text:string,tag=''){
  return leaf(address,group,label,detail,icon,{kind:'metadata',text},tag);
}
function group(address:Address,label:string,icon:string,children:CatalogObject[]):ObjectGroup[] {
  return children.length?[{kind:'objectGroup',id:JSON.stringify(['group',address,label]),label,icon,children}]:[];
}
function qualified(address:TableAddress){return [address.schema,address.table].filter(Boolean).join('.');}

export async function tableObjectNodes(engine:Engine,address:TableAddress):Promise<ObjectGroup[]>{
  const raw=await engine.objectCommand('db_table_details',address);
  if(!record(raw))throw new Error('Invalid table metadata returned by database server.');
  const indexes:CatalogObject[]=[];
  const constraints:CatalogObject[]=[];
  const triggers:CatalogObject[]=[];
  const table=qualified(address);
  const columns=rows(raw.columns);
  const primaryCols=columns.filter(c=>c.primaryKey===true).map(c=>str(c.name)).filter(Boolean);
  let hasPrimary=false;
  for(const index of rows(raw.indexes)){
    const name=str(index.name);if(!name)continue;
    const columns=values(index.columns).join(', ');
    const kind=index.key==='primary'?'Primary key':index.key==='unique'?'Unique constraint':index.unique===true?'Unique index':'Index';
    const detail=`${kind}${columns?' · '+columns:''}`;
    const summary=`${kind}: ${name}\nTable: ${table}\nColumns: ${columns||'Unavailable'}\n`;
    indexes.push(meta(address,'Indexes',name,detail,'list-ordered',summary));
    if(index.key==='primary'||index.key==='unique'){
      hasPrimary=hasPrimary||index.key==='primary';
      constraints.push(meta(address,'Constraints',name,detail,'key',summary,kind));
    }
  }
  if(!hasPrimary&&primaryCols.length){
    const names=primaryCols.join(', ');
    constraints.push(meta(address,'Constraints','PRIMARY KEY',names,'key',`Primary key\nTable: ${table}\nColumns: ${names}\n`,'primary'));
  }
  for(const c of columns){
    const name=str(c.name);
    if(name&&c.nullable===false)constraints.push(meta(address,'Constraints',`NOT NULL · ${name}`,str(c.dataType),'lock',`Not nullable\nTable: ${table}\nColumn: ${name}\n`,'notNull'));
  }
  const foreign:CatalogObject[]=[];
  for(const [i,fk] of rows(raw.foreignKeys).entries()){
    const columns=values(fk.columns).join(', '),target=[str(fk.refSchema),str(fk.refTable)].filter(Boolean).join('.');
    if(!target||!columns)continue;
    const reference=`${target} (${values(fk.refColumns).join(', ')})`;
    const label=`${columns} → ${target}`;
    foreign.push(meta(address,'Foreign Keys',label,reference,'references',`Foreign key\nTable: ${table}\nColumns: ${columns}\nReferences: ${reference}\n`,String(i)));
  }
  for(const trigger of rows(raw.triggers)){
    const name=str(trigger.name);if(!name)continue;
    triggers.push(leaf(address,'Triggers',name,[str(trigger.timing),str(trigger.events)].filter(Boolean).join(' · '),'zap',
      {kind:'ddl',objectKind:'trigger',name,address}));
  }
  const grants:CatalogObject[]=[];
  if(engine.tableGrants){
    const rawGrants=await engine.tableGrants(address.id,address.schema,address.table).catch(()=>[]);
    for(const [i,g] of rawGrants.entries()){
      const detail=`${g.privilege}${g.grantable?' (WITH GRANT OPTION)':''}`;
      const summary=`Grant on ${table}\nGrantee: ${g.grantee}\nPrivilege: ${g.privilege}\nGrantable: ${g.grantable?'Yes':'No'}${g.grantor?'\nGrantor: '+g.grantor:''}\n`;
      grants.push(meta(address,'Grants',`${g.grantee} · ${g.privilege}`,detail,'shield',summary,String(i)));
    }
  }
  return [...group(address,'Indexes','list-ordered',indexes),...group(address,'Constraints','key',constraints),
    ...group(address,'Foreign Keys','references',foreign),...group(address,'Triggers','zap',triggers),
    ...group(address,'Grants','shield',grants)];
}

export async function schemaObjectNodes(engine:Engine,address:Address):Promise<ObjectGroup[]>{
  const raw=await engine.objectCommand('db_schema_objects',address);
  if(!record(raw))throw new Error('Invalid schema metadata returned by database server.');
  const groups:Array<{label:string;icon:string;objects:CatalogObject[]}>=
    [{label:'Routines',icon:'symbol-function',objects:[]},{label:'Packages',icon:'package',objects:[]},{label:'Sequences',icon:'symbol-number',objects:[]}];
  for(const [i,routine] of rows(raw.routines).entries()){
    const name=str(routine.name),kind=routine.kind;if(!name||(kind!=='procedure'&&kind!=='function'))continue;
    const args=str(routine.arguments),returns=str(routine.returns);
    const detail=`${kind} (${args})${returns?' → '+returns:''}`;
    groups[0].objects.push(leaf(address,'Routines',name,detail,'symbol-function',{kind:'ddl',objectKind:kind,name,address},String(i)));
  }
  for(const value of rows(raw.packages)){
    const name=str(value.name);if(name)groups[1].objects.push(leaf(address,'Packages',name,'Package','package',{kind:'ddl',objectKind:'package',name,address}));
  }
  for(const value of rows(raw.sequences)){
    const name=str(value.name);if(name)groups[2].objects.push(leaf(address,'Sequences',name,str(value.dataType),'symbol-number',{kind:'ddl',objectKind:'sequence',name,address}));
  }
  return groups.flatMap(x=>group(address,x.label,x.icon,x.objects));
}
const scheme='vscode-db-definition';
const documents=new WeakMap<vscode.ExtensionContext,Map<string,string>>();
export function isObjectDocument(document:vscode.TextDocument){return document.uri.scheme===scheme;}
type DefinitionEngine = Engine & Partial<Pick<Sidecar,'query'|'sources'>>;
function oracleLiteral(value:string){
  if(!value||value.length>512||/[\u0000-\u001f]/u.test(value))throw new Error('Invalid Oracle catalog identifier.');
  return "'" + value.replace(/'/g,"''") + "'";
}
export async function objectDefinition(engine:DefinitionEngine,definition:Extract<Definition,{kind:'ddl'}>):Promise<string>{
  const {address,objectKind,name}=definition;
  const {id,schema}=address;
  try {
    const result=await engine.objectCommand('db_object_ddl',{id,schema,kind:objectKind,name});
    if(typeof result!=='string'||!result.trim())throw new Error('This database did not return an accessible object definition.');
    return result;
  } catch(original){
    if(objectKind!=='sequence'||!engine.query||!engine.sources||!(await engine.sources()).some(source=>source.id===id&&source.driver==='oracle'))throw original;
    // Oracle v0.1.57's native sequence query uses PostgreSQL escape strings.
    // Names are metadata-derived values, not SQL identifiers; escape Oracle literals.
    const text=`SELECT DBMS_METADATA.GET_DDL('SEQUENCE', ${oracleLiteral(name)}, ${oracleLiteral(schema)}) AS DDL FROM DUAL`;
    const [outcome]=await engine.query({id,text,from:0,to:text.length,maxRows:1,capture:{rows:1,cellUnits:262144}});
    if(outcome?.kind==='error')throw new Error(outcome.message);
    if(outcome?.kind!=='rows'||outcome.grid.truncated||!outcome.grid.rows[0]?.[0])throw original;
    return outcome.grid.rows[0][0];
  }
}
export async function openObjectDocument(context:vscode.ExtensionContext,engine:DefinitionEngine,node:CatalogObject){
  const definition=node.definition;
  let content:string;
  if(definition.kind==='metadata')content=definition.text;
  else content=await objectDefinition(engine,definition);
  let entries=documents.get(context);
  if(!entries){
    const storage=new Map<string,string>();
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(scheme,{provideTextDocumentContent:uri=>storage.get(uri.toString())??''}));
    context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(doc=>{if(isObjectDocument(doc))storage.delete(doc.uri.toString());}));
    documents.set(context,storage);
    entries=storage;
  }
  const extension=definition.kind==='ddl'?'sql':'txt';
  const label=node.label.replace(/[\\/\u0000-\u001f]/g,'_');
  const uri=vscode.Uri.from({scheme,path:`/${randomUUID()}/${label}.${extension}`});
  entries.set(uri.toString(),content);
  try {await vscode.window.showTextDocument(uri,{preview:true});}
  catch(error){entries.delete(uri.toString());throw error;}
}
