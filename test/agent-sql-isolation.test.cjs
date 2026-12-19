const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {mkdtemp,rm}=require('node:fs/promises');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {test}=require('node:test');
const {Sidecar}=require('../dist/sidecar.js');
const binary=process.env.VSCODE_DB_SERVER_BINARY;

const gui=(db,source,text)=>db.query({id:source.id,text,from:0,to:text.length,maxRows:10});
async function guiOk(db,source,text){
  const [result]=await gui(db,source,text);
  assert.notEqual(result?.kind,'error',result?.message);
  assert.ok(result);
  return result;
}

function agent(db,source,sql,password,authorize=async()=>{}){
  return db.executeAgentSql(source,{sql,limit:10,write:true},{password},new AbortController().signal,authorize);
}

test('disposable SQLite: Agent writes in a distinct session and does not commit GUI work', {
  skip:!binary,timeout:40_000
},async()=>{
  const {DatabaseSync}=require('node:sqlite');
  const root=await mkdtemp(join(tmpdir(),'vscdb-agent-write-'));
  const file=join(root,'fixture.sqlite');
  const fixture=new DatabaseSync(file);
  fixture.exec('CREATE TABLE amounts (id INTEGER PRIMARY KEY, amount INTEGER); INSERT INTO amounts VALUES (1,100)');
  fixture.close();
  const source={id:'fixture',name:'Disposable SQLite',driver:'sqlite',file,readOnly:false};
  const db=new Sidecar({binary,storage:join(root,'state')});
  try {
    await db.saveSource(source);
    await db.connect(source);
    assert.equal(db.supportsAgentSql(source,true),true);
    const generation=db.revision;
    await db.setManual(source.id,true);
    await guiOk(db,source,'UPDATE amounts SET amount=120 WHERE id=1;');
    assert.deepEqual((await guiOk(db,source,'SELECT amount FROM amounts WHERE id=1')).grid.rows,[['120']]);
    const selected=await agent(db,source,'SELECT amount FROM amounts WHERE id=1');
    assert.deepEqual(selected.grid.rows,[['100']]);
    await db.transaction(source.id,false);
    await assert.rejects(agent(db,source,'UPDATE amounts SET amount=999 WHERE id=1',undefined,
      async()=>{throw new Error('Approval revoked');}),/Approval revoked/);
    const denied=await agent(db,source,'SELECT amount FROM amounts WHERE id=1');
    assert.deepEqual(denied.grid.rows,[['100']]);
    await agent(db,source,'UPDATE amounts SET amount=130 WHERE id=1');
    assert.deepEqual((await guiOk(db,source,'SELECT amount FROM amounts WHERE id=1')).grid.rows,[['130']]);
    await assert.rejects(agent(db,source,'UPDATE amounts SET amount=123; UPDATE amounts SET amount=456;'));
    assert.deepEqual((await agent(db,source,'SELECT amount FROM amounts WHERE id=1')).grid.rows,[['130']]);
    assert.equal(db.revision,generation,'agent must not restart Sidecar');
    assert.deepEqual((await db.sources()).map(row=>row.id),[source.id],'scratch profile is absent from GUI');
    assert.equal(await db.connected(source.id),true,'agent cleanup does not disconnect GUI');
  }finally{
    await db.stop();
    await rm(root,{recursive:true,force:true});
  }
});

test('disposable Oracle: Agent write commits only the Agent session, not the GUI transaction', {
  skip:!binary||!process.env.VSCODE_DB_FIXTURE_ORACLE_PORT||!process.env.VSCODE_DB_FIXTURE_ORACLE_PASSWORD,
  timeout:95_000,
},async()=>{
  const root=await mkdtemp(join(tmpdir(),'vscdb-agent-oracle-'));
  const source={id:'oracle-ui',name:'Disposable Oracle',driver:'oracle',host:'127.0.0.1',
    port:Number(process.env.VSCODE_DB_FIXTURE_ORACLE_PORT),database:'FREEPDB1',user:'VSCODE_FIXTURE',ssl:'prefer',readOnly:false,options:{transaction:'manual'}};
  const db=new Sidecar({binary,storage:join(root,'state')});
  const pass=process.env.VSCODE_DB_FIXTURE_ORACLE_PASSWORD;
  const table='VSCODE_AGENT_'+randomBytes(5).toString('hex').toUpperCase();
  let created=false;
  try {
    await db.saveSource(source);
    await db.connect(source,pass);
    // Oracle's driver fixes auto-commit at connect time; toggling the GUI flag
    // alone would let the setup UPDATE commit immediately on the default profile.
    const [agentSource]=await db.sources();
    assert.equal(db.supportsAgentSql(agentSource,true),true);
    await db.setManual(source.id,true);
    await guiOk(db,source,`CREATE TABLE ${table} (id NUMBER PRIMARY KEY, amount NUMBER)`);
    created=true;
    await guiOk(db,source,`INSERT INTO ${table} VALUES(1,100)`);
    await guiOk(db,source,`INSERT INTO ${table} VALUES(2,200)`);
    await db.transaction(source.id,true);
    const generation=db.revision;
    await db.setManual(source.id,true);
    await guiOk(db,source,`UPDATE ${table} SET amount=120 WHERE id=1`);
    assert.deepEqual((await guiOk(db,source,`SELECT amount FROM ${table} WHERE id=1`)).grid.rows,[['120']]);
    assert.deepEqual((await agent(db,agentSource,`SELECT amount FROM ${table} WHERE id=1`,pass)).grid.rows,[['100']]);
    await agent(db,agentSource,`UPDATE ${table} SET amount=230 WHERE id=2`,pass);
    assert.deepEqual((await agent(db,agentSource,`SELECT amount FROM ${table} WHERE id=2`,pass)).grid.rows,[['230']]);
    await db.transaction(source.id,false);
    assert.deepEqual((await agent(db,agentSource,`SELECT amount FROM ${table} ORDER BY id`,pass)).grid.rows,[['100'],['230']]);
    assert.equal(db.revision,generation);
    assert.equal(await db.connected(source.id),true);
  }finally{
    if(created){
      await db.transaction(source.id,false).catch(()=>{});
      await db.setManual(source.id,false).catch(()=>{});
      await gui(db,source,`DROP TABLE ${table} PURGE`).catch(()=>{});
    }
    await db.stop();
    await rm(root,{recursive:true,force:true});
  }
});

test('disposable MySQL: isolated Agent can write while GUI keeps its own transaction', {
  skip:!binary||!process.env.VSCODE_DB_FIXTURE_MYSQL_PORT||!process.env.VSCODE_DB_FIXTURE_MYSQL_PASSWORD,
  timeout:80_000
},async()=>{
  const root=await mkdtemp(join(tmpdir(),'vscdb-agent-mysql-'));
  const source={id:'mysql-ui',name:'Disposable MySQL',driver:'mysql',host:'127.0.0.1',
    port:Number(process.env.VSCODE_DB_FIXTURE_MYSQL_PORT),database:'vscode_db_fixture',user:'vscode_fixture',ssl:'prefer',readOnly:false};
  const db=new Sidecar({binary,storage:join(root,'state')});
  const pass=process.env.VSCODE_DB_FIXTURE_MYSQL_PASSWORD;
  const table='vscode_agent_'+randomBytes(5).toString('hex');
  let created=false;
  try {
    await db.saveSource(source);
    await db.connect(source,pass);
    await guiOk(db,source,`CREATE TABLE ${table} (id INT PRIMARY KEY, amount INT) ENGINE=InnoDB`);
    created=true;
    await guiOk(db,source,`INSERT INTO ${table} VALUES (1,100),(2,200)`);
    await db.setManual(source.id,true);
    await guiOk(db,source,`UPDATE ${table} SET amount=120 WHERE id=1`);
    assert.deepEqual((await guiOk(db,source,`SELECT amount FROM ${table} WHERE id=1`)).grid.rows,[['120']]);
    assert.deepEqual((await agent(db,source,`SELECT amount FROM ${table} WHERE id=1`,pass)).grid.rows,[['100']]);
    await agent(db,source,`UPDATE ${table} SET amount=230 WHERE id=2`,pass);
    await db.transaction(source.id,false);
    assert.deepEqual((await agent(db,source,`SELECT amount FROM ${table} ORDER BY id`,pass)).grid.rows,[['100'],['230']]);
    assert.equal(await db.connected(source.id),true);
  }finally{
    if(created){
      await db.transaction(source.id,false).catch(()=>{});
      await db.setManual(source.id,false).catch(()=>{});
      await gui(db,source,`DROP TABLE ${table}`).catch(()=>{});
    }
    await db.stop();
    await rm(root,{recursive:true,force:true});
  }
});
