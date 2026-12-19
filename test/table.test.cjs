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
  }finally{db.dispose();await new Promise(r=>setTimeout(r,100));await rm(folder,{recursive:true,force:true});}
});
