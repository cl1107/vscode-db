const {strict: assert}=require('node:assert');
const {execFile}=require('node:child_process');
const {mkdtemp,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {canListen}=require('./agent-socket.cjs');
const {join,resolve}=require('node:path');
const {test}=require('node:test');
const {promisify}=require('node:util');
const {buildSync}=require('esbuild');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');

const exec=promisify(execFile);
const compiled=buildSync({
  stdin:{
    contents:"export {startGateway} from './src/agent/gateway.ts'; export {workspaceKey} from './src/agent/protocol.ts'; export {agentService,grantFor} from './src/agent/service.ts';",
    resolveDir:process.cwd(),
  },
  platform:'node',bundle:true,write:false,
}).outputFiles[0].text;
const testModule={exports:{}};
new Function('require','exports','module',compiled)(require,testModule.exports,testModule);
const {startGateway,workspaceKey,agentService,grantFor}=testModule.exports;

test('packaged CLI and MCP go through the same policy and socket', {
  skip:!['linux','darwin','win32'].includes(process.platform),
  timeout:40_000,
},async t=>{
  const root=await mkdtemp(join(tmpdir(),'vscdb-preview-'));
  const binary=resolve('dist/vscode-db.js');
  const allowed={id:'dev',name:'Dev fixture',readOnly:true,driver:'sqlite',file:'/dummy/private/path'};
  const writable={...allowed,id:'writer',name:'Writable fixture',readOnly:false};
  const db={
    running:true, revision:1,
    sources:async()=>[allowed,{...allowed,id:'prod',name:'Prod fixture'},writable],
    connected:async()=>true,
    schemas:async()=>['main'],
    tables:async()=>[{name:'fixture',kind:'table'}],
    tableDetails:async()=>({columns:[{name:'value',dataType:'TEXT',nullable:true,default:'private'}],indexes:[],foreignKeys:[]}),
  };
  let gateway, mcp;
  try {
    if(!await canListen(t))return;
    const key=await workspaceKey(root);
    const grant=grantFor(key,allowed);
    let approved=0,executed=0;
    const statement='UPDATE fixture SET value=130';
    gateway=await startGateway(root,agentService(root,{
      root:()=>root, workspace:{has:()=>true,defaultId:'dev',schema:()=>undefined},
      grants:()=>[grant],sidecar:()=>db,busy:()=>false,active:()=>undefined,
      sql:{grants:()=>[{...grantFor(key,writable),mode:'write'}],supports:(source,write)=>source.id==='writer'&&write,
        confirm:async(source,input)=>{assert.equal(source.id,'writer');assert.equal(input.sql,statement);approved++;return true;},
        execute:async(source,input,signal,authorize)=>{
          assert.equal(source.id,'writer');assert.equal(input.sql,statement);assert.equal(signal.aborted,false);
          await authorize();executed++;return {kind:'affected',count:1,elapsedMs:1};
        }},

    }));
    const cli=(...args)=>exec(process.execPath,[binary,...args,'--workspace',root],{timeout:9_000});
    const list=JSON.parse((await cli('connections')).stdout);
    assert.deepEqual(list.connections,[{id:'dev',name:'Dev fixture',driver:'sqlite',readOnly:true},
      {id:'writer',name:'Writable fixture',driver:'sqlite',readOnly:false,sqlWrite:true}]);
    assert.match((await cli('describe','--connection','dev','--schema','main','--table','fixture')).stdout,/"name":"value"/);
    await assert.rejects(cli('schemas','--connection','prod'), e=>JSON.parse(e.stderr).error.code==='NOT_ALLOWED');
    await assert.rejects(cli('query','--connection','dev','--sql','SELECT 1','--write'),
      e=>JSON.parse(e.stderr).error.code==='NOT_ALLOWED');
    mcp=new Client({name:'vscode-db-integration',version:'1.0.0'});
    await mcp.connect(new StdioClientTransport({command:process.execPath,args:[binary,'mcp','--workspace',root]}));
    const tools=await mcp.listTools();
    assert.ok(tools.tools.some(tool=>tool.name==='db_tables'));
    assert.ok(tools.tools.some(tool=>tool.name==='db_query'&&tool.annotations.readOnlyHint===false));
    assert.ok(!tools.tools.some(tool=>/explain/.test(tool.name)));
    const denied=await mcp.callTool({name:'db_query',arguments:{connection:'dev',sql:'SELECT 1',mode:'write'}});
    assert.equal(denied.isError,true);
    assert.equal(JSON.parse(denied.content[0].text).error.code,'NOT_ALLOWED');
    const cliWrite=JSON.parse((await cli('query','--connection','writer','--sql',statement,'--write')).stdout);
    assert.equal(cliWrite.count,1);
    const mcpWrite=await mcp.callTool({name:'db_query',arguments:{connection:'writer',sql:statement,mode:'write'}});
    assert.equal(JSON.parse(mcpWrite.content[0].text).count,1);
    assert.equal(approved,2);
    assert.equal(executed,2);
    const result=await mcp.callTool({name:'db_tables',arguments:{connection:'dev',schema:'main'}});
    assert.deepEqual(JSON.parse(result.content[0].text).tables,[{name:'fixture',kind:'table'}]);
  }finally{
    await mcp?.close();
    gateway?.dispose();
    await rm(root,{recursive:true,force:true});
  }
});

test('agent catalog reads a disposable SQLite fixture through the real pinned Sidecar', {
  skip:!process.env.VSCODE_DB_SERVER_BINARY,
  timeout:40_000,
},async()=>{
  const {Sidecar}=require('../dist/sidecar.js');
  const root=await mkdtemp(join(tmpdir(),'vscdb-agent-sqlite-'));
  const file=join(root,'fixture.sqlite');
  const engine=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(root,'state')});
  try{
    const {DatabaseSync}=require('node:sqlite');
    const fixture=new DatabaseSync(file);
    try { fixture.exec("CREATE TABLE agent_fixture (id INTEGER PRIMARY KEY, name TEXT DEFAULT 'private-default');"); }
    finally { fixture.close(); }
    const seed={id:'agent-fixture',name:'Agent Fixture',driver:'sqlite',file,readOnly:true};
    await engine.saveSource(seed);
    await engine.connect(seed);
    let [source]=await engine.sources();
    const key=await workspaceKey(root);
    const service=agentService(root,{
      root:()=>root,workspace:{has:id=>id===seed.id,defaultId:seed.id,schema:()=>undefined},
      grants:()=>[grantFor(key,source)],sidecar:()=>engine,busy:()=>false,active:()=>undefined,
    });
    const result=await service('describe',{connection:seed.id,schema:'main',table:'agent_fixture'},
      new AbortController().signal,key);
    assert.deepEqual(result.columns.map(c=>c.name),['id','name']);
    assert.doesNotMatch(JSON.stringify(result),/private-default/);

    const peer=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(root,'state')});
    try {
      const other=join(root,'other.sqlite');
      const next=new DatabaseSync(other);
      try { next.exec('CREATE TABLE new_only(x)'); } finally { next.close(); }
      await peer.saveSource({...source,file:other});
      // Grant access to the new target while the first GUI still holds the old connection.
      [source]=await engine.sources();
      const tables=()=>service('tables',{connection:seed.id,schema:'main'},new AbortController().signal,key);
      await assert.rejects(tables(),{code:'NOT_CONNECTED'});
      await engine.disconnect(seed.id);
      await engine.connect(source);
      assert.deepEqual((await tables()).tables.map(t=>t.name),['new_only']);
    } finally { await peer.stop(); }
  }finally{
    await engine.stop();
    await rm(root,{recursive:true,force:true});
  }
});
