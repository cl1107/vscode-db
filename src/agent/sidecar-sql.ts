import {isAbsolute} from 'node:path';
import type {Outcome,Source} from '../sidecar';
import {AgentError, outcomeUnknown} from './protocol';
import {isAgentSql, AGENT_SQL_MAX_ROWS} from './query-contract';

export type AgentSqlInput={sql:string;limit:number;write:boolean;schema?:string};
export type AgentCredentials={password?:string;sshSecret?:string};
export type AgentQueryResult=Omit<Extract<Outcome,{kind:'rows'}>,'sql'>|Omit<Extract<Outcome,{kind:'affected'}>,'sql'>;
type Statement={text:string;from:number;to:number};
export type AgentRpc=(cmd:AgentCommand,args:Record<string,unknown>,ms?:number)=>Promise<unknown>;
export type AgentCommand='db_statements'|'db_agent_execute'|'cancel_request';

const unsupported=()=>new AgentError('SQL_UNSUPPORTED','No supported isolated SQL session for this connection and mode.');
const cancelled=()=>new AgentError('CANCELLED','Agent request cancelled before SQL was sent.');

/**
 * Native .NET 11 vscode-db-server supports isolated writable Agent sessions across all 6 drivers,
 * and database-enforced read-only Agent sessions on drivers with true engine-level read-only guarantees
 * (SQLite, PostgreSQL, MySQL/MariaDB, Oracle, ClickHouse).
 * SQL Server only supports ApplicationIntent routing hints (not enforced read-only), so read-only mode fails closed.
 */
export function supportsAgentSql(source:Source,write:boolean) {
  if(write&&source.readOnly)return false;
  if(!write&&source.driver==='sqlServer')return false;
  if(source.driver==='sqlite')return isAbsolute(source.file);
  if(source.driver==='oracle'&&!source.database.trim())return false;
  if(![source.host,source.database,source.user].every(s=>s.length<=1024&&!/[\u0000-\u001f\u007f]/u.test(s)))return false;
  if(source.ssh?.enabled) {
    const {auth,keyFile,port}=source.ssh;
    if(auth==='keyPair'&&!isAbsolute(keyFile)&&!keyFile.startsWith('~/'))return false;
    if(port!==undefined&&(!Number.isInteger(port)||port<1||port>65535))return false;
  }
  return Number.isInteger(source.port)&&source.port>=1&&source.port<=65535;
}

function oneStatement(input:AgentSqlInput) {
  if(!isAgentSql(input.sql)||!Number.isInteger(input.limit)||input.limit<1||input.limit>AGENT_SQL_MAX_ROWS)
    throw new AgentError('INVALID_PARAMS','Invalid SQL or row limit.');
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

export async function executeInAgentSession(
  rpc:AgentRpc, request:number, source:Source, input:AgentSqlInput,
  credentials:AgentCredentials, signal:AbortSignal, authorize:()=>Promise<void>,
  decodeStatements:(raw:unknown)=>Statement[], decodeOutcome:(raw:unknown)=>Outcome
):Promise<AgentQueryResult> {
  if(!supportsAgentSql(source,input.write))throw unsupported();
  oneStatement(input);
  if(signal.aborted)throw cancelled();

  let dispatched=false;
  const cancel=()=>{void rpc('cancel_request',{id:request},2500).catch(()=>{});};
  try {
    const statements=decodeStatements(await rpc('db_statements',{id:source.id,driver:source.driver,text:input.sql,from:0,to:input.sql.length},10_000));
    if(statements.length!==1)
      throw new AgentError('INVALID_SQL','Send exactly one complete SQL statement.');
    if(signal.aborted)throw cancelled();

    await authorize();
    if(signal.aborted)throw cancelled();

    signal.addEventListener('abort',cancel,{once:true});
    dispatched=true;
    const raw=await rpc('db_agent_execute',{
      request,
      source,
      sql:input.sql,
      limit:input.limit,
      write:input.write,
      schema:input.schema??null,
      password:credentials.password??null,
      sshSecret:credentials.sshSecret??null,
      cellLimit:128,
      timeoutSeconds:90
    },100_000);

    if(signal.aborted)throw input.write?outcomeUnknown():new AgentError('CANCELLED','SQL request was cancelled.');
    const result=decodeOutcome(raw);
    if(result.kind==='error')
      throw input.write?outcomeUnknown():new AgentError('SQL_FAILED','The database did not return a successful result.');
    return result.kind==='rows'?{kind:'rows',grid:result.grid}:{kind:'affected',count:result.count,elapsedMs:result.elapsedMs};
  } catch(error) {
    if(error instanceof AgentError)throw error;
    if(dispatched)throw input.write?outcomeUnknown():new AgentError('SQL_FAILED','The isolated query did not complete.');
    if(signal.aborted)throw cancelled();
    throw new AgentError('SQL_UNAVAILABLE','Could not execute isolated Agent SQL. Check the saved profile and credentials in VS Code.');
  } finally {
    signal.removeEventListener('abort',cancel);
  }
}
