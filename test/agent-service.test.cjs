const {test}=require('node:test');
const assert=require('node:assert/strict');
const {buildSync}=require('esbuild');

const script=buildSync({
  stdin:{contents:"export * from './src/agent/host'; export {workspaceKey} from './src/agent/protocol';",resolveDir:process.cwd()},
  // Simulate a supported extension host on all unit-test platforms.
  platform:'node',define:{'process.platform':'"linux"'},bundle:true,write:false,external:['vscode','./gateway']
}).outputFiles[0].text;

async function fixture(approve=true){
  const events={},saved=new Map(),calls=[];
  const env={};
  let handler,key,disposed=0;
  const folder={uri:{scheme:'file',fsPath:process.cwd()}};
  const settings={globalValue:undefined,workspaceValue:true};
  const on=event=>fn=>{events[event]=fn;return {dispose(){}};};
  const workspace={
    workspaceFolders:[folder],isTrusted:true,getConfiguration:()=>({inspect:()=>settings}),
    onDidChangeWorkspaceFolders:on('folders'),onDidChangeConfiguration:on('config'),onDidGrantWorkspaceTrust:on('trust')
  };
  const window={showQuickPick:async items=>items,showInformationMessage(){}};
  const context={storageUri:{},subscriptions:[],workspaceState:{
    get:(k,fallback)=>saved.get(k)??fallback,update:async(k,v)=>{saved.set(k,v);}
  }};
  const gateway={async startGateway(root,handle){
    assert.equal(root,process.cwd());
    handler=handle;
    return {dispose(){disposed++;}};
  }};
  const mod={exports:{}};
  new Function('module','exports','require',script)(mod,mod.exports,
    name=>name==='vscode'?{env,workspace,window}:name==='./gateway'?gateway:require(name));
  key=await mod.exports.workspaceKey(process.cwd());
  const source={id:'db',driver:'postgres',name:'Reports',readOnly:true,
    host:'private.example',port:5432,user:'private-user',database:'private-db',comment:'private-comment',ssh:{keyFile:'private-key'}};
  const linked=new Set(['db','write']);
  const sources=[source,{...source,id:'write',readOnly:false},{...source,id:'global'}];
  const db={
    running:true,revision:1,
    async sources(){calls.push('sources');return sources;},
    async connected(id){calls.push('connected');return id==='db';},
    async schemas(){calls.push('schemas');return ['main','other'];},
    async tables(){calls.push('tables');return [{name:'Sales',kind:'table'},{name:'Tax%',kind:'view'}];},
    async tableDetails(){calls.push('details');return {comment:'private-comment',
      columns:[{name:'id',dataType:'int',nullable:false,primaryKey:true,default:'private-default',comment:'private-comment'}],
      indexes:[],foreignKeys:[]};}
  };
  const options={
    workspace:{has:id=>linked.has(id),defaultId:'global',schema:()=>undefined},
    active:()=>({sourceId:'db',schema:'main',console:'private-console'}),
    loadProfiles:async()=>sources,sidecar:()=>db,busy:()=>false
  };
  const config=async value=>{
    settings.globalValue=value;events.config({affectsConfiguration:k=>k==='vscode-db.agent.enabled'});
    await Promise.resolve();
  };
  const agent=mod.exports.registerAgent(context,options);
  if(approve){await config(true);await agent.manage();}
  const abort=new AbortController();
  const run=(method,params={},binding=key)=>handler(method,params,abort.signal,binding);
  return {workspace,env,window,source,linked,db,agent,calls,run,config,events,abort,options,saved,settings,
    get handler(){return handler;},get disposed(){return disposed;}};
}
const connection='db',schema='main',table='Sales';

test('workspace config cannot opt in; remote, untrusted and multi-root windows never publish a gateway',async()=>{
  const f=await fixture(false);
  assert.equal(f.handler,undefined);
  f.workspace.isTrusted=false;
  await f.config(true);
  assert.equal(f.handler,undefined);
  f.workspace.isTrusted=true;f.env.remoteName='ssh-remote';
  f.events.trust();
  assert.equal(f.handler,undefined);
  delete f.env.remoteName;
  f.workspace.workspaceFolders.push(f.workspace.workspaceFolders[0]);
  f.events.folders();
  assert.equal(f.handler,undefined);
  f.workspace.workspaceFolders.pop();
  f.events.folders();
  assert.deepEqual(await f.run('status'),{enabled:true,metadataOnly:true,sidecarRunning:true});
  assert.deepEqual((await f.run('connections')).connections,[]);
  assert.deepEqual(f.calls,[]);
  await f.config(false);
  assert.equal(f.disposed,1);
  await assert.rejects(f.run('status'),{code:'NOT_ALLOWED'});
});

test('only linked, approved, read-only sources and a minimal editor binding leave the host',async()=>{
  const f=await fixture();
  const list=await f.run('connections');
  assert.deepEqual(list.connections,[{id:'db',driver:'postgres',name:'Reports',readOnly:true}]);
  assert.deepEqual(await f.run('context'),{active:{connection,schema},defaultConnection:null});
  assert.doesNotMatch(JSON.stringify([...f.saved.values()]),/private-/);
  for(const id of ['global','write','unknown','db:other']){
    await assert.rejects(f.run('schemas',{connection:id}),{code:'NOT_ALLOWED'});
  }
  await assert.rejects(f.run('schemas',{connection},'different-workspace-key'),{code:'NOT_ALLOWED'});
  f.linked.delete('db');
  await assert.rejects(f.run('schemas',{connection}),{code:'NOT_ALLOWED'});
  f.linked.add('db');
  f.source.host='another.example';
  await assert.rejects(f.run('schemas',{connection}),{code:'NOT_ALLOWED'});
  await f.agent.manage();
  f.source.readOnly=false;
  await assert.rejects(f.run('schemas',{connection}),{code:'NOT_ALLOWED'});
  f.source.readOnly=true;
  await f.agent.revoke(['db']);
  await assert.rejects(f.run('schemas',{connection}),{code:'NOT_ALLOWED'});
  assert.ok(f.calls.every(call=>call==='sources'));
});

test('no SQL, arbitrary RPCs, extra arguments, missing inputs or invalid limits reach the engine',async()=>{
  const f=await fixture();
  for(const method of ['query','explain','db_execute','connect','__proto__','constructor']){
    await assert.rejects(f.run(method,{connection,sql:'SELECT 1'}),{code:'METHOD_NOT_FOUND'});
  }
  for(const params of [{},{connection,text:'SELECT 1'},{connection,schema:'x'.repeat(257)},{connection,schema:'x\n'},
    ...[0,-1,1.5,201,'10',null].map(limit=>({connection,limit}))]){
    await assert.rejects(f.run('tables',params),{code:'INVALID_PARAMS'});
  }
  await assert.rejects(f.run('search',{connection}),{code:'INVALID_PARAMS'});
  await assert.rejects(f.run('describe',{connection}),{code:'INVALID_PARAMS'});
  assert.deepEqual(f.calls,[]);
});

test('metadata only, exact catalog identifiers, literal search, truncation and no defaults or free text',async()=>{
  const f=await fixture();
  assert.deepEqual(await f.run('schemas',{connection,limit:1}),{schemas:['main'],truncated:true});
  await assert.rejects(f.run('tables',{connection}),{code:'SCHEMA_REQUIRED'});
  await assert.rejects(f.run('tables',{connection,schema:'invented'}),{code:'SCHEMA_REQUIRED'});
  assert.ok(!f.calls.includes('tables'));
  f.options.workspace.schema=()=>schema;
  assert.deepEqual(await f.run('tables',{connection,limit:1}),{schema,tables:[{name:table,kind:'table'}],truncated:true});
  assert.deepEqual((await f.run('search',{connection,keyword:'X%'})).tables,[{name:'Tax%',kind:'view'}]);
  await assert.rejects(f.run('describe',{connection,schema,table:'invented'}),{code:'NOT_FOUND'});
  assert.ok(!f.calls.includes('details'));
  const result=await f.run('describe',{connection,schema,table});
  assert.equal(result.columns[0].primaryKey,true);
  assert.doesNotMatch(JSON.stringify(result),/private-/);
  f.db.tables=async()=>[{name:'一'.repeat(100000),kind:'table'}];
  await assert.rejects(f.run('tables',{connection,schema}),{code:'RESULT_TOO_LARGE'});
});

test('no auto-connect, no busy/manual connection access, no raw errors',async()=>{
  const f=await fixture();
  f.db.running=false;
  await assert.rejects(f.run('schemas',{connection}),{code:'NOT_CONNECTED'});
  f.db.running=true;
  f.options.busy=()=>true;
  await f.config(true); // rebuild handler using the new busy callback
  await assert.rejects(f.run('schemas',{connection}),{code:'BUSY'});
  assert.deepEqual(f.calls,[]);
  f.options.busy=()=>false;
  await f.config(true);
  f.db.connected=async()=>false;
  await assert.rejects(f.run('schemas',{connection}),{code:'NOT_CONNECTED'});
  f.db.connected=async()=>{throw new Error('private-driver-error');};
  await assert.rejects(f.run('schemas',{connection}),e=>e.code==='CATALOG_ERROR'&&!e.message.includes('private-'));
  assert.ok(!f.calls.includes('schemas'));
});

test('cancellation, revocation or engine restart in flight stops further metadata requests',async()=>{
  for(const [code,change] of [
    ['CANCELLED',f=>f.abort.abort()],['NOT_ALLOWED',f=>f.agent.revoke(['db'])],
    ['NOT_CONNECTED',f=>f.db.revision++],['NOT_ALLOWED',f=>f.workspace.isTrusted=false]
  ]){
    const f=await fixture();
    f.db.schemas=async()=>{await change(f);return [schema];};
    await assert.rejects(f.run('describe',{connection,schema,table}),{code});
    assert.ok(!f.calls.includes('tables'));
  }
});
