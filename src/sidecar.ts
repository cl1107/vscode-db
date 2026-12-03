import {spawn} from 'node:child_process';
import {access, mkdir, realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {Transform, type TransformCallback} from 'node:stream';
import {createMessageConnection, StreamMessageReader, StreamMessageWriter} from 'vscode-jsonrpc/node';

export const VERSION = '0.1.57';
export const PROTOCOL = 4;
export const drivers = ['oracle', 'sqlite', 'postgres', 'mysql'] as const;
export type Driver = typeof drivers[number];
type Base = {id: string; name: string; readOnly: boolean};
export type Source = Base & (
  {driver:'sqlite'; file:string} |
  {driver:'oracle'|'postgres'|'mysql'; host:string; port:number; database:string; user:string; ssl:'prefer'|'verifyFull'}
);
export function oracleEndpoint(value:string,mode:'service'|'alias',host='localhost',port=1521) {
  const database=value.trim();
  if(database.startsWith('(')) return {host:'',port:1521,database};
  if(database.includes('/')){
    // The pinned Rust driver constructs EZConnect from separate fields.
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
export type ObjectRpcCommand = 'db_table_details'|'db_schema_objects'|'db_object_ddl';
export type TableRpcCommand = 'db_table_page'|'db_apply_edits'|'db_ddl'|'db_table_details'|'cancel_request';
type Statement = {text:string; from:number; to:number};

export function record(x:unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
function list<T>(x:unknown, decode:(value:unknown)=>T):T[] {
  if (!Array.isArray(x)) throw new Error('Unexpected OpenIDEA response: expected a list.');
  return x.map(value=>decode(value));
}
function str(x:unknown):string {
  if (typeof x !== 'string') throw new Error('Unexpected OpenIDEA response: expected text.');
  return x;
}
function field(x:unknown,k:string):unknown {
  if (!record(x)) throw new Error('Unexpected OpenIDEA response: expected an object.');
  return x[k];
}
function num(x:unknown):number {
  if (typeof x !== 'number' || !Number.isFinite(x)) throw new Error('Unexpected OpenIDEA response: expected a number.');
  return x;
}
function flag(x:unknown):boolean {
  if (typeof x !== 'boolean') throw new Error('Unexpected OpenIDEA response: expected a flag.');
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
  const columns=list(field(raw,'columns'),column);
  const rows=list(field(raw,'rows'), row => list(row, cell => cell === null ? null : str(cell)));
  if (rows.some(row=>row.length!==columns.length)) throw new Error('Unexpected OpenIDEA response: row width mismatch.');
  const cuts=field(raw,'truncated');
  const cutCells=Array.isArray(cuts)?list(cuts,x=>({row:num(field(x,'row')),column:num(field(x,'column')),length:num(field(x,'length'))})):[];
  return {kind:'rows',sql,grid:{columns,rows,hasMore:flag(field(raw,'hasMore')),elapsedMs:num(field(raw,'elapsedMs')),truncated:cutCells.length,cutCells}};
}
function safeSource(raw:unknown):Source {
  const id=str(field(raw,'id')), name=str(field(raw,'name')), driver=field(raw,'driver');
  const readOnly=flag(field(raw,'readOnly'));
  if (driver === 'sqlite') return {id,name,driver,file:str(field(raw,'file')),readOnly};
  if (driver !== 'oracle' && driver !== 'postgres' && driver !== 'mysql') throw new Error('Unsupported sidecar driver.');
  const ssl=field(raw,'ssl');
  if (ssl !== 'prefer' && ssl !== 'verifyFull') throw new Error('Unsupported TLS setting.');
  return {id,name,driver,host:str(field(raw,'host')),port:num(field(raw,'port')),database:str(field(raw,'database')),user:str(field(raw,'user')),ssl,readOnly};
}
export type SidecarOptions = {binary:string; storage:string; tnsAdmin?:string};
type Args = Record<string,unknown>;
type Command = 'open_project'|'project_trust_set'|'db_sources'|'db_save_sources'|'db_set_password'|'db_connect'|'db_disconnect'|'db_test'|
  'db_schemas'|'db_tables'|'db_statements'|'db_execute'|'db_release_result'|'db_release_console'|'db_connected'|'db_completion'|
  'db_set_manual_commit'|'db_finish_transaction'|'db_set_console_manual_commit'|'db_finish_console_transaction'|'db_history'|TableRpcCommand|ObjectRpcCommand;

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
          if(head.length>=8192)throw new Error('Invalid OpenIDEA frame header.');
          this.#header=head;break;
        }
        const end=boundary+4;
        const sizes=[...head.subarray(0,boundary).toString('ascii').matchAll(/^Content-Length: *([0-9]+) *$/gim)];
        if(sizes.length!==1)throw new Error('Invalid OpenIDEA frame length.');
        const size=Number(sizes[0][1]);
        if(!Number.isSafeInteger(size)||size<1||size>this.limit)
          throw new Error('OpenIDEA returned a result above the safe size limit. Use fewer rows or select fewer columns.');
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
  #disposed=false;
  #exiting?:Promise<void>;
  #transportError?:Error;
  #mutation:Promise<unknown>=Promise.resolve();
  constructor(private readonly options:SidecarOptions) {}

  start():Promise<void> {
    if (this.#disposed) return Promise.reject(new Error('Sidecar was stopped. Retry the command.'));
    return this.#ready ??= this.#start().catch(e=>{this.close();throw e;});
  }
  async #start() {
    const {binary,storage,tnsAdmin}=this.options;
    const generation=this.#generation;
    if (!isAbsolute(binary)) throw new Error('Set VS Code DB: Server Path to an absolute path or run npm run sidecar:install.');
    try { await access(binary,constants.X_OK); } catch {
      throw new Error('openidea-server is missing or not executable. Run npm run sidecar:install or set VS Code DB: Server Path.');
    }
    if (tnsAdmin) {
      if (!isAbsolute(tnsAdmin)) throw new Error('The Oracle TNS directory must be absolute.');
      await access(join(tnsAdmin,'tnsnames.ora'),constants.R_OK);
    }
    const projectDir=join(storage,'project');
    const serverHome=join(storage,'openidea-home');
    await Promise.all([mkdir(projectDir,{recursive:true,mode:0o700}),mkdir(serverHome,{recursive:true,mode:0o700})]);
    const project=await realpath(projectDir);
    if (generation!==this.#generation) throw new Error('Sidecar startup was stopped.');
    // Never open or grant OpenIDEA trust to the user's real VS Code workspace.
    const child=spawn(binary,['--stdio'],{
      stdio:['pipe','pipe','ignore'],cwd:project,
      env:{...process.env,OPENIDEA_SERVER_HOME:serverHome,OPENIDEA_LOG:'error',...(tnsAdmin?{TNS_ADMIN:tnsAdmin}:{})}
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
    const info=await this.#send('initialize',{version:PROTOCOL},10_000);
    if (field(info,'protocol')!==PROTOCOL || field(info,'version')!==VERSION)
      throw new Error(`Expected openidea-server ${VERSION}, protocol ${PROTOCOL}.`);
    await this.#invoke('open_project',{path:project});
    await this.#invoke('project_trust_set',{path:project,trusted:true,folder:false});
  }
  async #send(method:string,args:Args,ms:number):Promise<unknown> {
    const client=this.#client;
    if (!client) throw new Error('OpenIDEA sidecar is not running.');
    let timer:NodeJS.Timeout|undefined;
    try {
      return await Promise.race([client.sendRequest<unknown>(method,args),new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>{reject(new Error('OpenIDEA sidecar timed out and was stopped. Retry the command.'));this.close();},ms);
      })]);
    } catch(error){throw this.#transportError??error;} finally {clearTimeout(timer);}
  }
  #invoke(cmd:Command,args:Args={},ms=30_000) {
    return this.#send('invoke',{window:'main',cmd,args},ms);
  }
  async sources() {
    await this.start();
    return list(await this.#invoke('db_sources'),safeSource);
  }
  async saveSource(source:Source) {
    return this.#queue(async()=>{
      const sources=await this.sources();
      const old=sources.find(x=>x.id===source.id);
      if(old)await this.#invoke('db_disconnect',{id:source.id,wholeSource:true});
      const next=old?sources.map(x=>x.id===source.id?source:x):[...sources,source];
      await this.#invoke('db_save_sources',{sources:next});
    });
  }
  async removeSource(id:string) {
    return this.#queue(async()=>{
      const sources=await this.sources();
      await this.#invoke('db_disconnect',{id,wholeSource:true});
      await this.#invoke('db_set_password',{id,password:null,save:false});
      await this.#invoke('db_save_sources',{sources:sources.filter(x=>x.id!==id)});
    });
  }
  #queue<T>(fn:()=>Promise<T>):Promise<T> {
    const result=this.#mutation.then(fn);
    this.#mutation=result.catch(()=>{});
    return result;
  }
  async test(source:Source,password?:string) {
    await this.start();
    return str(await this.#invoke('db_test',{source,password:password??null,sshSecret:null}));
  }
  async connect(source:Source,password?:string) {
    await this.start();
    if (source.driver!=='sqlite') await this.#invoke('db_set_password',{id:source.id,password:password??null,save:false});
    await this.#invoke('db_connect',{id:source.id});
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
    return this.#invoke(cmd,args,cmd==='db_table_page'||cmd==='db_apply_edits'?120_000:30_000);
  }
  nextRequestId() {return ++this.#request;}
  async connected(id:string) {
    if(!this.running)return false;
    return list(await this.#invoke('db_connected'),str).includes(id);
  }
  async completionData(args:Args) {
    const id=str(args.id);
    if(!await this.connected(id))return null;
    return this.#invoke('db_completion',{id});
  }
  async setManual(id:string,manual:boolean,console?:string) {
    await this.start();
    await (console?this.#invoke('db_set_console_manual_commit',{id,manual,console}):this.#invoke('db_set_manual_commit',{id,manual}));
  }
  async transaction(id:string,commit:boolean,console?:string) {
    if(!this.running)throw new Error('The sidecar stopped and the transaction session was lost.');
    await (console?this.#invoke('db_finish_console_transaction',{id,commit,console}):this.#invoke('db_finish_transaction',{id,commit}));
  }
  async releaseConsole(console:string,id:string) {
    if(this.running)await this.#invoke('db_release_console',{console,id});
  }
  async disconnect(id:string) {
    if(this.running)await this.#invoke('db_disconnect',{id,wholeSource:true});
  }
  async query(input:{id:string;text:string;from:number;to:number;maxRows:number;schema?:string;console?:string;manual?:boolean;capture?:{rows:number;cellUnits:number}},signal?:AbortSignal) {
    await this.start();
    const {id,text,from,to,maxRows,console,schema,manual,capture}=input;
    if (text.length>2_000_000) throw new Error('This SQL editor is too large (maximum 2 million characters).');
    const statements=list(await this.#invoke('db_statements',{id,text,from,to}),statement);
    if (statements.length>10) throw new Error('Select at most ten statements for a preview.');
    if (!statements.length || signal?.aborted) return [];
    const request=this.nextRequestId();
    const cancel=()=>{void this.#invoke('cancel_request',{id:request}).catch(()=>{});};
    signal?.addEventListener('abort',cancel,{once:true});
    try {
      // The 0.1.57 page RPC may execute the SQL again after a cursor miss,
      // even on a SELECT. For result tabs make exactly one request; page the captured snapshot.
      const rows=capture?Math.min(5000,Math.max(1,Math.floor(capture.rows)||1000),Math.floor(5000/statements.length)):
        Math.min(500,Math.max(1,Math.floor(maxRows)||200),Math.floor(1000/statements.length));
      const cellLimit=capture?Math.min(262144,Math.max(512,Math.floor(capture.cellUnits)||32768)):512;
      const data=await this.#invoke('db_execute',{
        request,id,statements,maxRows:rows,schema:schema??null,cellLimit,
        ...(console?{console,consoleManual:manual??null}:{})
      },120_000);
      return list(data,outcome);
    } finally {
      signal?.removeEventListener('abort',cancel);
      if(this.running)for(const sql of statements) {
        await this.#invoke('db_release_result',{id,statement:sql.text,schema:schema??null,...(console?{console}:{})}).catch(()=>{});
      }
    }
  }
  get running(){return Boolean(this.#child);}
  get revision(){return this.#generation;}
  dispose(){this.#disposed=true;this.close();}
  async stop(){this.dispose();await this.#exiting;}
  close() {
    const client=this.#client,child=this.#child;
    this.#client=undefined;this.#child=undefined;this.#ready=undefined;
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
