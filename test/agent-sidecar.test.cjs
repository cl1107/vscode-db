const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs/promises');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {Sidecar}=require('../dist/sidecar.js');
const {buildSync}=require('esbuild');

function loadProjectAdapter() {
  const code=buildSync({entryPoints:['src/agent/sidecar-sql.ts'],bundle:true,platform:'node',write:false}).outputFiles[0].text;
  const mod={exports:{}};
  new Function('module','exports','require',code)(mod,mod.exports,require);
  return mod.exports;
}

test('Agent SQL stages a private profile, keeps saved passwords out of files and cleans its window', {
  skip:!['darwin','linux'].includes(process.platform), timeout:5000
},async()=>{
  const {executeInAgentProject,supportsAgentSql}=loadProjectAdapter();
  const source={id:'configured',name:'Fixture',driver:'oracle',host:'localhost',port:1521,database:'FREEPDB1',user:'reader',ssl:'prefer',readOnly:false};
  const scratch=[];
  const calls=[];
  const sql='UPDATE items SET amount=130';
  const result=await executeInAgentProject(async(cmd,args,window)=>{
    calls.push({cmd,args,window});
    if(cmd==='open_project'){
      scratch.push(args.path);
      const profile=join(args.path,'.openidea','data-sources.toml');
      assert.equal((await fs.stat(args.path)).mode&0o777,0o700);
      assert.equal((await fs.stat(profile)).mode&0o777,0o600);
      const contents=await fs.readFile(profile,'utf8');
      assert.match(contents,/savePassword = false/);
      assert.ok(!contents.includes('saved-secret'));
    }
    if(cmd==='db_sources')return [{id:window,driver:source.driver,global:false,readOnly:false}];
    if(cmd==='db_statements')return [{text:sql,from:0,to:sql.length}];
    if(cmd==='db_execute')return [{kind:'affected',count:1,elapsedMs:2,sql}];
  },1,source,{sql,limit:10,write:true},{password:'saved-secret'},new AbortController().signal,
  async()=>{calls.push({cmd:'authorize'});},x=>x,x=>x);
  assert.deepEqual(result,{kind:'affected',count:1,elapsedMs:2});
  const commands=calls.map(c=>c.cmd);
  assert.equal(commands.indexOf('db_execute')-commands.lastIndexOf('authorize'),1);
  assert.equal(commands.filter(command=>command==='db_execute').length,1);
  assert.deepEqual(commands.slice(-3),['db_disconnect','close_project','project_trust_remove_location']);
  assert.ok(calls.every(c=>!c.window||c.window.startsWith('vscode-db-agent-')));
  const password=calls.find(c=>c.cmd==='db_set_password').args;
  assert.notEqual(password.id,source.id);
  assert.equal(password.save,false);
  await assert.rejects(fs.stat(scratch[0]),{code:'ENOENT'});
  assert.equal(supportsAgentSql(source,false),false);
  assert.equal(supportsAgentSql({...source,driver:'clickhouse'},true),false);
  assert.equal(supportsAgentSql({...source,database:'(DESCRIPTION=(CONNECT_DATA=...))'},true),false);
});

test('Agent SQL uses a second project in the same .57 sidecar without reusing the GUI transaction', {
  skip:!process.env.OPENIDEA_SERVER_BINARY, timeout:60_000
},async()=>{
  const dir=await fs.mkdtemp(join(tmpdir(),'vscode-db-agent-sql-'));
  const file=join(dir,'fixture.sqlite');
  const source={id:'gui-fixture',name:'Disposable fixture',driver:'sqlite',file,readOnly:false};
  const db=new Sidecar({binary:process.env.OPENIDEA_SERVER_BINARY,storage:join(dir,'engine')});
  const run=sql=>db.query({id:source.id,text:sql,from:0,to:sql.length,maxRows:10});
  const agent=(sql,write=false, authorize=async()=>{})=>db.executeAgentSql(source,{sql,limit:10,write},{},new AbortController().signal,authorize);
  try {
    const {DatabaseSync}=require('node:sqlite');
    const fixture=new DatabaseSync(file);
    try { fixture.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, value INTEGER); INSERT INTO items VALUES (1, 100)'); }
    finally { fixture.close(); }
    await db.saveSource(source);
    await db.connect(source);
    assert.equal(db.supportsAgentSql(source,false),true);
    assert.equal(db.supportsAgentSql(source,true),true);
    assert.equal(db.supportsAgentSql({...source,readOnly:true},true),false);
    await db.setManual(source.id,true);
    await run('UPDATE items SET value = 120 WHERE id = 1');
    assert.deepEqual((await run('SELECT value FROM items'))[0].grid.rows,[['120']]);
    assert.deepEqual((await agent('SELECT value FROM items')).grid.rows,[['100']]);
    assert.deepEqual((await run('SELECT value FROM items'))[0].grid.rows,[['120']]);
    await db.transaction(source.id,false);
    await db.setManual(source.id,false);

    const revision=db.revision;
    const written=await agent('UPDATE items SET value = 130 WHERE id = 1',true);
    assert.equal(written.kind,'affected');
    assert.equal(written.count,1);
    assert.equal(db.revision,revision);
    assert.equal(await db.connected(source.id),true);
    assert.deepEqual((await run('SELECT value FROM items'))[0].grid.rows,[['130']]);
    assert.deepEqual(await db.sources(),[source]);
    assert.ok(!(await db.history(source.id)).some(row=>row.text.includes('130')));
    await assert.rejects(agent('SELECT 1; SELECT 2',true),{code:'INVALID_SQL'});
    await assert.rejects(agent('WITH item AS (SELECT 1) UPDATE items SET value=999'),{code:'SQL_FAILED'});
    assert.deepEqual((await agent('SELECT value FROM items')).grid.rows,[['130']]);
  } finally {
    await db.stop();
    await fs.rm(dir,{recursive:true,force:true});
  }
});
