const assert=require('node:assert/strict');
const {test}=require('node:test');
const {execFileSync}=require('node:child_process');
const {mkdtemp,rm,readFile,writeFile}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {Sidecar,oracleEndpoint}=require('../dist/sidecar.js');

test('Oracle endpoint fields match the pinned sidecar contract',()=>{
  const descriptor='(DESCRIPTION=(ADDRESS_LIST=(ADDRESS=(PROTOCOL=TCP)(HOST=db.example)(PORT=1521)))(CONNECT_DATA=(SERVICE_NAME=sample)))';
  assert.equal(oracleEndpoint(descriptor,'service').database,descriptor);
  assert.deepEqual(oracleEndpoint('SAMPLE_TNS','alias'),{host:'',port:1521,database:'SAMPLE_TNS'});
  assert.deepEqual(oracleEndpoint('ORCL','sid','db.example',1521),{host:'db.example',port:1521,database:'sid:ORCL'});
  assert.deepEqual(oracleEndpoint('sid:ORCL','sid','db.example',1522),{host:'db.example',port:1522,database:'sid:ORCL'});
  assert.deepEqual(oracleEndpoint('//db.example:1522/service','service'),{host:'db.example',port:1522,database:'service'});
  assert.deepEqual(oracleEndpoint('service','service','db.example'),{host:'db.example',port:1521,database:'service'});
  assert.throws(()=>oracleEndpoint('//db.example:99999/service','service'),/Invalid Oracle port/);
});
test('a missing executable reports a recoverable setup error',async()=>{
  const engine=new Sidecar({binary:'/nonexistent/vscode-db-server',storage:'/nonexistent'});
  await assert.rejects(engine.start(),/missing or not executable/);
  assert.equal(engine.running,false);
});
test('native .NET 11 server: save, connect, browse, query, limit, read-only, restart and remove', {skip:!process.env.VSCODE_DB_SERVER_BINARY},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'vscode-db-fixture-'));
  const file=join(dir,'fixture.sqlite');
  execFileSync('sqlite3',[file,"CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES(1,'one'),(2,'two');"]);
  const engine=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(dir,'state')});
  const source={id:'fixture-sqlite',name:'Fixture',driver:'sqlite',file,readOnly:true};
  const query=(text,maxRows=20,from=0,to=text.length)=>engine.query({id:source.id,text,from,to,maxRows});
  try{
    await engine.start();
    assert.deepEqual(await engine.sources(),[]);
    assert.match(await engine.test(source),/sqlite|^\d+\./i);
    await engine.saveSource(source);
    await engine.connect(source);
    const catalogs=await engine.schemas(source.id);
    assert.ok(catalogs.includes('main'),JSON.stringify(catalogs));
    assert.ok((await engine.tables(source.id,'main')).some(x=>x.name==='items'));
    assert.deepEqual((await engine.columns(source.id,'main','items')).map(x=>x.name),['id','name']);

    const precision=await query("SELECT 9007199254740993 AS big_int, NULL AS missing, '<script>' AS sample;");
    assert.equal(precision[0].kind,'rows',JSON.stringify(precision));
    assert.deepEqual(precision[0].grid.rows,[['9007199254740993',null,'<script>']]);
    const preview=await query('SELECT name FROM items ORDER BY id;',1);
    assert.equal(preview[0].grid.hasMore,true);
    assert.deepEqual(preview[0].grid.rows,[['one']]);
    const sql="SELECT '中文🚲'; SELECT 'second';";
    const offset=sql.indexOf('second');
    const caret=await query(sql,20,offset,offset);
    assert.deepEqual(caret[0].grid.rows,[['second']]);

    const mutation=()=>query("INSERT INTO items VALUES(3,'no');");
    try {assert.equal((await mutation())[0].kind,'error');}
    catch(error){assert.match(error.message,/read.only|read only|not allowed/i);}
    assert.equal(execFileSync('sqlite3',[file,'SELECT COUNT(*) FROM items;'],{encoding:'utf8'}).trim(),'2');
    engine.close();
    assert.deepEqual(await engine.sources(),[source]);
    await engine.removeSource(source.id);
    assert.deepEqual(await engine.sources(),[]);
    const stored=await readFile(join(dir,'state','server-state','data-sources.json'),'utf8').catch(()=> '');
    assert.ok(!stored.includes('Fixture'));
  }finally{
    engine.dispose();
    await new Promise(r=>setTimeout(r,100));
    await rm(dir,{recursive:true,force:true});
  }
});

test('native .NET 11 server: SQLite manual transactions commit and roll back; cancellation interrupts an active query', {skip:!process.env.VSCODE_DB_SERVER_BINARY,timeout:30_000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'vscode-db-tx-'));
  const file=join(dir,'fixture.sqlite');
  execFileSync('sqlite3',[file,'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);']);
  const engine=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(dir,'state')});
  const source={id:'transaction-sqlite',name:'Transaction fixture',driver:'sqlite',file,readOnly:false};
  const query=(text,signal)=>engine.query({id:source.id,text,from:0,to:text.length,maxRows:10},signal);
  const externalRows=()=>execFileSync('sqlite3',[file,'SELECT COUNT(*) FROM items;'],{encoding:'utf8'}).trim();
  try{
    assert.equal(await engine.connected(source.id),false);
    await engine.saveSource(source);
    assert.equal(await engine.completionData({id:source.id}),null);
    await engine.connect(source);
    assert.equal(await engine.connected(source.id),true);
    await engine.setManual(source.id,true);
    assert.equal((await query("INSERT INTO items VALUES(1,'rollback');"))[0].kind,'affected');
    assert.equal(externalRows(),'0');
    await engine.transaction(source.id,false);
    assert.equal(externalRows(),'0');
    const affected=await query("INSERT INTO items VALUES(2,'commit');");
    assert.equal(affected[0].count,1);
    await engine.transaction(source.id,true);
    assert.equal(externalRows(),'1');
    await engine.setManual(source.id,false);
    const abort=new AbortController();
    const slow=query('WITH RECURSIVE counts(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM counts WHERE n < 1000000000) SELECT SUM(n) FROM counts;',abort.signal);
    const timer=setTimeout(()=>abort.abort(),250);
    try {await assert.rejects(slow,/cancel|interrupt/i);}
    finally {clearTimeout(timer);}
    assert.equal(engine.running,true);
    assert.deepEqual((await query('SELECT 1;'))[0].grid.rows,[['1']]);
  }finally{
    engine.dispose();
    await new Promise(r=>setTimeout(r,100));
    await rm(dir,{recursive:true,force:true});
  }
});

test('disposable MySQL: validates credentials, browses metadata, and queries through vscode-db-server', {skip:!process.env.VSCODE_DB_SERVER_BINARY||!process.env.VSCODE_DB_FIXTURE_MYSQL_PORT,timeout:45_000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'vscode-db-mysql-'));
  const engine=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(dir,'state')});
  const source={id:'fixture-mysql',name:'Disposable MySQL',driver:'mysql',host:'127.0.0.1',port:Number(process.env.VSCODE_DB_FIXTURE_MYSQL_PORT),database:'vscode_db_fixture',user:'vscode_fixture',ssl:'prefer',readOnly:false};
  const pass=process.env.VSCODE_DB_FIXTURE_MYSQL_PASSWORD;
  const query=(text)=>engine.query({id:source.id,text,from:0,to:text.length,maxRows:10,schema:source.database});
  try{
    await assert.rejects(engine.test(source,'deliberately-incorrect'),/denied|password|authentication/i);
    assert.match(await engine.test(source,pass),/mysql|\d+\./i);
    await engine.saveSource(source);
    await engine.connect(source,pass);
    await query('CREATE TABLE items (id BIGINT PRIMARY KEY, name VARCHAR(40));');
    await query("INSERT INTO items VALUES (9007199254740993,NULL);");
    const result=await query('SELECT id,name FROM items;');
    assert.deepEqual(result[0].grid.rows,[['9007199254740993',null]]);
    assert.ok((await engine.schemas(source.id)).includes(source.database));
    assert.ok((await engine.tables(source.id,source.database)).some(x=>x.name==='items'));
    assert.deepEqual((await engine.columns(source.id,source.database,'items')).map(x=>x.name),['id','name']);
  }finally{
    engine.dispose();
    await new Promise(r=>setTimeout(r,100));
    await rm(dir,{recursive:true,force:true});
  }
});

test('disposable Oracle: service name, ADDRESS_LIST descriptor, TNS alias, query and metadata', {skip:!process.env.VSCODE_DB_SERVER_BINARY||!process.env.VSCODE_DB_FIXTURE_ORACLE_PORT,timeout:70_000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'vscode-db-oracle-'));
  const port=Number(process.env.VSCODE_DB_FIXTURE_ORACLE_PORT);
  const descriptor=`(DESCRIPTION=(ADDRESS_LIST=(ADDRESS=(PROTOCOL=TCP)(HOST=127.0.0.1)(PORT=${port})))(CONNECT_DATA=(SERVICE_NAME=FREEPDB1)))`;
  await writeFile(join(dir,'tnsnames.ora'),`DB_FIXTURE = ${descriptor}\n`);
  const engine=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(dir,'state'),tnsAdmin:dir});
  const source={id:'fixture-oracle',name:'Disposable Oracle',driver:'oracle',host:'127.0.0.1',port,database:'FREEPDB1',user:'VSCODE_FIXTURE',ssl:'prefer',readOnly:false};
  const pass=process.env.VSCODE_DB_FIXTURE_ORACLE_PASSWORD;
  const query=(text)=>engine.query({id:source.id,text,from:0,to:text.length,maxRows:10});
  try{
    for(const candidate of [source,{...source,host:'',database:descriptor},{...source,host:'',database:'DB_FIXTURE'}]){
      assert.match(await engine.test(candidate,pass),/oracle|connected/i);
    }
    await engine.saveSource(source);
    await engine.connect(source,pass);
    const create=await query('CREATE TABLE VSCODE_DB_SAMPLE (ID NUMBER(20) PRIMARY KEY, LABEL VARCHAR2(40));');
    assert.notEqual(create[0].kind,'error',JSON.stringify(create));
    const insert=await query('INSERT INTO VSCODE_DB_SAMPLE VALUES (9007199254740993,NULL);');
    assert.equal(insert[0].kind,'affected',JSON.stringify(insert));
    const result=await query('SELECT ID,LABEL FROM VSCODE_DB_SAMPLE;');
    assert.deepEqual(result[0].grid.rows,[['9007199254740993',null]]);
    const schema='VSCODE_FIXTURE';
    assert.ok((await engine.schemas(source.id)).includes(schema));
    assert.ok((await engine.tables(source.id,schema)).some(x=>x.name==='VSCODE_DB_SAMPLE'));
    assert.deepEqual((await engine.columns(source.id,schema,'VSCODE_DB_SAMPLE')).map(x=>x.name),['ID','LABEL']);
  }finally{
    engine.dispose();
    await new Promise(r=>setTimeout(r,100));
    await rm(dir,{recursive:true,force:true});
  }
});
