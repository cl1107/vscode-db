const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs/promises');
const {PassThrough}=require('node:stream');
const {canListen}=require('./agent-socket.cjs');
const {createConnection}=require('node:net');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {buildSync}=require('esbuild');

const code=buildSync({
  stdin:{contents:"export * from './src/agent/protocol'; export * from './src/agent/gateway';",resolveDir:process.cwd()},
  bundle:true,platform:'node',write:false
}).outputFiles[0].text;
const mod={exports:{}};
new Function('module','exports','require',code)(mod,mod.exports,require);
const {startGateway,callGateway,endpointPath,runtimeDirectory,workspaceKey,readFrame,frame,AgentError}=mod.exports;
const windows=process.platform==='win32';
const options={skip:!['darwin','linux','win32'].includes(process.platform),timeout:5000};

test('agent frames retain split UTF-8 and reject malformed or oversized payloads',async()=>{
  const bytes=Buffer.from(frame({table:'表🚲'},64));
  const stream=new PassThrough();
  const value=readFrame(stream,64);
  for(const byte of bytes)stream.write(Buffer.from([byte]));
  assert.deepEqual(await value,{table:'表🚲'});
  stream.destroy();
  for(const invalid of [Buffer.from([123,34,255,34,58,49,125,10]),'{}\n{}\n','[1]\n','x'.repeat(65)]){
    const input=new PassThrough();
    const parsed=readFrame(input,64);
    input.write(invalid);
    await assert.rejects(parsed,{code:'PROTOCOL'});
    input.destroy();
  }
  assert.throws(()=>frame({value:'🚲'.repeat(18)},64),{code:'TOO_LARGE'});
});

test('agent discovery ignores stale tokens and rejects non-socket paths',options,async t=>{
  const workspace=await fs.mkdtemp(join(tmpdir(),'vscode-db-discovery-'));
  t.after(()=>fs.rm(workspace,{recursive:true,force:true}));
  const runtime=await runtimeDirectory(true);
  const key=await workspaceKey(workspace);
  const base=join(runtime,key.slice(0,32)+'-'+'0'.repeat(24));
  await fs.writeFile(base+'.token',Buffer.alloc(32),{mode:0o600,flag:'wx'});
  t.after(()=>fs.unlink(base+'.token'));
  await assert.rejects(callGateway(workspace,'status'),{code:'UNAVAILABLE'});
  if(!windows){
    await fs.symlink(base+'.token',base+'.sock');
    t.after(()=>fs.unlink(base+'.sock'));
    await assert.rejects(callGateway(workspace,'status'),{code:'UNSAFE_ENDPOINT'});
  }
  await fs.rename(workspace,workspace+'-old');
  t.after(()=>fs.rm(workspace+'-old',{recursive:true,force:true}));
  await fs.mkdir(workspace);
  assert.notEqual(await workspaceKey(workspace),key);
});

async function fixture(t,handle) {
  const dir=await fs.mkdtemp(join(tmpdir(),'vscode-db-gateway-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const workspace=join(dir,'workspace');
  await fs.mkdir(workspace);
  const gateway=await startGateway(workspace,handle);
  t.after(()=>gateway.dispose());
  const runtime=await runtimeDirectory();
  const key=await workspaceKey(workspace);
  const name=(await fs.readdir(runtime)).find(n=>n.startsWith(key.slice(0,32)+'-')&&n.endsWith('.token'));
  const descriptor=join(runtime,name);
  return {workspace,gateway,key,runtime,descriptor,path:endpointPath(descriptor.slice(0,-6))};
}

test('agent IPC requires the exact canonical root and refuses ambiguous hosts',options,async t=>{
  if(!await canListen(t))return;
  let calls=0;
  const handle=async(method,params,signal,key)=>{calls++;return {method,params,key};};
  const {workspace,gateway,key,path,descriptor}=await fixture(t,handle);
  const alias=workspace+'-alias';
  await fs.symlink(workspace,alias,windows?'junction':'dir');
  assert.deepEqual(await callGateway(alias,'example',{q:'中文🚲'}),{method:'example',params:{q:'中文🚲'},key});
  await fs.mkdir(join(workspace,'nested'));
  await assert.rejects(callGateway(join(workspace,'nested'),'example'),{code:'UNAVAILABLE'});
  const duplicate=await startGateway(workspace,handle);
  try { await assert.rejects(callGateway(workspace,'example'),{code:'AMBIGUOUS'}); }
  finally { duplicate.dispose(); }
  assert.equal(calls,1);
  gateway.dispose();
  await assert.rejects(fs.lstat(descriptor),{code:'ENOENT'});
  if(!windows)await assert.rejects(fs.lstat(path),{code:'ENOENT'});
  await assert.rejects(callGateway(workspace,'example'),{code:'UNAVAILABLE'});
});

test('agent IPC rejects unsafe discovery entries, changed tokens and replaced workspaces',options,async t=>{
  if(!await canListen(t))return;
  let calls=0;
  const {runtime,workspace,key,descriptor,path}=await fixture(t,async()=>{calls++;});
  const token=(await fs.readFile(descriptor)).toString('hex');
  if(windows){
    const alias=join(workspace,'link');
    await fs.link(descriptor,alias);
    await assert.rejects(callGateway(workspace,'example'),{code:'UNSAFE_ENDPOINT'});
    await fs.unlink(alias);
  }else{
    assert.equal((await fs.lstat(runtime)).mode&0o777,0o700);
    for(const name of [descriptor,path])assert.equal((await fs.lstat(name)).mode&0o777,0o600);
    await fs.chmod(descriptor,0o644);
    await assert.rejects(callGateway(workspace,'example'),{code:'UNSAFE_ENDPOINT'});
    await fs.chmod(descriptor,0o600);
  }
  await fs.writeFile(descriptor,Buffer.alloc(32));
  await assert.rejects(callGateway(workspace,'example'),{code:windows?'UNSAFE_ENDPOINT':'AUTH'});
  if(!windows){
    await fs.unlink(descriptor);
    await fs.symlink(path,descriptor);
    await assert.rejects(callGateway(workspace,'example'),{code:'UNSAFE_ENDPOINT'});
  }
  const raw=async message=>{
    const socket=createConnection(path);
    try {
      if(windows){
        socket.write(frame({nonce:'a'.repeat(64)},128));
        assert.match((await readFrame(socket,128)).proof,/^[a-f0-9]{64}$/);
      }
      socket.write(message+'\n');
      return await readFrame(socket,1024);
    } finally {socket.destroy();}
  };
  const request={v:1,key,token,method:'example',params:{}};
  assert.equal((await raw('{invalid')).code,'PROTOCOL');
  assert.equal((await raw('a'.repeat(65537))).code,'PROTOCOL');
  assert.equal((await raw(JSON.stringify({...request,key:'wrong'}))).code,'AUTH');
  await fs.rename(workspace,workspace+'.old');
  await fs.mkdir(workspace);
  assert.equal((await raw(JSON.stringify(request))).code,'AUTH');
  assert.equal(calls,0);
});

test('agent IPC bounds both directions, preserves only public errors',options,async t=>{
  if(!await canListen(t))return;
  const {workspace}=await fixture(t,async method=>{
    if(method==='big')return '热'.repeat(400000);
    if(method==='public')throw new AgentError('INVALID_PARAMS','Expected a table.');
    throw new Error('secret database details');
  });
  await assert.rejects(callGateway(workspace,'sample',{q:'a'.repeat(65536)}),{code:'TOO_LARGE'});
  await assert.rejects(callGateway(workspace,'big'),{code:'TOO_LARGE'});
  await assert.rejects(callGateway(workspace,'public'),{code:'INVALID_PARAMS',message:'Expected a table.'});
  await assert.rejects(callGateway(workspace,'internal'),{code:'INTERNAL',message:'Agent request failed.'});
});

for(const cancel of ['client','gateway'])test('agent IPC aborts active handlers on '+cancel+' disposal',options,async t=>{
  if(!await canListen(t))return;
  let started,aborted;
  const ready=new Promise(resolve=>{started=resolve;});
  const done=new Promise(resolve=>{aborted=resolve;});
  const {workspace,gateway}=await fixture(t,async(method,params,signal)=>{
    signal.addEventListener('abort',aborted,{once:true});
    started();
    await done;
  });
  const controller=new AbortController();
  const pending=assert.rejects(callGateway(workspace,'slow',{},controller.signal),{code:cancel==='client'?'CANCELLED':'UNAVAILABLE'});
  await ready;
  if(cancel==='client')controller.abort();
  else gateway.dispose();
  await Promise.all([pending,done]);
});

test('disconnecting after a write was dispatched never invites a retry',options,async t=>{
  if(!await canListen(t))return;
  let ready;
  const started=new Promise(resolve=>{ready=resolve;});
  const {workspace,gateway}=await fixture(t,async(method,params,signal)=>{
    assert.equal(method,'query');
    assert.equal(params.mode,'write');
    ready();
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  });
  const result=assert.rejects(callGateway(workspace,'query',{mode:'write',sql:'UPDATE fixture SET amount=130'}),
    {code:'OUTCOME_UNKNOWN'});
  await started;
  gateway.dispose();
  await result;
});
