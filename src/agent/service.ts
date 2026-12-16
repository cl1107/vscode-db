import {createHash} from 'node:crypto';
import type {Sidecar,Source,TableDetails} from '../sidecar';
import type {WorkspaceConnections} from '../workspace-connections';
import {AgentError,workspaceKey as fingerprintWorkspace} from './protocol';
import {isAgentSql,AGENT_SQL_DEFAULT_ROWS,AGENT_SQL_MAX_ROWS} from './query-contract';

// This service cannot invoke arbitrary sidecar commands or access UI credentials.
export type AgentSqlInput={sql:string;limit:number;write:boolean};
export type AgentSqlGrant=Grant & {mode:'read'|'write'};
export type AgentSqlExecutor={
  grants():readonly AgentSqlGrant[];
  supports(source:Source,write:boolean):boolean;
  confirm(source:Source,input:AgentSqlInput):Promise<boolean>;
  execute(source:Source,input:AgentSqlInput,signal:AbortSignal,authorize:()=>Promise<void>):Promise<unknown>;
};
type Catalog = Pick<Sidecar,'running'|'revision'|'sources'|'connected'|'schemas'|'tables'|'tableDetails'>;
export type AgentHost = {
  root():string|undefined;
  sql?:AgentSqlExecutor;
  workspace:Pick<WorkspaceConnections,'has'|'defaultId'|'schema'>;
  grants():readonly Grant[];
  sidecar():Catalog|undefined;
  busy(id:string):boolean;
  active():{sourceId:string;schema?:string}|undefined;
};

export type Grant = {id:string; fingerprint:string};
export function grantFor(root:string,source:Source):Grant {
  // Bind approval to the saved profile, not just a reusable id. Never copy the
  // profile (which includes e.g. SSH settings) into workspace state or replies.
  return {id:source.id,fingerprint:createHash('sha256').update(JSON.stringify([root,source])).digest('hex')};
}

const identifier=(s:unknown):s is string=>typeof s==='string'&&s.length<=256&&!!s.trim()&&!/[\x00-\x1f\x7f]/.test(s);
export const eligibleForSql=(source:Source,workspace:AgentHost['workspace'])=>
  /^[\w-]{1,128}$/.test(source.id)&&workspace.has(source.id)&&identifier(source.name)&&isAgentSql(source.name);
export const eligible=(source:Source,workspace:AgentHost['workspace'])=>
  source.readOnly===true&&eligibleForSql(source,workspace);

const denySql=()=>new AgentError('NOT_ALLOWED','Enable this mode for the linked profile in Manage Agent SQL Permissions.');
const unavailableSql=()=>new AgentError('SQL_UNAVAILABLE','No isolated session is available for this profile and SQL mode.');
const unknownWrite=()=>new AgentError('OUTCOME_UNKNOWN','Write outcome unknown. Verify the database in VS Code before attempting anything again.');

function sqlInput(params:Record<string,unknown>):AgentSqlInput{
  const {sql,mode='read',limit=AGENT_SQL_DEFAULT_ROWS}=params;
  if(Object.keys(params).some(k=>!['connection','mode','sql','limit'].includes(k))||
    !identifier(params.connection)||!isAgentSql(sql)||(mode!=='read'&&mode!=='write')||
    typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>AGENT_SQL_MAX_ROWS)
    throw new AgentError('INVALID_PARAMS','Supply an exact connection ID, one SQL statement (up to 4096 characters), and an optional limit from 1 to 100.');
  return {sql,limit,write:mode==='write'};
}

const parameters=new Map<string,string[]>([
  ['status',[]],['connections',[]],['context',[]],
  ['schemas',['connection','limit']],['tables',['connection','schema','limit']],
  ['search',['connection','schema','keyword','limit']],['describe',['connection','schema','table']]
]);

function validate(method:string,params:Record<string,unknown>) {
  const keys=parameters.get(method);
  if(!keys)throw new AgentError('METHOD_NOT_FOUND','Unknown VS Code DB Agent method.');
  if(Object.keys(params).some(k=>!keys.includes(k))||
     keys.some(k=>k!=='limit'&&(k!=='schema'||params.schema!==undefined)&&!identifier(params[k]))||
     (params.limit!==undefined&&!(typeof params.limit==='number'&&Number.isInteger(params.limit)&&params.limit>=1&&params.limit<=200))){
    throw new AgentError('INVALID_PARAMS','Check the required identifiers (1–256 characters) and limit (1–200).');
  }
}

function describe(details:TableDetails) {
  // Column defaults and free-form comments can contain private application data.
  return {
    columns:details.columns.map(({name,dataType,nullable,primaryKey})=>({name,dataType,nullable,primaryKey})),
    indexes:details.indexes.map(({name,unique,columns,key})=>({name,unique,columns,key})),
    foreignKeys:details.foreignKeys.map(({columns,refSchema,refTable,refColumns})=>({columns,refSchema,refTable,refColumns}))
  };
}

const deny=()=>new AgentError('NOT_ALLOWED','Choose a linked read-only profile in Manage Agent Connections.');
const offline=()=>new AgentError('NOT_CONNECTED','Expand the approved connection in VS Code DB first.');
const cancelled=()=>new AgentError('CANCELLED','Agent request cancelled.');
const maxBytes=256*1024;

export function agentService(root:string,host:AgentHost) {
  // Only one outstanding modal (or executing statement) per gateway. Keep the
  // slot until an aborted modal is dismissed so stale requests cannot pile up.
  let pendingSql=false;
  const grants=()=>host.sql?.grants()??[];
  const permittedSql=(source:Source,key:string,write:boolean)=>
    eligibleForSql(source,host.workspace)&&(!write||!source.readOnly)&&grants().some(g=>
      g.id===source.id&&g.mode===(write?'write':'read')&&g.fingerprint===grantFor(key,source).fingerprint);
  return async(method:string,params:Record<string,unknown>,signal:AbortSignal,workspaceKey:string):Promise<unknown>=>{
    const input=method==='query'?sqlInput(params):undefined;
    if(!input)validate(method,params);
    function checkWorkspace(){
      if(signal.aborted)throw cancelled();
      if(root!==host.root())throw deny();
    }
    checkWorkspace();
    const db=host.sidecar();
    const id=params.connection as string|undefined;
    if(input){
      const sql=host.sql;
      const mode=input.write?'write':'read';
      if(!sql||!id||!host.workspace.has(id)||!grants().some(g=>g.id===id&&g.mode===mode))throw denySql();
      if(!db?.running)throw unavailableSql();
      if(pendingSql)throw new AgentError('BUSY','Approve or dismiss the pending Agent SQL request in VS Code first.');
      pendingSql=true;
      const revision=db.revision;
      try{
        function checkSql(){
          checkWorkspace();
          if(!db||host.sidecar()!==db||!db.running||db.revision!==revision)throw unavailableSql();
          if(!id||!host.workspace.has(id)||!grants().some(g=>g.id===id&&g.mode===mode))throw denySql();
        }
        const getSource=async()=>{
          checkSql();
          const matches=(await db.sources().catch(()=>{throw unavailableSql();})).filter(s=>s.id===id);
          checkSql();
          if(matches.length!==1||!permittedSql(matches[0],workspaceKey,input.write))throw denySql();
          if(!sql.supports(matches[0],input.write))throw unavailableSql();
          return matches[0];
        };
        const source=await getSource();
        const approved=grantFor(workspaceKey,source).fingerprint;
        const authorize=async()=>{
          checkSql();
          const current=await getSource();
          const currentKey=await fingerprintWorkspace(root).catch(()=>undefined);
          checkSql();
          if(currentKey!==workspaceKey||!permittedSql(current,workspaceKey,input.write)||
            grantFor(workspaceKey,current).fingerprint!==approved)throw denySql();
        };
        const accepted=await sql.confirm(source,input);
        checkSql();
        if(!accepted)throw new AgentError('APPROVAL_DENIED','The request was not approved in VS Code.');
        await authorize();
        let result:unknown;
        try{
          result=await sql.execute(source,input,signal,authorize);
        }catch(error){
          if(error instanceof AgentError)throw error;
          throw input.write?unknownWrite():new AgentError('SQL_FAILED','The isolated query did not complete.');
        }
        // A lost reply or vanished grant must not echo rows to an agent. A
        // cancelled transport does not imply the database rolled back a write.
        try{await authorize();}catch(error){throw input.write?unknownWrite():error;}
        if(Buffer.byteLength(JSON.stringify(result??null))>maxBytes)
          throw new AgentError('RESULT_TOO_LARGE','Result exceeds 256 KiB. The statement executed; do not retry a write.');
        return result;
      }finally{pendingSql=false;}
    }
    const listSql=(s:Source)=>({
      ...(permittedSql(s,workspaceKey,false)&&host.sql?.supports(s,false)?{sqlRead:true as const}:{}),
      ...(permittedSql(s,workspaceKey,true)&&host.sql?.supports(s,true)?{sqlWrite:true as const}:{})
    });
    const status=(metadataOnly:boolean)=>({enabled:true,metadataOnly,sidecarRunning:!!db?.running});
    if(method==='status'&&(!db?.running||!grants().length))return status(true);
    const permitted=()=>!!id&&host.workspace.has(id)&&host.grants().some(g=>g.id===id);
    if(id&&!permitted())throw deny();
    if(!host.grants().length&&!grants().length)return method==='connections'?{connections:[],truncated:false}:{active:null,defaultConnection:null};
    if(!db?.running)throw offline();
    const revision=db.revision;
    const check=()=>{
      checkWorkspace();
      if(host.sidecar()!==db||!db.running||revision!==db.revision)throw offline();
      if(id&&!permitted())throw deny();
      if(id&&host.busy(id))throw new AgentError('BUSY','Finish active queries and manual transactions in VS Code first.');
    };
    // Metadata RPCs are not cancellable. Check both sides of each await so a
    // timeout, revocation, or sidecar replacement cannot trigger another RPC.
    async function read<T>(operation:()=>Promise<T>){
      check();
      const result=await operation().catch(()=>{throw new AgentError('CATALOG_ERROR','Could not read metadata. Check the connection in VS Code.');});
      check();
      return result;
    }
    const sources=await read(()=>db.sources());
    // The metadata RPCs resolve sources by id. An ambiguous id cannot be authorized.
    if(new Set(sources.map(s=>s.id)).size!==sources.length)throw deny();
    const metadataGrants=new Map(host.grants().map(g=>[g.id,g.fingerprint]));
    const allowed=sources.filter(s=>eligible(s,host.workspace)&&metadataGrants.get(s.id)===grantFor(workspaceKey,s).fingerprint);
    if(method==='status')return status(!sources.some(s=>Object.keys(listSql(s)).length));
    if(method==='connections'){
      const items=sources.flatMap(source=>{
        const {id,name,driver,readOnly}=source;
        const sqlModes=listSql(source);
        return allowed.includes(source)||Object.keys(sqlModes).length?[{id,name,driver,readOnly,...sqlModes}]:[];
      });
      return {connections:items.slice(0,200),truncated:items.length>200};
    }
    if(method==='context'){
      const active=host.active(),defaultId=host.workspace.defaultId;
      return {
        active:active&&allowed.some(s=>s.id===active.sourceId)?{connection:active.sourceId,schema:identifier(active.schema)?active.schema:undefined}:null,
        defaultConnection:allowed.some(s=>s.id===defaultId)?defaultId:null
      };
    }
    if(!id||!allowed.some(s=>s.id===id))throw deny();
    if(!await read(()=>db.connected(id)))throw offline();
    const limit=(params.limit as number|undefined)??100;
    const schemas=await read(()=>db.schemas(id));
    let result:unknown;
    if(method==='schemas'){
      result={schemas:schemas.slice(0,limit),truncated:schemas.length>limit};
    }else{
      const schema=(params.schema as string|undefined)??host.workspace.schema(id)??(schemas.length===1?schemas[0]:undefined);
      if(!identifier(schema)||!schemas.includes(schema))throw new AgentError('SCHEMA_REQUIRED','Choose an exact schema name from schemas.');
      const catalog=await read(()=>db.tables(id,schema));
      if(method==='describe'){
        const table=params.table as string;
        if(!catalog.some(t=>t.name===table))throw new AgentError('NOT_FOUND','Choose an exact table name from tables.');
        result={schema,table,...describe(await read(()=>db.tableDetails(id,schema,table)))};
      }else{
        const keyword=(params.keyword as string|undefined)?.toLowerCase();
        const matches=keyword?catalog.filter(t=>t.name.toLowerCase().includes(keyword)):catalog;
        result={schema,tables:matches.slice(0,limit).map(({name,kind})=>({name,kind})),truncated:matches.length>limit};
      }
    }
    const current=await read(()=>db.sources());
    if(!current.some(s=>s.id===id&&grantFor(workspaceKey,s).fingerprint===metadataGrants.get(id))||
       !host.grants().some(g=>g.id===id&&g.fingerprint===metadataGrants.get(id)))throw deny();
    if(Buffer.byteLength(JSON.stringify(result))>maxBytes)throw new AgentError('RESULT_TOO_LARGE','Metadata exceeds 256 KiB. Narrow the request.');
    return result;
  };
}
