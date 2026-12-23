import {spawn} from 'node:child_process';
import {access, mkdir, realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {Transform, type TransformCallback} from 'node:stream';
import {createMessageConnection, StreamMessageReader, StreamMessageWriter} from 'vscode-jsonrpc/node';

import {executeInAgentSession,supportsAgentSql,type AgentCommand,type AgentCredentials,type AgentSqlInput} from './agent/sidecar-sql';
import {AgentError} from './agent/protocol';

import manifest from './server-platforms.json';
export const VERSION = manifest.version;
export const PROTOCOL = 2;
export const drivers = ['oracle', 'sqlite', 'postgres', 'mysql', 'sqlServer', 'clickhouse'] as const;
export type Driver = typeof drivers[number];
export type ServerDriver = Exclude<Driver,'sqlite'>;
export const colors = ['red','orange','yellow','green','blue','violet'] as const;
export type Color = typeof colors[number];
export type SshAuth = 'password'|'keyPair'|'openSsh';
/** SSH tunnel of a server data source: the database host/port are reached from the SSH host. */
export type Ssh = {enabled:boolean; host:string; port?:number; user:string; auth:SshAuth; keyFile:string};
type Base = {options?:{transaction?:string;defaultSchema?:string};id: string; name: string; readOnly: boolean; color?:Color; comment?:string};
export type Source = Base & (
  {driver:'sqlite'; file:string} |
  {driver:ServerDriver; host:string; port:number; database:string; user:string; ssl:'prefer'|'verifyFull'; ssh?:Ssh}
);
export const driverLabels:Record<Driver,string> = {
  oracle:'Oracle', sqlite:'SQLite', postgres:'PostgreSQL', mysql:'MySQL / MariaDB', sqlServer:'SQL Server', clickhouse:'ClickHouse'
};
/** Whether the SSH secret (password or key passphrase) must be sent before connecting. */
export function sshNeedsSecret(source:Source):boolean {
  return source.driver!=='sqlite'&&Boolean(source.ssh?.enabled)&&source.ssh?.auth!=='openSsh';
}
export function oracleEndpoint(value:string,mode:'service'|'sid'|'alias',host='localhost',port=1521) {
  const database=value.trim();
  if(database.startsWith('(')) return {host:'',port:1521,database};
  if(mode==='sid'){
    const sid=database.replace(/^sid:/i,'').trim();
    if(!/^[a-z0-9_$#.-]+$/i.test(sid))throw new Error('Invalid Oracle SID.');
    const address=host.includes(':')&&!host.startsWith('[')?'['+host+']':host;
    return {host:address,port,database:'sid:'+sid};
  }
  if(database.includes('/')){
    const match=/^(?:\/\/)?(\[[0-9a-f:.]+\]|[a-z0-9_.-]+)(?::(\d+))?\/([a-z0-9_$#.-]+)$/i.exec(database);
    if(!match) throw new Error('Use host:port/service, or a TNS descriptor for advanced Oracle options.');
    const parsedPort=Number(match[2]??1521);
    if(parsedPort<1||parsedPort>65535)throw new Error('Invalid Oracle port.');
    return {host:match[1],port:parsedPort,database:match[3]};
  }
  if(!/^[a-z0-9_$#.-]+$/i.test(database))throw new Error('Invalid Oracle service name or TNS alias.');
  if(mode==='alias')return {host:'',port:1521,database};
  const address=host.includes(':')&&!host.startsWith('[')?'['+host+']':host;
  return {host:address,port,database};
}
export type Column = {name:string; typeName:string};
export type CutCell={row:number;column:number;length:number};
export type Grid = {columns:Column[]; rows:(string|null)[][]; hasMore:boolean; elapsedMs:number; truncated:number; cutCells:CutCell[]};
export type Outcome = {kind:'rows'; sql:string; grid:Grid} | {kind:'affected'; sql:string; count:number; elapsedMs:number} | {kind:'error'; sql:string; message:string};
export type PlanNode = {parent:number|null; operation:string; params:string; properties:{name:string;value:string}[]};
export type Grant = {grantee:string; grantor:string|null; privilege:string; grantable:boolean};
export type SourceFolder = {id:string; name:string; order:number; sources:string[]};
export type DetailColumn = {generated?:boolean; autoIncrement?:boolean; mutationKey?:boolean; name:string; dataType:string; nullable:boolean; default:string|null; primaryKey:boolean; comment:string|null};
export type DetailIndex = {name:string; unique:boolean; incomplete?:boolean; columns:string[]; key:'primary'|'unique'|null};
export type ForeignKey = {schema:string; table:string; columns:string[]; refSchema:string; refTable:string; refColumns:string[]};
export type TableDetails = {engine?:string; comment:string|null; columns:DetailColumn[]; indexes:DetailIndex[]; foreignKeys:ForeignKey[]};
export type CompletionTable = {schema:string; name:string; kind:string; columns:{name:string;dataType:string;nullable:boolean;primaryKey:boolean;hasDefault:boolean}[]};
export type CompletionModel = {defaultSchema:string; tables:CompletionTable[]; foreignKeys:ForeignKey[]; truncated?:boolean};
export type ObjectRpcCommand = 'db_table_details'|'db_schema_objects'|'db_object_ddl';
export type TableRpcCommand = 'db_table_page'|'db_apply_edits'|'db_apply_result_edits'|'db_ddl'|'db_table_details'|'cancel_request';
type Statement = {text:string; from:number; to:number};

export function record(x:unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
function list<T>(x:unknown, decode:(value:unknown)=>T):T[] {
  if (!Array.isArray(x)) throw new Error('Unexpected database server response: expected a list.');
  return x.map(value=>decode(value));
}
function str(x:unknown):string {
  if (typeof x !== 'string') throw new Error('Unexpected database server response: expected text.');
  return x;
}
function field(x:unknown,k:string):unknown {
  if (!record(x)) throw new Error('Unexpected database server response: expected an object.');
  return x[k];
}
function num(x:unknown):number {
  if (typeof x !== 'number' || !Number.isFinite(x)) throw new Error('Unexpected database server response: expected a number.');
  return x;
}
function flag(x:unknown):boolean {
  if (typeof x !== 'boolean') throw new Error('Unexpected database server response: expected a flag.');
  return x;
}
function column(x:unknown,key='typeName'):Column {
  return {name:str(field(x,'name')), typeName:str(field(x,key))};
}
function statement(x:unknown):Statement {
  return {text:str(field(x,'text')), from:num(field(x,'from')), to:num(field(x,'to'))};
}
function outcome(x:unknown):Outcome {
  const sql=statement(field(x,'statement')).text;
  const err=field(x,'error');
  if (typeof err === 'string') return {kind:'error',sql,message:err};
  const raw=field(x,'result');
  const affected=field(raw,'affected');
  if(typeof affected==='number')return {kind:'affected',sql,count:num(affected),elapsedMs:num(field(raw,'elapsedMs'))};
  const rawCols=field(raw,'columns');
  if(!Array.isArray(rawCols))throw new Error('Unexpected database server response: expected a list.');
  const colCount=rawCols.length;
  const columns:Column[]=new Array(colCount);
  for(let i=0;i<colCount;i++)columns[i]=column(rawCols[i]);
  const rawRows=field(raw,'rows');
  if(!Array.isArray(rawRows))throw new Error('Unexpected database server response: expected a list.');
  const rowCount=rawRows.length;
  const rows:(string|null)[][]=new Array(rowCount);
  for(let r=0;r<rowCount;r++){
    const rawRow=rawRows[r];
    if(!Array.isArray(rawRow)||rawRow.length!==colCount){
      throw new Error(Array.isArray(rawRow)?'Unexpected database server response: row width mismatch.':'Unexpected database server response: expected a list.');
    }
    const row:(string|null)[]=new Array(colCount);
    for(let c=0;c<colCount;c++){
      const cell=rawRow[c];
      if(cell===null)row[c]=null;
      else if(typeof cell==='string')row[c]=cell;
      else throw new Error('Unexpected database server response: expected text.');
    }
    rows[r]=row;
  }
  const cuts=field(raw,'truncated');
  const cutCells=Array.isArray(cuts)?list(cuts,x=>({row:num(field(x,'row')),column:num(field(x,'column')),length:num(field(x,'length'))})):[];
  return {kind:'rows',sql,grid:{columns,rows,hasMore:flag(field(raw,'hasMore')),elapsedMs:num(field(raw,'elapsedMs')),truncated:cutCells.length,cutCells}};
}
const opt=(x:unknown)=>x===null||x===undefined?null:str(x);
function safeSsh(raw:unknown):Ssh|undefined {
  if(!record(raw))return undefined;
  const auth=raw.auth==='password'||raw.auth==='keyPair'?raw.auth:'openSsh';
  const port=typeof raw.port==='number'&&Number.isInteger(raw.port)?raw.port:undefined;
  return {enabled:raw.enabled===true,host:typeof raw.host==='string'?raw.host:'',port,user:typeof raw.user==='string'?raw.user:'',auth,keyFile:typeof raw.keyFile==='string'?raw.keyFile:''};
}
function safeSource(raw:unknown):Source {
  const id=str(field(raw,'id')), name=str(field(raw,'name')), driver=field(raw,'driver');
  const readOnly=flag(field(raw,'readOnly'));
  const colorValue=field(raw,'color'), commentValue=field(raw,'comment');
  const settings=field(raw,'options');
  const extra={
    ...(record(settings)?{options:{
      ...(typeof settings.transaction==='string'?{transaction:settings.transaction}:{}),
      ...(typeof settings.defaultSchema==='string'?{defaultSchema:settings.defaultSchema}:{})
    }}:{}),
    ...(colors.includes(colorValue as Color)?{color:colorValue as Color}:{}),
    ...(typeof commentValue==='string'&&commentValue?{comment:commentValue}:{})
  };
  if (driver === 'sqlite') return {id,name,driver,file:str(field(raw,'file')),readOnly,...extra};
  if (typeof driver!=='string'||!drivers.includes(driver as Driver)) throw new Error('Unsupported database driver.');
  const ssl=field(raw,'ssl');
  if (ssl !== 'prefer' && ssl !== 'verifyFull') throw new Error('Unsupported TLS setting.');
  const ssh=safeSsh(field(raw,'ssh'));
  return {id,name,driver:driver as ServerDriver,host:str(field(raw,'host')),port:num(field(raw,'port')),database:str(field(raw,'database')),user:str(field(raw,'user')),ssl,readOnly,...extra,...(ssh?{ssh}:{})};
}
function foreignKey(x:unknown):ForeignKey {
  return {schema:str(field(x,'schema')),table:str(field(x,'table')),columns:list(field(x,'columns'),str),
    refSchema:str(field(x,'refSchema')),refTable:str(field(x,'refTable')),refColumns:list(field(x,'refColumns'),str)};
}
function matchesSavedProfile(raw:unknown,source:Source) {
  try { return JSON.stringify(safeSource(raw))===JSON.stringify(source); }
  catch {return false;}
}
export function decodeTableDetails(raw:unknown):TableDetails {
  return {
    ...(typeof field(raw,'engine')==='string'?{engine:str(field(raw,'engine'))}:{}),
    comment:opt(field(raw,'comment')),
    columns:list(field(raw,'columns'),x=>({name:str(field(x,'name')),dataType:str(field(x,'dataType')),nullable:flag(field(x,'nullable')),
      ...(field(x,'generated')===true?{generated:true}:{}),
      ...(field(x,'autoIncrement')===true?{autoIncrement:true}:{}),
      ...(field(x,'mutationKey')===true?{mutationKey:true}:{}),default:opt(field(x,'default')),primaryKey:flag(field(x,'primaryKey')),comment:opt(field(x,'comment'))})),
    indexes:list(field(raw,'indexes'),x=>{
      const key=field(x,'key');
      return {name:str(field(x,'name')),unique:flag(field(x,'unique')),...(field(x,'incomplete')===true?{incomplete:true}:{}),columns:list(field(x,'columns'),str),key:key==='primary'||key==='unique'?key:null};
    }),
    foreignKeys:list(field(raw,'foreignKeys'),foreignKey)
  };
}
export function decodeCompletion(raw:unknown):CompletionModel {
  const truncated=field(raw,'truncated');
  return {
    defaultSchema:str(field(raw,'defaultSchema')),
    tables:list(field(raw,'tables'),x=>({schema:str(field(x,'schema')),name:str(field(x,'name')),kind:str(field(x,'kind')),
      columns:list(field(x,'columns'),c=>({name:str(field(c,'name')),dataType:str(field(c,'dataType')),nullable:flag(field(c,'nullable')),
        primaryKey:flag(field(c,'primaryKey')),hasDefault:flag(field(c,'hasDefault'))}))})),
    foreignKeys:list(field(raw,'foreignKeys'),foreignKey),
    ...(truncated===true?{truncated:true}:{})
  };
}
function planNode(x:unknown):PlanNode {
  const parent=field(x,'parent');
  return {parent:parent===null||parent===undefined?null:num(parent),operation:str(field(x,'operation')),params:str(field(x,'params')),
    properties:list(field(x,'properties'),p=>({name:str(field(p,'name')),value:str(field(p,'value'))}))};
}
export type SidecarOptions = {binary:string|(()=>Promise<string>); storage:string; workspaceStorage?:string; tnsAdmin?:string};
type Args = Record<string,unknown>;
type Command = AgentCommand|'db_sources'|'db_change_source'|'db_connect'|'db_disconnect'|'db_test'|
  'db_schemas'|'db_tables'|'db_diagram'|'db_statements'|'db_execute'|'db_release_console'|'db_connected'|'db_completion'|
  'db_set_manual_commit'|'db_finish_transaction'|'db_set_console_manual_commit'|'db_finish_console_transaction'|'db_history'|
  'db_remove_history'|'db_explain'|'db_databases'|'db_create_database'|'db_drop_database'|'db_table_grants'|
  'db_source_folders'|'db_save_source_folders'|'db_test_tunnel'|'db_trust_ssh_host'|TableRpcCommand|ObjectRpcCommand;

// Check Content-Length before vscode-jsonrpc can buffer an arbitrarily large frame.
export class RpcFrameGuard extends Transform {
  #header=Buffer.alloc(0);
  #remaining=0;
  constructor(private readonly limit=48*1024*1024){super();}
  override _transform(input:Buffer,_encoding:BufferEncoding,callback:TransformCallback) {
    try{
      let at=0;
      while(at<input.length){
        if(this.#remaining){
          const size=Math.min(input.length-at,this.#remaining);
          this.push(input.subarray(at,at+size));this.#remaining-=size;at+=size;
          continue;
        }
        const prior=this.#header.length;
        const head=Buffer.concat([this.#header,input.subarray(at,Math.min(input.length,at+8192-prior))]);
        const boundary=head.indexOf('\r\n\r\n');
        if(boundary<0){
          if(head.length>=8192)throw new Error('Invalid database server frame header.');
          this.#header=head;break;
        }
        const end=boundary+4;
        const sizes=[...head.subarray(0,boundary).toString('ascii').matchAll(/^Content-Length: *([0-9]+) *$/gim)];
        if(sizes.length!==1)throw new Error('Invalid database server frame length.');
        const size=Number(sizes[0][1]);
        if(!Number.isSafeInteger(size)||size<1||size>this.limit)
          throw new Error('Database server returned a result above the safe size limit. Use fewer rows or select fewer columns.');
        this.push(head.subarray(0,end));at+=end-prior;
        this.#header=Buffer.alloc(0);this.#remaining=size;
      }
      callback();
    }catch(error){callback(error instanceof Error?error:new Error(String(error)));}
  }
}

export class Sidecar {
  #client?: ReturnType<typeof createMessageConnection>;
  #child?: ReturnType<typeof spawn>;
  #ready?: Promise<void>;
  #request=0;
  #generation=0;
  #readDrivers=new Set<string>();
  #writeDrivers=new Set<string>();
  #catalogRevision=0;
  get catalogRevision(){return this.#catalogRevision;}
  invalidateCatalog(){this.#catalogRevision++;}
  #disposed=false;
  #exiting?:Promise<void>;
  #transportError?:Error;
  #mutation:Promise<unknown>=Promise.resolve();
  constructor(private readonly options:SidecarOptions) {}

  start():Promise<void> {
    if (this.#disposed) return Promise.reject(new Error('Database server was stopped. Retry the command.'));
    return this.#ready ??= this.#start().catch(e=>{this.close();throw e;});
  }
  async #start() {
    const {binary:binaryOption,storage,tnsAdmin}=this.options;
    const generation=this.#generation;
    const binary=typeof binaryOption==='function'?await binaryOption():binaryOption;
    if (generation!==this.#generation) throw new Error('Database server startup was stopped.');
    if (!isAbsolute(binary)) throw new Error('Set VS Code DB: Server Path to an absolute path or run VS Code DB: Download / Reinstall Server.');
    try { await access(binary,process.platform==='win32'?constants.R_OK:constants.X_OK); } catch {
      throw new Error('vscode-db-server is missing or not executable. Build/reinstall the server or set VS Code DB: Server Path.');
    }
    if (tnsAdmin) {
      if (!isAbsolute(tnsAdmin)) throw new Error('The Oracle TNS directory must be absolute.');
      await access(join(tnsAdmin,'tnsnames.ora'),constants.R_OK);
    }
    const storageDir=join(storage,'server-state');
    const workspaceDir=this.options.workspaceStorage?join(this.options.workspaceStorage,'server-workspace'):undefined;
    await mkdir(storageDir,{recursive:true,mode:0o700});
    if (workspaceDir) await mkdir(workspaceDir,{recursive:true,mode:0o700});
    const canonicalStorage=await realpath(storageDir);
    const canonicalWorkspace=workspaceDir?await realpath(workspaceDir):undefined;
    if (generation!==this.#generation) throw new Error('Database server startup was stopped.');

    const child=spawn(binary,['--stdio'],{
      windowsHide:true,
      stdio:['pipe','pipe','ignore'],
      cwd:canonicalStorage,
      env:{
        ...process.env,
        VSCODE_DB_STORAGE:canonicalStorage,
        ...(canonicalWorkspace?{VSCODE_DB_WORKSPACE_STORAGE:canonicalWorkspace}:{}),
        ...(tnsAdmin?{TNS_ADMIN:tnsAdmin}:{})
      }
    });
    this.#child=child;
    this.#transportError=undefined;
    const guarded=new RpcFrameGuard();
    child.stdout.pipe(guarded);
    guarded.on('error',error=>{if(this.#child===child){this.#transportError=error;this.close();}});
    const client=createMessageConnection(new StreamMessageReader(guarded),new StreamMessageWriter(child.stdin));
    this.#client=client;
    child.once('error',()=>{if(this.#child===child)this.close();});
    child.once('exit',()=>{if(this.#child===child)this.close();});
    client.onClose(()=>{if(this.#client===client)this.close();});
    client.listen();
    const info=await this.#send('initialize',{protocol:PROTOCOL},15_000,true);
    if (field(info,'protocol')!==PROTOCOL || field(info,'version')!==VERSION || field(info,'engine')!=='vscode-db-server')
      throw new Error(`Expected vscode-db-server ${VERSION}, protocol ${PROTOCOL}.`);
    this.#readDrivers=new Set(list(field(info,'agentRead'),str));
    this.#writeDrivers=new Set(list(field(info,'agentWrite'),str));
  }
  async #send(method:string,args:Args,ms:number,stopOnTimeout=false):Promise<unknown> {
    const client=this.#client;
    if (!client) throw new Error('VS Code DB server is not running.');
    // Bind cancellation to this client. A restarted server may reuse request numbers.
    const params=method==='invoke'&&args.cmd!=='cancel_request'&&record(args.args)?args.args:undefined;
    const request=params?(typeof params.request==='number'?params.request:this.nextRequestId()):undefined;
    if(params)args={...args,args:{...params,request}};
    let timer:NodeJS.Timeout|undefined;
    try {
      return await Promise.race([client.sendRequest<unknown>(method,args),new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>{
          reject(new Error(stopOnTimeout?'Database server startup timed out.':'Database request timed out. Check for changes before retrying a write.'));
          if(this.#client!==client)return;
          if(stopOnTimeout)this.close();
          else if(request!==undefined)void this.#send('invoke',{cmd:'cancel_request',args:{id:request}},2500).catch(()=>{});
        },ms);
      })]);
    } catch(error){throw this.#transportError??error;} finally {clearTimeout(timer);}
  }
  #invoke(cmd:Command,args:Args={},ms=30_000) {
    return this.#send('invoke',{cmd,args},ms);
  }
  async sources() {
    await this.start();
    return list(await this.#invoke('db_sources'),safeSource);
  }
  async saveSource(source:Source,expected?:Source|null) {
    return this.#queue(async()=>{
      const sources=await this.sources();
      const old=sources.find(x=>x.id===source.id);
      if(old)await this.#invoke('db_disconnect',{id:source.id,wholeSource:true});
      this.invalidateCatalog();
      await this.#invoke('db_change_source',{id:source.id,expected:expected===undefined?old??null:expected,source});
    });
  }
  async removeSource(id:string,expected?:Source) {
    return this.#queue(async()=>{
      const sources=await this.sources();
      await this.#invoke('db_disconnect',{id,wholeSource:true});
      this.invalidateCatalog();
      await this.#invoke('db_change_source',{id,expected:expected??sources.find(s=>s.id===id)??null,source:null});
    });
  }
  #queue<T>(fn:()=>Promise<T>):Promise<T> {
    const result=this.#mutation.then(fn);
    this.#mutation=result.catch(()=>{});
    return result;
  }
  async test(source:Source,password?:string,sshSecret?:string) {
    await this.start();
    return str(await this.#invoke('db_test',{source,password:password??null,sshSecret:sshSecret??null}));
  }
  /** Checks only the SSH tunnel of an (unsaved) source. */
  async testTunnel(source:Source,sshSecret?:string) {
    await this.start();
    return str(await this.#invoke('db_test_tunnel',{source,sshSecret:sshSecret??null}));
  }
  /** Records the SSH host key that made the last connection of `id` fail in ~/.ssh/known_hosts. */
  async trustSshHost(source:Source,fingerprint:string) {
    if(source.driver==='sqlite'||!source.ssh?.enabled)throw new Error('SSH is not configured.');
    await this.start();
    await this.#invoke('db_trust_ssh_host',{id:source.id,host:source.ssh.host.trim(),port:source.ssh.port??22,fingerprint});
  }
  async connect(source:Source,password?:string,sshSecret?:string) {
    await this.start();
    await this.#invoke('db_connect',{id:source.id,source,password:password??null,sshSecret:sshSecret??null});
  }
  /** Connects to another database of the same server (PostgreSQL): `<id>:<database>`. */
  async connectTarget(target:string) {
    await this.start();
    await this.#invoke('db_connect',{id:target});
  }
  async databases(id:string) {
    await this.start();
    const raw=await this.#invoke('db_databases',{id});
    return {current:str(field(raw,'current')),names:list(field(raw,'names'),str)};
  }
  async createDatabase(id:string,template:string,statement:string) {
    await this.start();
    await this.#invoke('db_create_database',{id,template,statement},120_000);
  }
  async dropDatabase(id:string,database:string,statement:string) {
    await this.start();
    await this.#invoke('db_drop_database',{id,database,statement},120_000);
  }
  async tableDetails(id:string,schema:string,table:string) {
    await this.start();
    return decodeTableDetails(await this.#invoke('db_table_details',{id,schema,table}));
  }
  async diagramDetails(id:string,schema:string,tables:string[]) {
    await this.start();
    let raw:unknown;
    try{raw=await this.#invoke('db_diagram',{id,schema,tables});}
    catch(error){
      // Older configured servers use the same protocol but lack the batch command.
      if(!record(error)||error.code!==-32601)throw error;
      const rows:TableDetails[]=[];
      for(const name of tables)rows.push(await this.tableDetails(id,schema,name));
      return rows;
    }
    const details=list(raw,decodeTableDetails);
    if(details.length!==tables.length)throw new Error('Incomplete diagram metadata.');
    return details;
  }
  async tableGrants(id:string,schema:string,table:string):Promise<Grant[]> {
    await this.start();
    return list(await this.#invoke('db_table_grants',{id,schema,table}),x=>({
      grantee:str(field(x,'grantee')),grantor:opt(field(x,'grantor')),privilege:str(field(x,'privilege')),grantable:flag(field(x,'grantable'))
    }));
  }
  /** The whole schema model (tables, columns, foreign keys) of a connected source. */
  async completion(id:string) {
    await this.start();
    return decodeCompletion(await this.#invoke('db_completion',{id},120_000));
  }
  async sourceFolders():Promise<SourceFolder[]> {
    await this.start();
    return list(await this.#invoke('db_source_folders'),x=>({id:str(field(x,'id')),name:str(field(x,'name')),order:num(field(x,'order')),sources:list(field(x,'sources'),str)}));
  }
  async saveSourceFolders(folders:SourceFolder[],expected:SourceFolder[]=[]) {
    await this.start();
    await this.#invoke('db_save_source_folders',{folders,expected});
  }
  async removeHistory(id:string,texts?:string[]) {
    await this.start();
    await this.#invoke('db_remove_history',{id,texts:texts??null});
  }
  /** Explain Plan: the plan of one statement without running it. */
  async explain(input:{id:string;statement:string;schema?:string;console?:string;manual?:boolean},signal?:AbortSignal):Promise<PlanNode[]> {
    await this.start();
    const request=this.nextRequestId();
    const cancel=()=>{void this.#invoke('cancel_request',{id:request}).catch(()=>{});};
    signal?.addEventListener('abort',cancel,{once:true});
    try{
      const {id,statement,schema,console,manual}=input;
      return list(await this.#invoke('db_explain',{request,id,statement,schema:schema??null,...(console?{console,consoleManual:manual??null}:{})},120_000),planNode);
    }finally{signal?.removeEventListener('abort',cancel);}
  }
  /** Statement ranges the server's dialect-aware splitter finds in `text` (selection when from<to, else the one at the caret). */
  async statements(id:string,text:string,from:number,to:number) {
    await this.start();
    return list(await this.#invoke('db_statements',{id,text,from,to}),statement);
  }
  /** CodeLens may inspect a saved profile, but never launches a server or connects to a database. */
  async previewStatements(id:string,text:string) {
    if(!this.#ready||!this.running)return [];
    await this.#ready;
    return list(await this.#send('invoke',{cmd:'db_statements',args:{id,text,from:0,to:text.length}},3_000,false),statement);
  }
  async schemas(id:string) {
    await this.start(); return list(await this.#invoke('db_schemas',{id}),str);
  }
  async tables(id:string,schema:string) {
    await this.start();
    return list(await this.#invoke('db_tables',{id,schema}),x=>({name:str(field(x,'name')),kind:str(field(x,'kind'))}));
  }
  async columns(id:string,schema:string,table:string) {
    await this.start();
    return list(field(await this.#invoke('db_table_details',{id,schema,table}),'columns'),x=>column(x,'dataType'));
  }
  async objectCommand(cmd:ObjectRpcCommand,args:Args):Promise<unknown> {
    await this.start();
    return this.#invoke(cmd,args);
  }
  async history(id:string) {
    await this.start();
    return list(await this.#invoke('db_history',{id}),x=>({text:str(field(x,'text')),time:num(field(x,'time'))}));
  }
  async tableCommand(cmd:TableRpcCommand,args:Args):Promise<unknown> {
    await this.start();
    return this.#invoke(cmd,args,cmd==='db_table_page'||cmd==='db_apply_edits'||cmd==='db_apply_result_edits'?120_000:30_000);
  }
  nextRequestId() {return ++this.#request;}
  async connected(id:string) {
    if(!this.running)return false;
    return list(await this.#invoke('db_connected'),str).includes(id);
  }
  async completionData(args:Args) {
    const id=str(args.id);
    if(!this.running)return null;
    return this.#invoke('db_completion',{id,onlyIfConnected:true});
  }
  async setManual(id:string,manual:boolean,console?:string) {
    await this.start();
    await (console?this.#invoke('db_set_console_manual_commit',{id,manual,console}):this.#invoke('db_set_manual_commit',{id,manual}));
  }
  async transaction(id:string,commit:boolean,console?:string) {
    if(!this.running)throw new Error('The database server stopped and the transaction session was lost.');
    await (console?this.#invoke('db_finish_console_transaction',{id,commit,console}):this.#invoke('db_finish_transaction',{id,commit}));
  }
  async releaseConsole(console:string,id:string) {
    if(this.running)await this.#invoke('db_release_console',{console,id});
  }
  async disconnect(id:string) {
    this.invalidateCatalog();
    if(this.running)await this.#invoke('db_disconnect',{id,wholeSource:true});
  }
  async query(input:{id:string;text:string;from:number;to:number;maxRows:number;maxStatements?:number;schema?:string;console?:string;manual?:boolean;capture?:{rows:number;cellUnits:number};statements?:Statement[]},signal?:AbortSignal) {
    await this.start();
    const {id,text,from,to,maxRows,maxStatements,console,schema,manual,capture,statements:preparsed}=input;
    if (text.length>2_000_000) throw new Error('This SQL editor is too large (maximum 2 million characters).');
    const limit=Math.min(5000,Math.max(1,Math.floor(maxStatements??500)));
    if (preparsed) {
      if (preparsed.length>limit) throw new Error(`Selected ${preparsed.length} statements (limit is ${limit}). Increase vscode-db.maxStatements or run in smaller batches.`);
      if (!preparsed.length || signal?.aborted) return [];
    } else if (signal?.aborted) {
      return [];
    }
    const request=this.nextRequestId();
    const cancel=()=>{void this.#invoke('cancel_request',{id:request}).catch(()=>{});};
    signal?.addEventListener('abort',cancel,{once:true});
    let outcomes:Outcome[]=[];
    try {
      const cellLimit=capture?Math.min(262144,Math.max(512,Math.floor(capture.cellUnits)||32768)):512;
      if (preparsed) {
        const rows=capture?Math.max(1,Math.min(5000,Math.max(1,Math.floor(capture.rows)||1000),Math.floor(5000/preparsed.length))):
          Math.max(1,Math.min(500,Math.max(1,Math.floor(maxRows)||200),Math.floor(1000/preparsed.length)));
        const timeout=Math.min(600_000,Math.max(120_000,preparsed.length*10_000));
        const data=await this.#invoke('db_execute',{
          request,id,statements:preparsed,maxRows:rows,schema:schema??null,cellLimit,
          ...(console?{console,consoleManual:manual??null}:{})
        },timeout);
        outcomes=list(data,outcome);
      } else {
        const captureRows=capture?Math.max(1,Math.min(5000,Math.floor(capture.rows)||1000)):undefined;
        const rows=captureRows??Math.max(1,Math.min(500,Math.floor(maxRows)||200));
        const timeout=Math.min(600_000,Math.max(120_000,limit*100));
        const data=await this.#invoke('db_execute',{
          request,id,text,from,to,maxStatements:limit,maxRows:rows,
          ...(captureRows!==undefined?{captureRows}:{}),perBatchBudget:true,
          schema:schema??null,cellLimit,
          ...(console?{console,consoleManual:manual??null}:{})
        },timeout);
        outcomes=list(data,outcome);
      }
      return outcomes;
    } finally {
      signal?.removeEventListener('abort',cancel);
      const checked=preparsed?preparsed.map(s=>s.text):outcomes.map(o=>o.sql);
      if(checked.some(sql=>/\b(create|alter|drop|rename|attach|detach)\b/i.test(sql)))this.invalidateCatalog();
    }
  }
  supportsAgentSql(source:Source,write:boolean) {return this.running&&(write?this.#writeDrivers:this.#readDrivers).has(source.driver)&&supportsAgentSql(source,write);}
  async executeAgentSql(source:Source,input:AgentSqlInput,credentials:AgentCredentials,signal:AbortSignal,authorize:()=>Promise<void>) {
    const unavailable=()=>new AgentError('SQL_UNAVAILABLE','This profile has no supported isolated SQL session.');
    if(!this.supportsAgentSql(source,input.write))throw unavailable();
    const generation=this.revision;
    const pinned=()=>this.running&&this.revision===generation;
    const check=async()=>{
      if(!pinned())throw unavailable();
      await authorize();
      if(!pinned())throw unavailable();
      const raw=await this.#send('invoke',{cmd:'db_sources',args:{}},10_000,false)
        .catch(()=>{throw unavailable();});
      const matches=Array.isArray(raw)?raw.filter(item=>record(item)&&item.id===source.id):[];
      if(!pinned()||matches.length!==1||!matchesSavedProfile(matches[0],source))throw unavailable();
    };
    await check();
    return executeInAgentSession((cmd,args,ms=10_000)=>{
      if(!pinned())return Promise.reject(unavailable());
      return this.#send('invoke',{cmd,args},ms,false);
    },this.nextRequestId(),source,input,credentials,signal,check,
    data=>list(data,statement),outcome);
  }
  get running(){return Boolean(this.#child);}
  get revision(){return this.#generation;}
  dispose(){this.#disposed=true;this.close();}
  async stop(){this.dispose();await this.#exiting;}
  close() {
    const client=this.#client,child=this.#child;
    this.#client=undefined;this.#child=undefined;this.#ready=undefined;
    this.invalidateCatalog();
    this.#generation++;
    client?.dispose();
    if (child && child.exitCode===null && child.signalCode===null) {
      child.stdin?.end();
      this.#exiting=new Promise(resolve=>{
        const timer=setTimeout(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');},2500);
        timer.unref();
        child.once('close',()=>{clearTimeout(timer);resolve();});
      });
    }
  }
}
