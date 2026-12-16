import {isAbsolute, join} from 'node:path';
import {chmod, mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import type {Outcome,Source} from '../sidecar';
import {AgentError, outcomeUnknown, runtimeDirectory} from './protocol';
import {isAgentSql, AGENT_SQL_MAX_ROWS} from './query-contract';

export type AgentSqlInput={sql:string;limit:number;write:boolean;schema?:string};
export type AgentCredentials={password?:string;sshSecret?:string};
export type AgentQueryResult=Omit<Extract<Outcome,{kind:'rows'}>,'sql'>|Omit<Extract<Outcome,{kind:'affected'}>,'sql'>;
type Statement={text:string;from:number;to:number};
export type AgentRpc=(cmd:AgentCommand,args:Record<string,unknown>,window:string,ms?:number)=>Promise<unknown>;
export type AgentCommand='open_project'|'close_project'|'project_trust_set'|'project_trust_remove_location'|
  'db_sources'|'db_statements'|'db_set_password'|'db_set_ssh_secret'|'db_connect'|'db_execute'|'db_disconnect'|'cancel_request';

const unsupported=()=>new AgentError('SQL_UNSUPPORTED','No supported isolated SQL session for this connection and mode.');
const cancelled=()=>new AgentError('CANCELLED','Agent request cancelled before SQL was sent.');
const setupFailed=()=>new AgentError('SQL_UNAVAILABLE','Could not set up the isolated Agent connection. Check the saved profile and credentials in VS Code.');

export function supportsAgentSql(source:Source,write:boolean) {
  if(write&&source.readOnly)return false;
  if(source.driver==='sqlite')return isAbsolute(source.file);
  // These drivers require stronger read-only guarantees than the .57 sidecar's
  // client-side SQL classification. A writable profile may still opt into writes.
  if(!write)return false;
  if(source.driver==='clickhouse')return false;
  if(source.driver==='oracle'&&!/^[A-Za-z0-9_$#.-]+$/.test(source.database))return false;
  if(![source.host,source.database,source.user].every(s=>s.length<=1024&&!/[\u0000-\u001f\u007f]/u.test(s)))return false;
  if(source.ssh?.enabled) {
    const {auth,keyFile,port}=source.ssh;
    if(auth==='keyPair'&&!isAbsolute(keyFile)&&!keyFile.startsWith('~/'))return false;
    if(port!==undefined&&(!Number.isInteger(port)||port<1||port>65535))return false;
  }
  return Number.isInteger(source.port)&&source.port>=1&&source.port<=65535;
}

function toml(value:string|boolean|number) {
  if(typeof value==='string'&&/[\ud800-\udfff]/u.test(value))throw unsupported();
  return JSON.stringify(value).replace(/\x7f/g,'\\u007f');
}

async function scratchProfile(path:string,id:string,source:Source,write:boolean) {
  const store=join(path,'.openidea');
  const values:Record<string,string|boolean|number>={
    id,name:'VS Code DB Agent',driver:source.driver,readOnly:!write,savePassword:false
  };
  if(source.driver==='sqlite')values.file=source.file;
  else Object.assign(values,{host:source.host,port:source.port,database:source.database,user:source.user,ssl:source.ssl});
  const pairs=(record:Record<string,string|boolean|number>)=>Object.entries(record).map(([k,v])=>k+' = '+toml(v)).join('\n');
  let content='[[data-source]]\n'+pairs(values)+'\n';
  if(source.driver!=='sqlite'&&source.ssh?.enabled) {
    const {enabled,host,port,user,auth,keyFile}=source.ssh;
    content+='\n[data-source.ssh]\n'+pairs({enabled,host,...(port?{port}:{}),user,auth,keyFile,saveSecret:false})+'\n';
  }
  await mkdir(store,{mode:0o700});
  await writeFile(join(store,'data-sources.toml'),content,{flag:'wx',mode:0o600});
}

function oneStatement(input:AgentSqlInput) {
  if(!isAgentSql(input.sql)||!Number.isInteger(input.limit)||input.limit<1||input.limit>AGENT_SQL_MAX_ROWS)
    throw new AgentError('INVALID_PARAMS','Invalid SQL or row limit.');
  // Fail closed across driver dialect and nonstandard quoting differences.
  // Even an apparent literal or comment can hide a terminator to a SQL lexer.
  const text=input.sql.trim().replace(/;$/,'');
  if(!text.trim()||text.includes(';')||/\/\*\s*(?:M?!)|\/\*\+/i.test(text))
    throw new AgentError('INVALID_SQL','Send a single statement without internal semicolons or executable comments.');
  const keyword=/^([A-Za-z]+)\b/.exec(text)?.[1]?.toUpperCase();
  const allowed=input.write
    ? ['SELECT','WITH','VALUES','INSERT','UPDATE','DELETE','MERGE','REPLACE','CREATE','ALTER','DROP','TRUNCATE','RENAME','COMMENT','GRANT','REVOKE']
    : ['SELECT','WITH','VALUES'];
  if(!keyword||!allowed.includes(keyword))
    throw new AgentError('INVALID_SQL','Session control, scripts, and procedural blocks are not supported.');
}

export async function executeInAgentProject(
  rpc:AgentRpc, request:number, source:Source, input:AgentSqlInput,
  credentials:AgentCredentials, signal:AbortSignal, authorize:()=>Promise<void>,
  decodeStatements:(raw:unknown)=>Statement[], decodeOutcomes:(raw:unknown)=>Outcome[]
):Promise<AgentQueryResult> {
  if(!supportsAgentSql(source,input.write))throw unsupported();
  oneStatement(input);
  if(signal.aborted)throw cancelled();
  const session=randomUUID();
  const window='vscode-db-agent-'+session;
  const id='vscode-db-agent-'+session;
  let dir:string|undefined, path:string|undefined, opened=false, trusted=false, dispatched=false;
  const call=(cmd:AgentCommand,args:Record<string,unknown>={},ms=10_000)=>rpc(cmd,args,window,ms);
  const cancel=()=>{void call('cancel_request',{id:request},2500).catch(()=>{});};
  try {
    dir=await mkdtemp(join(await runtimeDirectory(true),'query-'));
    await chmod(dir,0o700);
    path=await realpath(dir);
    await scratchProfile(path,id,source,input.write);
    if(signal.aborted)throw cancelled();
    opened=true;
    await call('open_project',{path});
    trusted=true;
    await call('project_trust_set',{path,trusted:true,folder:false});
    const profiles=await call('db_sources');
    if(!Array.isArray(profiles)||profiles.filter(p=>p?.id===id&&p?.driver===source.driver&&p?.global===false&&p?.readOnly===!input.write).length!==1)
      throw setupFailed();
    const statements=decodeStatements(await call('db_statements',{id,text:input.sql,from:0,to:input.sql.length}));
    if(statements.length!==1)
      throw new AgentError('INVALID_SQL','Send exactly one complete SQL statement.');
    if(signal.aborted)throw cancelled();
    if(source.driver!=='sqlite') {
      await call('db_set_password',{id,password:credentials.password??null,save:false});
      if(source.ssh?.enabled&&source.ssh.auth!=='openSsh')
        await call('db_set_ssh_secret',{id,secret:credentials.sshSecret??null,save:false});
    }
    if(signal.aborted)throw cancelled();
    await authorize();
    if(signal.aborted)throw cancelled();
    await call('db_connect',{id});
    await authorize();
    if(signal.aborted)throw cancelled();
    signal.addEventListener('abort',cancel,{once:true});
    dispatched=true;
    const raw=await call('db_execute',{request,id,statements,maxRows:input.limit,schema:input.schema??null,cellLimit:128},100_000);
    if(signal.aborted)throw input.write?outcomeUnknown():new AgentError('CANCELLED','SQL request was cancelled.');
    const outcomes=decodeOutcomes(raw);
    const result=outcomes[0];
    if(outcomes.length!==1||!result||result.kind==='error')
      throw input.write?outcomeUnknown():new AgentError('SQL_FAILED','The database did not return a successful result.');
    return result.kind==='rows'?{kind:'rows',grid:result.grid}:{kind:'affected',count:result.count,elapsedMs:result.elapsedMs};
  } catch(error) {
    if(error instanceof AgentError)throw error;
    if(dispatched)throw input.write?outcomeUnknown():new AgentError('SQL_FAILED','The isolated query did not complete.');
    if(signal.aborted)throw cancelled();
    throw setupFailed();
  } finally {
    signal.removeEventListener('abort',cancel);
    if(opened) {
      await call('db_disconnect',{id,wholeSource:true},2500).catch(()=>{});
      await call('close_project',{},2500).catch(()=>{});
    }
    if(trusted&&path)await call('project_trust_remove_location',{path},2500).catch(()=>{});
    if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>{});
  }
}
