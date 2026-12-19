import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {constants, type Stats} from 'node:fs';
import {lstat, mkdir, open, readdir, realpath, stat} from 'node:fs/promises';
import {createConnection, type Socket} from 'node:net';
import {userInfo} from 'node:os';
import {basename, join} from 'node:path';

const windows=process.platform==='win32';
export const agentSupported=['darwin','linux','win32'].includes(process.platform);

export class AgentError extends Error {
  constructor(readonly code:string, message:string) { super(message); }
}

export const requestLimit=64*1024;
export const responseLimit=1024*1024;
export const timeoutMs=30_000;
export const queryTimeoutMs=120_000;
export const outcomeUnknown=()=>new AgentError('OUTCOME_UNKNOWN',
  'The write may have already executed. Verify the database state before doing anything else; do not retry automatically.');

const unavailable=()=>new AgentError('UNAVAILABLE','Open this workspace in VS Code and enable agent access on the same host.');
const unsafe=()=>new AgentError('UNSAFE_ENDPOINT','Refusing an unsafe VS Code DB agent endpoint.');
const invalid=()=>new AgentError('PROTOCOL','Invalid agent message.');

export async function workspaceKey(workspace:string) {
  try {
    const path=await realpath(workspace);
    const info=await stat(path,{bigint:true});
    if(info.isDirectory())return createHash('sha256').update(JSON.stringify([path,String(info.dev),String(info.ino)])).digest('hex');
  } catch {}
  throw new AgentError('WORKSPACE','Specify an existing workspace directory.');
}

// Never discover endpoints from a checkout, environment variable or network address.
// The trust boundary is the OS user: other processes running as this user can read the token.
export async function runtimeDirectory(create=false) {
  if(windows) {
    // Use the OS profile and its inherited user ACL, never a checkout or a shared TEMP.
    const dir=join(userInfo().homedir,'AppData','Local','vscode-db-agent');
    if(create)await mkdir(dir,{recursive:true});
    if(!(await lstat(dir)).isDirectory()||(await realpath(dir)).toLowerCase()!==dir.toLowerCase())throw unsafe();
    return dir;
  }
  if(!agentSupported||!process.getuid)
    throw new AgentError('UNSUPPORTED','Agent access requires Windows, macOS or Linux.');
  const uid=process.getuid();
  const tmp=await stat('/tmp');
  if((tmp.uid!==0&&tmp.uid!==uid)||((tmp.mode&0o022)&&!(tmp.mode&0o1000)))throw unsafe();
  const dir='/tmp/vscode-db-'+uid;
  if(create) {
    try { await mkdir(dir,{mode:0o700}); }
    catch(error) { if((error as NodeJS.ErrnoException).code!=='EEXIST')throw unsafe(); }
  }
  const info=await lstat(dir);
  if(!info.isDirectory()||info.uid!==uid||(info.mode&0o777)!==0o700)throw unsafe();
  return dir;
}

function privateEntry(info:Stats) {
  return info.nlink===1&&(windows||(info.uid===process.getuid!()&&(info.mode&0o777)===0o600));
}

export function endpointPath(base:string) {
  return windows ? `\\\\.\\pipe\\vscode-db-${basename(base)}` : base+'.sock';
}

// Windows pipe names are visible system-wide and can be reused after a crash.
// Authenticate the listener before disclosing the token or any SQL to it.
export async function provePipeIdentity(socket:Socket,token:Buffer) {
  const {nonce}=await readFrame(socket,128);
  if(typeof nonce!=='string'||!/^[a-f0-9]{64}$/.test(nonce))throw invalid();
  socket.write(frame({proof:createHmac('sha256',token).update(nonce).digest('hex')},128));
}

async function verifyPipeIdentity(socket:Socket,token:string) {
  const nonce=randomBytes(32).toString('hex');
  socket.write(frame({nonce},128));
  const {proof}=await readFrame(socket,128);
  const expected=createHmac('sha256',Buffer.from(token,'hex')).update(nonce).digest();
  if(typeof proof!=='string'||!/^[a-f0-9]{64}$/.test(proof)||!timingSafeEqual(Buffer.from(proof,'hex'),expected))
    throw unsafe();
}

// Only probe if a crash may have left a second endpoint. Never send a request
// (including SQL) until exactly one live extension host has been identified.
function listening(path:string) {
  return new Promise<boolean>((resolve,reject)=>{
    const socket=createConnection(path);
    socket.setTimeout(1000,()=>{socket.destroy();reject(unavailable());});
    socket.once('connect',()=>{socket.destroy();resolve(true);});
    socket.once('error',(error:NodeJS.ErrnoException)=>{
      if(error.code==='ECONNREFUSED'||error.code==='ENOENT')resolve(false);
      else reject(unavailable());
    });
  });
}

async function discover(key:string) {
  const dir=await runtimeDirectory();
  const pattern=new RegExp('^'+key.slice(0,32)+'-[a-f0-9]{24}\\.token$');
  const names=(await readdir(dir)).filter(name=>pattern.test(name));
  const deadline=Date.now()+2000;
  let found:string|undefined;
  for(const name of names) {
    if(Date.now()>deadline)throw unavailable();
    const base=join(dir,name.slice(0,-6));
    const path=endpointPath(base);
    if(!windows) {
      const info=await lstat(path).catch((error:NodeJS.ErrnoException)=>{
        if(error.code!=='ENOENT')throw unsafe();
      });
      if(!info)continue;
      if(!info.isSocket()||!privateEntry(info))throw unsafe();
    }
    if(names.length>1&&!await listening(path))continue;
    if(found)throw new AgentError('AMBIGUOUS','Multiple VS Code windows serve this workspace. Enable only one.');
    found=base;
  }
  if(!found)throw unavailable();
  const entry=await lstat(found+'.token');
  if(!entry.isFile()||!privateEntry(entry))throw unsafe();
  const file=await open(found+'.token',constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(()=>{throw unsafe();});
  try {
    const info=await file.stat();
    if(!info.isFile()||!privateEntry(info)||info.size!==32)throw unsafe();
    const bytes=Buffer.alloc(32);
    if((await file.read(bytes)).bytesRead!==bytes.length)throw unsafe();
    return {path:endpointPath(found),token:bytes.toString('hex')};
  } finally { await file.close(); }
}

export function isObject(value:unknown):value is Record<string,unknown> {
  return typeof value==='object'&&value!==null&&!Array.isArray(value);
}

export function frame(value:object,limit:number) {
  const data=JSON.stringify(value)+'\n';
  if(Buffer.byteLength(data)>limit)throw new AgentError('TOO_LARGE','Agent message exceeds the size limit.');
  return data;
}

// One bounded JSON line per connection. Decode after assembly: UTF-8 code
// points may be split across packets. No parser errors echo the input.
export function readFrame(socket:Socket,limit:number) {
  return new Promise<Record<string,unknown>>((resolve,reject)=>{
    const chunks:Buffer[]=[];
    let size=0;
    socket.once('close',()=>reject(unavailable()));
    socket.on('data',function read(chunk:Buffer) {
      size+=chunk.length;
      const newline=chunk.indexOf(10);
      if(size<=limit) {
        chunks.push(chunk);
        if(newline<0)return;
      }
      socket.off('data',read);
      if(size>limit||newline!==chunk.length-1)return reject(invalid());
      try {
        const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
        if(isObject(data))return resolve(data);
      } catch {}
      reject(invalid());
    });
  });
}

export async function callGateway(workspace:string,method:string,params:Record<string,unknown>={},signal?:AbortSignal):Promise<unknown> {
  const cancelled=()=>new AgentError('CANCELLED','Agent request cancelled.');
  if(signal?.aborted)throw cancelled();
  const key=await workspaceKey(workspace);
  const {path,token}=await discover(key).catch(error=>{throw error instanceof AgentError?error:unavailable();});
  const message=frame({v:1,key,token,method,params},requestLimit);
  if(signal?.aborted)throw cancelled();
  const socket=createConnection(path);
  socket.on('error',()=>socket.destroy());
  const potentialWrite=method==='query'&&params.mode==='write';
  let timedOut=false, dispatched=false, validResponse=false;
  if(!windows)socket.once('connect',()=>{dispatched=true;});
  const timer=setTimeout(()=>{timedOut=true;socket.destroy();},
    (method==='query'?queryTimeoutMs:timeoutMs)+1000);
  const abort=()=>{socket.destroy();};
  signal?.addEventListener('abort',abort,{once:true});
  try {
    if(windows) {
      await verifyPipeIdentity(socket,token);
      if(signal?.aborted)throw cancelled();
      dispatched=true;
    }
    socket.write(message);
    const response=await readFrame(socket,responseLimit);
    if(response.ok===true&&Object.hasOwn(response,'result')){validResponse=true;return response.result;}
    if(response.ok===false&&typeof response.code==='string'&&typeof response.message==='string'){
      validResponse=true;
      throw new AgentError(response.code,response.message);
    }
    throw invalid();
  } catch(error) {
    if(potentialWrite&&dispatched&&!validResponse)throw outcomeUnknown();
    if(signal?.aborted&&!validResponse)throw cancelled();
    if(timedOut)throw new AgentError('TIMEOUT','Agent request timed out.');
    if(error instanceof AgentError)throw error;
    throw unavailable();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',abort);
    socket.destroy();
  }
}
