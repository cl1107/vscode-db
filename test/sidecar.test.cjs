const assert=require('node:assert/strict');
const {test}=require('node:test');
const {execFileSync}=require('node:child_process');
const {mkdtemp,rm,readFile}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {Sidecar,oracleEndpoint}=require('../dist/sidecar.js');

test('Oracle endpoint fields match the pinned sidecar contract',()=>{
  const descriptor='(DESCRIPTION=(ADDRESS_LIST=(ADDRESS=(PROTOCOL=TCP)(HOST=db.example)(PORT=1521)))(CONNECT_DATA=(SERVICE_NAME=sample)))';
  assert.equal(oracleEndpoint(descriptor,'service').database,descriptor);
  assert.deepEqual(oracleEndpoint('SAMPLE_TNS','alias'),{host:'',port:1521,database:'SAMPLE_TNS'});
  assert.deepEqual(oracleEndpoint('//db.example:1522/service','service'),{host:'db.example',port:1522,database:'service'});
  assert.deepEqual(oracleEndpoint('service','service','db.example'),{host:'db.example',port:1521,database:'service'});
  assert.throws(()=>oracleEndpoint('//db.example:99999/service','service'),/Invalid Oracle port/);
});
test('a missing executable reports a recoverable setup error',async()=>{
  const engine=new Sidecar({binary:'/nonexistent/openidea-server',storage:'/nonexistent'});
  await assert.rejects(engine.start(),/missing or not executable/);
  assert.equal(engine.running,false);
});
test('official OpenIDEA: save, connect, browse, query, limit, read-only, restart and remove', {skip:!process.env.OPENIDEA_SERVER_BINARY},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'vscode-db-fixture-'));
  const file=join(dir,'fixture.sqlite');
  execFileSync('sqlite3',[file,"CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES(1,'one'),(2,'two');"]);
  const engine=new Sidecar({binary:process.env.OPENIDEA_SERVER_BINARY,storage:join(dir,'state')});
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
    const stored=await readFile(join(dir,'state','project','.openidea','data-sources.toml'),'utf8').catch(()=> '');
    assert.ok(!stored.includes('Fixture'));
  }finally{
    engine.dispose();
    await new Promise(r=>setTimeout(r,100));
    await rm(dir,{recursive:true,force:true});
  }
});
