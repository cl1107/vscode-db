import {randomBytes, timingSafeEqual} from 'node:crypto';
import {chmodSync, unlinkSync, writeFileSync} from 'node:fs';
import {createServer, type Socket} from 'node:net';
import {join} from 'node:path';
import {AgentError, endpointPath, frame, isObject, provePipeIdentity, readFrame, requestLimit, responseLimit, runtimeDirectory, timeoutMs, queryTimeoutMs, outcomeUnknown, workspaceKey} from './protocol';

type Handler=(method:string,params:Record<string,unknown>,signal:AbortSignal,workspaceKey:string)=>Promise<unknown>;

function failure(error:unknown) {
  // Never forward raw database, filesystem or JSON parser errors.
  const safe=error instanceof AgentError?error:new AgentError('INTERNAL','Agent request failed.');
  return frame({ok:false,code:safe.code.slice(0,64),message:safe.message.slice(0,512)},responseLimit);
}

export async function startGateway(workspace:string,handle:Handler) {
  const dir=await runtimeDirectory(true);
  const key=await workspaceKey(workspace);
  const base=join(dir,key.slice(0,32)+'-'+randomBytes(12).toString('hex'));
  const path=endpointPath(base);
  const token=randomBytes(32);
  const clients=new Map<Socket,AbortController>();
  let active=0, disposed=false, published=false;

  async function serve(socket:Socket,signal:AbortSignal,setDeadline:(sql:boolean,write:boolean)=>void) {
    if(process.platform==='win32')await provePipeIdentity(socket,token);
    const request=await readFrame(socket,requestLimit);
    const {v,key:requestedKey,token:secret,method,params}=request;
    if(v!==1||requestedKey!==key||typeof secret!=='string'||!/^[a-f0-9]{64}$/.test(secret)||
       !timingSafeEqual(token,Buffer.from(secret,'hex'))||key!==await workspaceKey(workspace))
      throw new AgentError('AUTH','Invalid agent session.');
    if(typeof method!=='string'||!/^[a-zA-Z][\w.-]{0,63}$/.test(method)||!isObject(params))
      throw new AgentError('PROTOCOL','Invalid agent request.');
    if(signal.aborted||disposed)return;
    if(active>=4)throw new AgentError('BUSY','Too many active agent requests.');
    setDeadline(method==='query',method==='query'&&params.mode==='write');
    active++;
    try {
      const result=await handle(method,params,signal,key);
      if(!signal.aborted)socket.end(frame({ok:true,result:result??null},responseLimit));
    } finally { active--; }
  }

  const server=createServer(socket=>{
    if(!published||disposed)return socket.destroy();
    const controller=new AbortController();
    clients.set(socket,controller);
    let timer:NodeJS.Timeout|undefined;
    const setDeadline=(sql:boolean,write:boolean)=>{
      clearTimeout(timer);
      timer=setTimeout(()=>{
        controller.abort();
        if(socket.writableEnded)return socket.destroy();
        socket.end(failure(write?outcomeUnknown():new AgentError('TIMEOUT','Agent request timed out.')));
        socket.destroySoon();
      },sql?queryTimeoutMs:timeoutMs);
    };
    setDeadline(false,false);
    socket.on('error',()=>socket.destroy());
    socket.once('end',()=>controller.abort());
    socket.once('close',()=>{
      clearTimeout(timer);
      controller.abort();
      clients.delete(socket);
    });
    void serve(socket,controller.signal,setDeadline).catch(error=>{
      if(!controller.signal.aborted)socket.end(failure(error));
    });
  });
  server.maxConnections=16;

  function dispose() {
    if(disposed)return;
    disposed=true;
    if(published) {
      try { unlinkSync(base+'.token'); } catch {}
    }
    server.close(); // Node unlinks the Unix socket.
    for(const [socket,controller] of clients) {
      controller.abort();
      socket.destroy();
    }
  }

  try {
    await new Promise<void>((resolve,reject)=>{
      server.once('error',reject);
      server.listen(path,()=>{
        server.off('error',reject);
        server.on('error',dispose);
        resolve();
      });
    });
    // Last step publishes discovery; the parent directory is private from creation.
    if(process.platform!=='win32')chmodSync(path,0o600);
    writeFileSync(base+'.token',token,{mode:0o600,flag:'wx'});
    published=true;
    return {dispose};
  } catch {
    dispose();
    throw new AgentError('UNAVAILABLE','Could not start the local VS Code DB agent gateway.');
  }
}
