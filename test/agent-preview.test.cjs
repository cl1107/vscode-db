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
  skip:!['linux','darwin'].includes(process.platform),
  timeout:40_000,
},async t=>{
  const root=await mkdtemp(join(tmpdir(),'vscdb-preview-'));
  const binary=resolve('dist/vscode-db.js');
  const allowed={id:'dev',name:'Dev fixture',readOnly:true,driver:'sqlite',file:'/dummy/private/path'};
  const db={
    running:true, revision:1,
    sources:async()=>[allowed,{...allowed,id:'prod',name:'Prod fixture'}],
    connected:async()=>true,
    schemas:async()=>['main'],
    tables:async()=>[{name:'fixture',kind:'table'}],
    tableDetails:async()=>({columns:[{name:'value',dataType:'TEXT',nullable:true,default:'private'}],indexes:[],foreignKeys:[]}),
  };
  let gateway, mcp;
  try {
    if(!await canListen(t))return;
    const grant=grantFor(await workspaceKey(root),allowed);
    gateway=await startGateway(root,agentService(root,{
      root:()=>root, workspace:{has:()=>true,defaultId:'dev',schema:()=>undefined},
      grants:()=>[grant],sidecar:()=>db,busy:()=>false,active:()=>undefined,
    }));
    const cli=(...args)=>exec(process.execPath,[binary,...args,'--workspace',root],{timeout:9_000});
    const list=JSON.parse((await cli('connections')).stdout);
    assert.deepEqual(list.connections,[{id:'dev',name:'Dev fixture',driver:'sqlite',readOnly:true}]);
    assert.match((await cli('describe','--connection','dev','--schema','main','--table','fixture')).stdout,/"name":"value"/);
    await assert.rejects(cli('schemas','--connection','prod'), e=>JSON.parse(e.stderr).error.code==='NOT_ALLOWED');
    await assert.rejects(cli('query','SELECT 1'));
    mcp=new Client({name:'vscode-db-integration',version:'1.0.0'});
    await mcp.connect(new StdioClientTransport({command:process.execPath,args:[binary,'mcp','--workspace',root]}));
    const tools=await mcp.listTools();
    assert.ok(tools.tools.some(tool=>tool.name==='db_tables'));
    assert.ok(!tools.tools.some(tool=>/query|execute|explain/.test(tool.name)));
    const result=await mcp.callTool({name:'db_tables',arguments:{connection:'dev',schema:'main'}});
    assert.deepEqual(JSON.parse(result.content[0].text).tables,[{name:'fixture',kind:'table'}]);
  }finally{
    await mcp?.close();
    gateway?.dispose();
    await rm(root,{recursive:true,force:true});
  }
});

test('agent catalog reads a disposable SQLite fixture through the real pinned Sidecar', {
  skip:!process.env.OPENIDEA_SERVER_BINARY,
  timeout:40_000,
},async()=>{
  const {Sidecar}=require('../dist/sidecar.js');
  const root=await mkdtemp(join(tmpdir(),'vscdb-agent-sqlite-'));
  const file=join(root,'fixture.sqlite');
  const engine=new Sidecar({binary:process.env.OPENIDEA_SERVER_BINARY,storage:join(root,'state')});
  try{
    const {DatabaseSync}=require('node:sqlite');
    const fixture=new DatabaseSync(file);
    try { fixture.exec("CREATE TABLE agent_fixture (id INTEGER PRIMARY KEY, name TEXT DEFAULT 'private-default');"); }
    finally { fixture.close(); }
    const seed={id:'agent-fixture',name:'Agent Fixture',driver:'sqlite',file,readOnly:true};
    await engine.saveSource(seed);
    await engine.connect(seed);
    const [source]=await engine.sources();
    const key=await workspaceKey(root);
    const service=agentService(root,{
      root:()=>root,workspace:{has:id=>id===seed.id,defaultId:seed.id,schema:()=>undefined},
      grants:()=>[grantFor(key,source)],sidecar:()=>engine,busy:()=>false,active:()=>undefined,
    });
    const result=await service('describe',{connection:seed.id,schema:'main',table:'agent_fixture'},
      new AbortController().signal,key);
    assert.deepEqual(result.columns.map(c=>c.name),['id','name']);
    assert.doesNotMatch(JSON.stringify(result),/private-default/);
  }finally{
    engine.dispose();
    await rm(root,{recursive:true,force:true});
  }
});
