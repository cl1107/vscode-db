import {createHash} from 'node:crypto';
import type {Sidecar,Source,TableDetails} from '../sidecar';
import type {WorkspaceConnections} from '../workspace-connections';
import {AgentError} from './protocol';

// No generic RPC, editor contents, history, credential access, connect, or SQL
// capability. Protocol 4 cannot guarantee an isolated, server-read-only query.
type Catalog = Pick<Sidecar,'running'|'revision'|'sources'|'connected'|'schemas'|'tables'|'tableDetails'>;
export type AgentHost = {
  root():string|undefined;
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
export const eligible=(source:Source,workspace:AgentHost['workspace'])=>
  source.readOnly===true&&/^[\w-]{1,128}$/.test(source.id)&&workspace.has(source.id)&&identifier(source.name);

const parameters=new Map<string,string[]>([
  ['status',[]],['connections',[]],['context',[]],
  ['schemas',['connection','limit']],['tables',['connection','schema','limit']],
  ['search',['connection','schema','keyword','limit']],['describe',['connection','schema','table']]
]);

function validate(method:string,params:Record<string,unknown>) {
  const keys=parameters.get(method);
  if(!keys)throw new AgentError('METHOD_NOT_FOUND','Only catalog metadata is available. SQL execution is disabled.');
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
const cancelled=()=>new AgentError('CANCELLED','Metadata request cancelled.');
const maxBytes=256*1024;

export function agentService(root:string,host:AgentHost) {
  return async(method:string,params:Record<string,unknown>,signal:AbortSignal,workspaceKey:string):Promise<unknown>=>{
    validate(method,params);
    function checkWorkspace(){
      if(signal.aborted)throw cancelled();
      if(root!==host.root())throw deny();
    }
    checkWorkspace();
    const db=host.sidecar();
    if(method==='status')return {enabled:true,metadataOnly:true,sidecarRunning:!!db?.running};
    const id=params.connection as string|undefined;
    const permitted=()=>!!id&&host.workspace.has(id)&&host.grants().some(g=>g.id===id);
    if(id&&!permitted())throw deny();
    if(!host.grants().length)return method==='connections'?{connections:[],truncated:false}:{active:null,defaultConnection:null};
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
    const grants=new Map(host.grants().map(g=>[g.id,g.fingerprint]));
    const allowed=sources.filter(s=>eligible(s,host.workspace)&&grants.get(s.id)===grantFor(workspaceKey,s).fingerprint);
    if(method==='connections')return {
      connections:allowed.slice(0,200).map(({id,name,driver,readOnly})=>({id,name,driver,readOnly})),
      truncated:allowed.length>200
    };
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
    if(!current.some(s=>s.id===id&&grantFor(workspaceKey,s).fingerprint===grants.get(id))||
       !host.grants().some(g=>g.id===id&&g.fingerprint===grants.get(id)))throw deny();
    if(Buffer.byteLength(JSON.stringify(result))>maxBytes)throw new AgentError('RESULT_TOO_LARGE','Metadata exceeds 256 KiB. Narrow the request.');
    return result;
  };
}
