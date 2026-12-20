const assert=require('node:assert/strict');
const {test}=require('node:test');
const {execFileSync}=require('node:child_process');
const {mkdtemp,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {buildSync}=require('esbuild');
const model={exports:{}};
new Function('module','exports',buildSync({entryPoints:[resolve(__dirname,'../src/table-model.ts')],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text)(model,model.exports);
const {decodePage,buildEdits,dataFilter,filterColumns,pageCsv,pageCsvBytes,rowEdits,formatSelection,referencedRows}=model.exports;
const {Sidecar}=require('../dist/sidecar.js');
test('table filters are literal-only and spreadsheet formula cells are neutralized',()=>{
  const data={columns:[{name:'name',typeName:'TEXT',primaryKey:false}],rows:[['=1+2'],['safe'],[null]],hasMore:false,offset:0};
  assert.equal(dataFilter({column:'name',op:'equals',text:"O'Reilly"},data.columns,false),'"name" = \'O\'\'Reilly\'');
  assert.throws(()=>dataFilter({column:'name',op:'equals',text:'unsafe;'},data.columns,false));
  assert.throws(()=>dataFilter({column:'other',op:'null',text:''},data.columns,false));
  assert.match(pageCsv(data),/"'=1\+2"/);
  assert.throws(()=>buildEdits(data,[{row:0,column:0,value:'no'}]),/primary key/);
});
test('safe composed range and text filters, plus rectangular TSV and dialect INSERT',()=>{
  const data={columns:[{name:'i"d',typeName:'TEXT',primaryKey:false},{name:'va`l',typeName:'TEXT',primaryKey:false}],rows:[["O'Reilly",null],["a\tb",""]],hasMore:false,offset:0};
  const selection={anchor:{row:1,column:1},focus:{row:0,column:0}};
  const filters=[{column:'i"d',op:'between',text:"O'Reilly",end:'Z'},{column:'va`l',op:'contains',text:'%_'}];
  assert.match(dataFilter(filters,data.columns,'sqlite'),/BETWEEN 'O''Reilly' AND 'Z'/);
  assert.match(dataFilter(filters,data.columns,'postgres'),/STRPOS.*'%_'/);
  assert.match(dataFilter(filters,data.columns,'mysql'),/INSTR\(`va``l`, '%_'\)/);
  assert.throws(()=>dataFilter([{column:'i"d',op:'roguish',text:'x'}],data.columns,'sqlite'),/Unknown/);
  assert.equal(formatSelection(data,selection,'tsv',{dialect:'sqlite',schema:'main',table:'t'}),"O'Reilly\tNULL\n\"a\tb\"\t\"\"");
  assert.match(formatSelection(data,selection,'insert',{dialect:'mysql',schema:'sample',table:'t`b'}),/INSERT INTO `sample`\.`t``b` \(`i"d`, `va``l`\) VALUES \('O''Reilly', NULL\);/);
  assert.throws(()=>formatSelection(data,{anchor:{row:0,column:0},focus:{row:5,column:0}},'tsv',{dialect:'sqlite',schema:'main',table:'t'}),/outside/);
});
test('column filter search ranks exact, prefix, substring, and type matches',()=>{
  const cols=[
    {name:'created_at',typeName:'TIMESTAMP',primaryKey:false},
    {name:'user_id',typeName:'BIGINT',primaryKey:false},
    {name:'id',typeName:'BIGINT',primaryKey:true},
    {name:'id_card_no',typeName:'VARCHAR(32)',primaryKey:false},
    {name:'status',typeName:'VARCHAR(16)',primaryKey:false}
  ];
  assert.deepEqual(filterColumns(cols,'').map(c=>c.name),cols.map(c=>c.name));
  assert.deepEqual(filterColumns(cols,'id').map(c=>c.name),['id','id_card_no','user_id']);
  assert.deepEqual(filterColumns(cols,'card no').map(c=>c.name),['id_card_no']);
  assert.deepEqual(filterColumns(cols,'timestamp').map(c=>c.name),['created_at']);
  assert.deepEqual(filterColumns(cols,'nonexistent'),[]);
});
test('reference filters keep foreign key order, skip NULLs and preserve MySQL integer precision',()=>{
  const key={schema:'app',table:'entries',columns:['last','first'],refSchema:'lookup',refTable:'people',refColumns:['id','category']};
  const data={columns:[{name:'first',typeName:'TEXT'},{name:'last',typeName:'BIGINT'}],
    rows:[["O'Reilly",'9007199254740993'],[null,'1']]};
  assert.deepEqual(referencedRows(key,[key],data,1,'mysql'),[]);
  assert.deepEqual(referencedRows(key,[key],data,0,'sqlite'),[]);
  const [target]=referencedRows(key,[key],data,0,'mysql');
  assert.equal(dataFilter(target.filters,[{name:'category',typeName:'TEXT'},{name:'id',typeName:'BIGINT'}],'mysql'),
    "(`id` = 9007199254740993) AND (`category` = 'O''Reilly')");
});
test('upstream table RPC: filter, sorting, pages, DDL and committed PK-based edit',{skip:!process.env.VSCODE_DB_SERVER_BINARY},async()=>{
  const folder=await mkdtemp(join(tmpdir(),'vscode-db-table-'));
  const file=join(folder,'data.sqlite');
  const db=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(folder,'state')});
  const source={id:'grid-fixture',name:'Grid fixture',driver:'sqlite',file,readOnly:false};
  const target={id:source.id,schema:'main',table:'people'};
  const get=async(offset,filter=null)=>decodePage(await db.tableCommand('db_table_page',{...target,request:db.nextRequestId(),sort:[{column:'id',descending:true}],offset,limit:1,filter}));
  try{
    execFileSync('sqlite3',[file,"CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE entries (person INTEGER REFERENCES people(id)); INSERT INTO people VALUES (1, 'first'), (9007199254740993, 'second'); INSERT INTO entries VALUES (1);"]);
    await db.saveSource(source);
    await db.connect(source);
    const first=await get(0);
    assert.equal(first.hasMore,true);
    assert.deepEqual(first.rows,[['9007199254740993','second']]);
    const entry={...target,table:'entries'};
    const entries=decodePage(await db.tableCommand('db_table_page',{...entry,request:db.nextRequestId(),offset:0,limit:5,sort:[],filter:null}));
    const details=await db.tableDetails(entry.id,entry.schema,entry.table);
    const [reference]=referencedRows(entry,details.foreignKeys,entries,0,'sqlite');
    assert.equal(reference.table,'people');
    assert.deepEqual((await get(0,dataFilter(reference.filters,first.columns,'sqlite'))).rows,[['1','first']]);
    assert.deepEqual((await get(1)).rows,[['1','first']]);
    assert.deepEqual((await get(0,dataFilter({column:'name',op:'equals',text:'first'},first.columns,false))).rows,[['1','first']]);
    assert.deepEqual((await get(0,dataFilter([{column:'name',op:'prefix',text:'sec'},{column:'id',op:'between',text:'2',end:'9007199254740993'}],first.columns,'sqlite'))).rows,[['9007199254740993','second']]);
    assert.deepEqual((await get(0,dataFilter([{column:'name',op:'contains',text:'%'},{column:'name',op:'notNull',text:''}],first.columns,'sqlite'))).rows,[]);
    assert.match(await db.tableCommand('db_ddl',target),/CREATE TABLE/i);
    assert.throws(()=>buildEdits(first,[{row:0,column:0,value:'17'}]),/primary key/);
    const edits=buildEdits(first,[{row:0,column:1,value:"O'Reilly"}]);
    assert.equal(await db.tableCommand('db_apply_edits',{...target,edits}),1);
    const combined=pageCsvBytes(await get(0),true)+pageCsvBytes(await get(1),false);
    assert.equal(combined.split('\r\n').length,4);
    assert.equal(combined.match(/"id","name"/g).length,1);
    assert.deepEqual((await get(0)).rows,[['9007199254740993',"O'Reilly"]]);
    const beforeDelete=await get(0);
    assert.throws(()=>rowEdits(beforeDelete,[],[1],[]),/complete primary key/);
    const staged=rowEdits(beforeDelete,[],[0],[[{column:0,value:'42'},{column:1,value:'new row'}]]);
    assert.equal(await db.tableCommand('db_apply_edits',{...target,edits:staged}),2);
    assert.deepEqual((await get(0)).rows,[['42','new row']]);
    assert.deepEqual((await get(1)).rows,[['1','first']]);
  }finally{
    await db.stop();
    await rm(folder,{recursive:true,force:true});
  }
});

const binary=process.env.VSCODE_DB_SERVER_BINARY;
function isolated(name,check){
  test(name,{skip:!binary},async()=>{
    const {DatabaseSync}=require('node:sqlite');
    const storage=await mkdtemp(join(tmpdir(),'db-contract-'));
    const file=join(storage,'local.sqlite');
    const observer=new DatabaseSync(file);
    const db=new Sidecar({binary,storage}),peer=new Sidecar({binary,storage});
    const source={id:'local',name:'fixture',driver:'sqlite',file,readOnly:false};
    const run=text=>db.query({id:source.id,text,from:0,to:text.length,maxRows:20});
    try{
      await db.saveSource(source);
      await db.connect(source);
      await check({db,peer,observer,source,run,storage,DatabaseSync});
    }finally{
      await db.stop();await peer.stop();observer.close();
      await rm(storage,{recursive:true,force:true,maxRetries:5,retryDelay:100});
    }
  });
}

isolated('creating a trigger never executes its body or commits GUI work',async({db,observer,source,run})=>{
  observer.exec('CREATE TABLE t(id INTEGER PRIMARY KEY,v INT); INSERT INTO t VALUES (1,0),(2,0)');
  const values=()=>observer.prepare('SELECT v FROM t ORDER BY id').all().map(r=>r.v);
  await db.setManual(source.id,true);
  await run('UPDATE t SET v=11 WHERE id=1');
  const result=await run('CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET v=3 WHERE id=2; UPDATE t SET v=4 WHERE id=2; END;');
  assert.deepEqual(values(),[0,0]);
  assert.deepEqual(result.map(o=>o.kind),['affected']);
  await db.transaction(source.id,false);
  assert.deepEqual(values(),[0,0]);
});

isolated('grid updates, deletes and CSV preserve long keys with a shared prefix',async({db,observer,source})=>{
  observer.exec('CREATE TABLE x(k TEXT PRIMARY KEY,v TEXT)');
  const k='x'.repeat(32768),long=k+'z';
  const add=observer.prepare('INSERT INTO x VALUES (?,?)');
  add.run(k,'short');add.run(long,'long');
  const target={id:source.id,schema:'main',table:'x'};
  const raw=await db.tableCommand('db_table_page',{...target,sort:[{column:'k',descending:false}],limit:10,offset:0});
  const page=decodePage(raw);
  const save=edits=>db.tableCommand('db_apply_edits',{...target,edits});
  await save(rowEdits(page,[{row:1,column:1,value:'edited'}],[],[]));
  const values=()=>observer.prepare('SELECT v FROM x ORDER BY k').all().map(r=>r.v);
  assert.deepEqual(values(),['short','edited']);
  assert.ok(pageCsv(page).includes(long));
  await save(rowEdits(page,[],[1],[]));
  assert.deepEqual(values(),['short']);
  assert.throws(()=>decodePage({...raw,result:{...raw.result,truncated:[{row:1,column:0,length:40000}]}}),/truncated/i);
});

isolated('another window cannot leave an obsolete writable session or metadata target',async({db,peer,source,observer,run,DatabaseSync})=>{
  observer.exec('CREATE TABLE old_only(x)');
  const ro={...source,readOnly:true};
  await peer.saveSource(ro);
  await assert.rejects(db.connect(ro),/changed/i);
  await assert.rejects(run('INSERT INTO old_only VALUES (1)'),/changed/i);
  assert.equal(observer.prepare('SELECT count(*) AS n FROM old_only').get().n,0);
  await db.disconnect(source.id);
  await db.connect(ro);
  const file=source.file+'.next';
  const next=new DatabaseSync(file);next.exec('CREATE TABLE new_only(y)');next.close();
  await peer.saveSource({...ro,file});
  assert.equal(await db.connected(source.id),false);
  await assert.rejects(db.tables(source.id,'main'),/changed/i);
  await db.disconnect(source.id);
  await assert.rejects(db.connect(ro),/changed/i);
  await db.connect({...ro,file});
  assert.deepEqual((await db.tables(source.id,'main')).map(t=>t.name),['new_only']);
});

isolated('table changes cannot escape a manual transaction or use an unsupported schema',async({db,observer,source,run})=>{
  observer.exec('CREATE TABLE t(id INTEGER PRIMARY KEY,n INT); INSERT INTO t VALUES(1,0)');
  const target={id:source.id,schema:'main',table:'t'};
  await db.setManual(source.id,true);
  await run('UPDATE t SET n=5');
  await assert.rejects(db.tableCommand('db_apply_edits',{...target,edits:[
    {kind:'delete',key:[{column:'id',value:'1'}]}
  ]}),/auto-commit/i);
  await db.transaction(source.id,false);
  await db.setManual(source.id,false);
  const text='UPDATE t SET n=3';
  await assert.rejects(db.query({id:source.id,schema:'other',text,from:0,to:text.length,maxRows:10}),/schema/i);
  assert.equal(observer.prepare('SELECT n FROM t').get().n,0);
});

isolated('catalog preserves generated columns and implicit composite FK order',async({db,source,observer})=>{
  observer.exec('CREATE TABLE sqliteX(z); CREATE TABLE g(a INT,b INT GENERATED ALWAYS AS (a+1) STORED); CREATE TABLE p(a,b,PRIMARY KEY(b,a)); CREATE TABLE c(x,y,FOREIGN KEY(x,y) REFERENCES p)');
  const catalog=await db.completion(source.id);
  assert.ok(catalog.tables.some(t=>t.name==='sqliteX'));
  assert.deepEqual(catalog.tables.find(t=>t.name==='g').columns.map(c=>c.name),['a','b']);
  assert.deepEqual(catalog.foreignKeys[0].refColumns,['b','a']);
  await assert.rejects(db.tableCommand('db_apply_edits',{id:source.id,schema:'main',table:'g',edits:[{kind:'insert',values:[{column:'b',value:'2'}]}]}),/generated/i);
});

isolated('ambiguous decimal input is rejected without modifying the row',async({db,source,observer})=>{
  observer.exec('CREATE TABLE prices(id INTEGER PRIMARY KEY,v DECIMAL); INSERT INTO prices VALUES (1,1)');
  const save=value=>db.tableCommand('db_apply_edits',{id:source.id,schema:'main',table:'prices',edits:[
    {kind:'update',key:[{column:'id',value:'1'}],values:[{column:'v',value}]}
  ]});
  await assert.rejects(save('1,5'),/decimal/i);
  assert.equal(observer.prepare('SELECT v FROM prices').get().v,1);
  assert.equal(await save('1.5'),1);
  assert.equal(observer.prepare('SELECT v FROM prices').get().v,1.5);
});

isolated('two writers merge unrelated saves and reject stale changes',async({db,peer,source})=>{
  await Promise.all([db.saveSource({...source,id:'a'}),peer.saveSource({...source,id:'b'})]);
  assert.deepEqual((await db.sources()).map(s=>s.id).sort(),['a','b','local']);
  await peer.saveSource({...source,name:'new'});
  await assert.rejects(db.saveSource({...source,name:'stale'},source),/changed/i);
  assert.equal((await db.sources()).find(s=>s.id===source.id).name,'new');
});

isolated('a large escaped response retains prior writes and stops the batch',async({db,observer,source})=>{
  observer.exec('CREATE TABLE t(n); INSERT INTO t VALUES(0)');
  const text="UPDATE t SET n=7; WITH RECURSIVE n(i) AS(VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<299) SELECT replace(hex(zeroblob(15000)), '0', '中') FROM n; UPDATE t SET n=9";
  const results=await db.query({id:source.id,text,from:0,to:text.length,maxRows:300,capture:{rows:300,cellUnits:32768}});
  assert.deepEqual(results.map(r=>r.kind),['affected','error']);
  assert.match(results[1].message,/skipped/i);
  assert.equal(observer.prepare('SELECT n FROM t').get().n,7);
  assert.equal(db.running,true);
});

isolated('result RPC verifies original rows, unique indexes, transactions and write permissions',async({db,source,observer,run})=>{
  observer.exec("CREATE TABLE t(a TEXT COLLATE NOCASE,b INT,v TEXT); INSERT INTO t VALUES('p',1,NULL),('p',1,NULL),('p',2,'z')");
  const pred=(b,v)=>['a','b','v'].map((column,i)=>({column,value:['p',String(b),v][i]}));
  const edit=key=>({kind:'update',key,values:[{column:'v',value:'new'}]});
  const save=(key,resultKey=[])=>db.tableCommand('db_apply_result_edits',{id:source.id,schema:'main',table:'t',resultKey,edits:[edit(key)]});
  const values=()=>observer.prepare('SELECT v FROM t ORDER BY b').all().map(r=>r.v);
  await run("CREATE TEMP TABLE t(a TEXT,b INT,v TEXT)");
  await assert.rejects(save(pred(1,null)),/temporary object/i);
  await run("DROP TABLE temp.t");
  await assert.rejects(save(pred(1,null)),/multiple rows/i);
  await assert.rejects(save(pred(2,'z').slice(1)),/complete row/i);
  assert.deepEqual(values(),[null,null,'z']);
  observer.exec("DELETE FROM t WHERE rowid=1; CREATE UNIQUE INDEX ux ON t(a,b) WHERE b=2; CREATE UNIQUE INDEX expr ON t(a,lower(b))");
  await assert.rejects(save(pred(2,'z'),['a','b']),/key changed/i);
  await assert.rejects(save(pred(2,'z'),['a']),/key changed/i);
  observer.exec("CREATE UNIQUE INDEX all_rows ON t(a,b); UPDATE t SET a='P' WHERE b=2");
  await assert.rejects(save(pred(2,'z'),['a','b']),/match exactly/i);
  assert.equal(await save(pred(1,null),['a','b']),1);
  assert.deepEqual(values(),['new','z']);
  await db.setManual(source.id,true);
  await run("UPDATE t SET v='pending' WHERE b=2");
  await assert.rejects(save(pred(1,'new')),/auto-commit/i);
  await db.transaction(source.id,false);
  await db.setManual(source.id,false);
  await run('BEGIN');
  await run("UPDATE t SET v='pending' WHERE b=2");
  await assert.rejects(save(pred(1,'new')),/transaction/i);
  await run('ROLLBACK');
  assert.deepEqual(values(),['new','z']);
  await db.disconnect(source.id);
  const ro={...source,readOnly:true};
  await db.saveSource(ro);
  await db.connect(ro);
  await assert.rejects(save(pred(1,'new')),/read.only/i);
  assert.deepEqual(values(),['new','z']);
});
