const assert=require('node:assert/strict');
const {test}=require('node:test');
const {once}=require('node:events');
const {execFileSync}=require('node:child_process');
const {mkdtemp,readFile,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {Sidecar,RpcFrameGuard}=require('../dist/sidecar.js');
const {sliceGrid,cellDetail,csvRow,snapshotWeight}=require('../dist/result-model.js');
const sample={
  columns:[{name:'field',typeName:'TEXT'}],rows:[['first'],['long value text'],[null]],hasMore:true,elapsedMs:1,truncated:1,
  cutCells:[{row:1,column:0,length:90}]
};

test('result paging, long-value view, explicit truncation, and safe CSV are snapshot-only',()=>{
  assert.deepEqual(sliceGrid(sample,0,1,4).rows,[[{value:'firs',expand:true}]]);
  assert.deepEqual(sliceGrid(sample,1,1,4).rows,[[{value:'long',expand:true}]]);
  assert.equal(sliceGrid(sample,9,1).offset,2);
  assert.deepEqual(cellDetail(sample,1,0),{value:'long value text',label:'field',cut:90});
  assert.deepEqual(cellDetail(sample,2,0),{value:null,label:'field',cut:undefined});
  assert.throws(()=>cellDetail(sample,3,0),/not in/);
  assert.equal(csvRow(['a"b',' =1+1',null,'x\ny']),"\"a\"\"b\",\"' =1+1\",,\"x\ny\"\r\n");
  assert.ok(snapshotWeight([{kind:'rows',sql:'select',grid:sample}])>0);
});

test('transport guard accepts split frames and rejects oversized lengths before reading a body',async()=>{
  const guard=new RpcFrameGuard(128),data=[];
  guard.on('data',c=>data.push(c));
  const frame=Buffer.from('Content-Length: 3\r\n\r\nabcContent-Length: 2\r\n\r\né');
  for(let i=0;i<frame.length;i+=3)guard.write(frame.subarray(i,i+3));
  guard.end();
  await once(guard,'end');
  assert.deepEqual(Buffer.concat(data),frame);
  const denied=new RpcFrameGuard(128);
  const error=once(denied,'error');
  denied.end('Content-Length: 999\r\n\r\n');
  assert.match((await error)[0].message,/safe size limit/);
});

test('native .NET 11 server captures SQL only once, reports both row and cell caps, and exposes stored history', {skip:!process.env.VSCODE_DB_SERVER_BINARY,timeout:25_000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'vscode-db-result-test-'));
  const file=join(dir,'fixture.sqlite');
  execFileSync('sqlite3',[file,'CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1),(2),(3),(4),(5);']);
  const engine=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(dir,'state')});
  const source={id:'snapshot-sqlite',name:'Snapshot fixture',driver:'sqlite',file,readOnly:false};
  const text="UPDATE items SET id=id+10; SELECT id, printf('%0600d',id) AS long_text FROM items ORDER BY id;";
  try{
    await engine.saveSource(source);
    await engine.connect(source);
    const results=await engine.query({id:source.id,text,from:0,to:text.length,maxRows:1,capture:{rows:3,cellUnits:512}});
    assert.equal(results[0].kind,'affected');
    const grid=results[1].grid;
    assert.equal(grid.rows.length,3);
    assert.equal(grid.hasMore,true);
    assert.equal(grid.cutCells[0].length,600);
    assert.equal(sliceGrid(grid,1,1).rows[0][0].value,'12');
    assert.equal(cellDetail(grid,1,1).value.length,512);
    assert.equal(execFileSync('sqlite3',[file,'SELECT MIN(id) FROM items;'],{encoding:'utf8'}).trim(),'11');
    let history=[];
    for(let i=0;i<30&&history.length<2;i++){history=await engine.history(source.id);if(history.length<2)await new Promise(r=>setTimeout(r,30));}
    assert.ok(history.some(entry=>entry.text.startsWith('SELECT id')));
    assert.ok(history.some(entry=>entry.text.startsWith('UPDATE items')));
  }finally{
    await engine.stop();
    await rm(dir,{recursive:true,force:true});
  }
});

function loadResultModule(file,fake){
  const {buildSync}=require('esbuild');
  const {resolve}=require('node:path');
  const code=buildSync({
    entryPoints:[resolve(__dirname,'../src',file)],bundle:true,platform:'node',format:'cjs',
    external:['vscode'],write:false
  }).outputFiles[0].text;
  const mod={exports:{}};
  new Function('module','exports','require',code)(mod,mod.exports,name=>name==='vscode'?fake:require(name));
  return mod.exports;
}

function workbenchFixture(fixture){
  const panels=[],toasts=[],clipboard=[];
  const uri=(fsPath)=>({scheme:'file',fsPath,toString:()=>fsPath});
  let provider;
  const fake={
    Uri:{file:uri,joinPath:(base,file)=>uri(join(base.fsPath,file))},
    ProgressLocation:{Notification:15},
    env:{clipboard:{async writeText(text){clipboard.push(text);}}},
    window:{
      registerWebviewViewProvider(id,value){
        assert.equal(id,'vscode-db.results');
        provider=value;
        return {dispose(){}};
      },
      async showWarningMessage(_text,_opts,yes){return yes;},
      async showSaveDialog(){return uri(join(fixture,'test.csv'));},
      async withProgress(_opts,fn){return fn({},{isCancellationRequested:false});},
      showInformationMessage(message){toasts.push(message);}
    },
    commands:{
      async executeCommand(command,options){
        assert.equal(command,'vscode-db.results.focus');
        assert.equal(options.preserveFocus,true);
        let received,disposer;
        const messages=[];
        const panel={messages,show(preserveFocus){assert.equal(preserveFocus,true);},dispose(){disposer?.();},onDidDispose(fn){disposer=fn;return {dispose(){}};},send:x=>received?.(x),
          webview:{cspSource:'fake:',asWebviewUri:x=>x,onDidReceiveMessage(fn){received=fn;return {dispose(){}};},async postMessage(x){messages.push(x);return true;}}};
        panels.push(panel);
        provider.resolveWebviewView(panel);
        await panel.send({kind:'ready'});
      },
    }
  };
  const {ResultWorkbench}=loadResultModule('results.ts',fake);
  const view=new ResultWorkbench({extensionUri:uri(fixture)});
  const getState=panel=>panel.messages.filter(x=>x.kind==='state').at(-1);
  const until=async fn=>{for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setTimeout(r,10));}assert.fail('Workbench did not update');};
  return {view,panels,toasts,clipboard,getState,until};
}

test('JSON preview adds indentation without changing source tokens',()=>{
  const {formatJsonPreview}=loadResultModule('webview/json-preview.ts');
  const input=String.raw`{"id":9007199254740993,"id":-0,"items":[{"escaped":"a\"b\n"},true,null,{},[]],"n":1e+30}`;
  const lines=formatJsonPreview(input);
  const text=lines.map(line=>line.map(token=>token.text).join('')).join('\n');
  assert.equal(text,[
    '{','  "id": 9007199254740993,','  "id": -0,','  "items": [','    {',
    String.raw`      "escaped": "a\"b\n"`,'    },','    true,','    null,','    {},','    []','  ],','  "n": 1e+30','}'
  ].join('\n'));
  assert.equal(lines.flat().find(token=>token.text==='"id"').kind,'key');
  assert.equal(formatJsonPreview('{"id":'),undefined);
  assert.equal(formatJsonPreview('plain text'),undefined);
});

test('result workspace isolates documents, preserves pinned runs, and exports the selected snapshot',async()=>{
  const fixture=await mkdtemp(join(tmpdir(),'vscode-db-workbench-'));
  const {view,panels,toasts,clipboard,getState,until}=workbenchFixture(fixture);
  const outcome=(text)=>[{kind:'rows',sql:'SELECT field FROM app.fixture',grid:{...sample,rows:[[text],['second']],hasMore:false,truncated:0,cutCells:[]}}];
  try{
    const captured=outcome('first-A');
    captured[0].grid.cutCells=[{row:0,column:0,length:90}];
    captured[0].grid.truncated=1;
    await view.show('a','same.sql','one',captured,1,'mysql');
    const first=panels[0],id=getState(first).runId;
    first.send({kind:'pin',runId:id});
    await until(()=>getState(first).runs[0].pinned);
    await view.show('b','same.sql','two',outcome('first-B'),1);
    const other=getState(first).runId;
    assert.equal(getState(first).detail.rows[0][0].value,'first-B');
    await view.show('a','same.sql','one',outcome('new-A'),1);
    assert.equal(panels.length,1);
    assert.equal(getState(first).documents.length,2);
    await first.send({kind:'document',id:other});
    assert.equal(getState(first).detail.rows[0][0].value,'first-B');
    await first.send({kind:'close',runId:other});
    assert.equal(getState(first).documents.length,1);
    assert.deepEqual(getState(first).runs.map(x=>x.id).slice(1),[id]);
    first.send({kind:'run',id});
    await until(()=>getState(first).runId===id);
    assert.equal(getState(first).detail.rows[0][0].value,'first-A');
    const copyInsert={kind:'copy',runId:id,statement:0,format:'insert'};
    first.send(copyInsert);
    await until(()=>first.messages.some(message=>message.kind==='error'&&/truncated values/.test(message.message)));
    assert.deepEqual(clipboard,[]);
    first.send({kind:'page',runId:id,statement:0,direction:'next'});
    await until(()=>getState(first).detail.index===1);
    assert.equal(getState(first).detail.rows[0][0].value,'second');
    first.send(copyInsert);
    await until(()=>toasts.length===1);
    assert.deepEqual(clipboard,["INSERT INTO `app`.`fixture` (`field`) VALUES ('second');"]);
    first.send({kind:'csv',runId:id,statement:0,scope:'capture'});
    await until(()=>toasts.length===2);
    assert.equal(await readFile(join(fixture,'test.csv'),'utf8'),'"field"\r\n"first-A"\r\n"second"\r\n');
  }finally{
    view.dispose();await rm(fixture,{recursive:true,force:true});
  }
});

test('SELECT edit targets require direct projections from one base table',()=>{
  const {resultSelect}=loadResultModule('result-edit.ts');
  assert.ok(resultSelect('SELECT p.id AS row_id, p.name FROM app.people AS p WHERE p.id > 0 ORDER BY p.id LIMIT 10;','mysql'));
  assert.ok(resultSelect('SELECT p.* FROM main."person records" p','sqlite'));
  for(const sql of [
    'WITH c AS (SELECT * FROM people) SELECT * FROM c',
    'SELECT a.id, b.name FROM people a JOIN other b ON a.id=b.id',
    'SELECT id, name FROM people, other',
    'SELECT id AS name, name FROM people UNION SELECT id, name FROM other',
    'SELECT id, max(name) AS name FROM people GROUP BY id',
    'SELECT id, name FROM (SELECT * FROM people) p',
    'SELECT DISTINCT id, name FROM people',
    'SELECT id, name FROM people /*! UNION SELECT id, name FROM other */',
    'SELECT id, name FROM people; SELECT id, name FROM other'
  ])assert.equal(resultSelect(sql,'mysql'),undefined,sql);
});

test('SELECT edits persist by the original composite primary key and keep stale edits staged',
  {skip:!process.env.VSCODE_DB_SERVER_BINARY,timeout:15_000},async()=>{
    const fixture=await mkdtemp(join(tmpdir(),'vscode-db-result-edits-'));
    const {view,panels,getState,until}=workbenchFixture(fixture);
    const file=join(fixture,'data.sqlite');
    const db=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(fixture,'state')});
    const source={id:'result-edit',name:'Result edit fixture',driver:'sqlite',file,readOnly:false};
    const query=text=>db.query({id:source.id,text,from:0,to:text.length,maxRows:2,capture:{rows:20,cellUnits:512}});
    const sql='SELECT p.id AS row_id, p.tenant, p.name FROM people p ORDER BY p.tenant';
    try{
      execFileSync('sqlite3',[file,`
        CREATE TABLE people (id INTEGER, tenant INTEGER, name TEXT, PRIMARY KEY(id, tenant));
        INSERT INTO people VALUES (9007199254740993, 1, 'first'), (9007199254740993, 2, 'second');
      `]);
      await db.saveSource(source);
      await db.connect(source);
      const outcomes=await query(sql);
      const editing={db,source,revision:db.revision,beforeWrite(){},refresh:async text=>(await query(text))[0].grid,onSaved(){}};
      await view.show('edit','edit.sql',source.name,outcomes,1,'sqlite',editing);
      const [panel]=panels;
      const runId=getState(panel).runId;
      const send=(kind,payload={})=>panel.send({kind,runId,statement:0,...payload});
      assert.equal(getState(panel).detail.editable,true);
      send('page',{direction:'next'});
      await until(()=>getState(panel).detail.index===1);
      send('edit');
      await until(()=>getState(panel).detail.edit);
      const firstEdit=getState(panel).detail.edit;
      assert.deepEqual(firstEdit.cells,[[false,false,'second']]);
      send('saveEdits',{editId:firstEdit.id,changes:[{row:0,column:0,value:'1'}]});
      await until(()=>panel.messages.some(message=>message.kind==='error'&&/unsupported for result editing/.test(message.message)));
      send('saveEdits',{editId:firstEdit.id,changes:[{row:0,column:2,value:"O'Reilly"}]});
      await until(()=>getState(panel).detail.rows[0]?.[2].value==="O'Reilly"&&!getState(panel).busy);
      assert.deepEqual((await query(sql))[0].grid.rows,[['9007199254740993','1','first'],['9007199254740993','2',"O'Reilly"]]);
      assert.equal(getState(panel).detail.edit,undefined);

      send('edit');
      await until(()=>getState(panel).detail.edit);
      const secondEdit=getState(panel).detail.edit;
      execFileSync('sqlite3',[file,"UPDATE people SET name='concurrent' WHERE tenant=2"]);
      send('saveEdits',{editId:secondEdit.id,changes:[{row:0,column:2,value:null}]});
      await until(()=>panel.messages.some(message=>message.kind==='error'&&/changed 0/.test(message.message)));
      assert.equal(getState(panel).detail.edit.id,secondEdit.id);
      assert.equal((await query(sql))[0].grid.rows[1][2],'concurrent');
      send('discardEdits',{editId:secondEdit.id});
      await until(()=>!getState(panel).detail.edit);

      const missingKey=await query('SELECT id, name FROM people');
      await view.show('edit','edit.sql',source.name,missingKey,2,'sqlite',editing);
      panel.send({kind:'edit',runId:getState(panel).runId,statement:0});
      await until(()=>panel.messages.some(message=>message.kind==='error'&&/every supported primary key/.test(message.message)));
      assert.equal(getState(panel).detail.edit,undefined);
    }finally{
      view.dispose();
      await db.stop();
      await rm(fixture,{recursive:true,force:true});
    }
  }
);

test('SQL Results validates JSON and submits updates, deletes and inserts in one transaction',
  {skip:!process.env.VSCODE_DB_SERVER_BINARY,timeout:15_000},async()=>{
    const fixture=await mkdtemp(join(tmpdir(),'vscode-db-result-rows-'));
    const {view,panels,getState}=workbenchFixture(fixture);
    const file=join(fixture,'data.sqlite');
    const db=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(fixture,'state')});
    const source={id:'json-edit',name:'Result rows',driver:'sqlite',file,readOnly:false};
    const sql='SELECT id, payload, note FROM items ORDER BY id';
    const query=()=>db.query({id:source.id,text:sql,from:0,to:sql.length,maxRows:10,capture:{rows:10,cellUnits:512}});
    try{
      execFileSync('sqlite3',[file,`
        CREATE TABLE items (id INTEGER PRIMARY KEY, payload JSON, note TEXT DEFAULT 'new');
        INSERT INTO items VALUES (1, '{}', 'first'), (2, '[]', 'second');
      `]);
      await db.saveSource(source);
      await db.connect(source);
      await view.show('items','items.sql',source.name,await query(),1,'sqlite',{
        db,source,revision:db.revision,beforeWrite(){},refresh:async()=>(await query())[0].grid,onSaved(){}
      });
      const [panel]=panels;
      const runId=getState(panel).runId;
      const send=(kind,payload={})=>panel.send({kind,runId,statement:0,...payload});
      await send('page',{size:25});
      await send('edit');
      const edit=getState(panel).detail.edit;
      assert.deepEqual(edit.cells,[[false,'{}','first'],[false,'[]','second']]);
      await send('saveEdits',{editId:edit.id,changes:[{row:0,column:1,value:'{'}],deleted:[1]});
      assert.equal(panel.messages.at(-1).kind,'error');
      assert.equal(getState(panel).detail.edit.id,edit.id);
      assert.equal((await query())[0].grid.rows.length,2);
      const changes=[
        {row:0,column:1,value:'{"n":9007199254740993}'},{row:0,column:2,value:null},
        {row:2,column:0,value:'3'},{row:2,column:1,value:'[true]'}
      ];
      await send('saveEdits',{editId:edit.id,changes,deleted:[1]});
      assert.match(panel.messages.at(-1).message,/Invalid inserted result cell/);
      await send('saveEdits',{editId:edit.id,changes,deleted:[1],added:[2]});
      assert.equal(getState(panel).detail.edit,undefined,JSON.stringify(panel.messages.at(-1)));
      assert.deepEqual((await query())[0].grid.rows,[['1','{"n":9007199254740993}',null],['3','[true]','new']]);
      execFileSync('sqlite3',[file,'DELETE FROM items']);
      await send('refresh');
      assert.equal(getState(panel).detail.total,0);
      await send('edit');
      const empty=getState(panel).detail.edit;
      await send('saveEdits',{editId:empty.id,added:[0],changes:[{row:0,column:1,value:'{}'}]});
      assert.deepEqual((await query())[0].grid.rows,[['1','{}','new']]);
    }finally{
      view.dispose();
      await db.stop();
      await rm(fixture,{recursive:true,force:true});
    }
  }
);

test('Output tracks each execution and only pinned result tabs survive the next query',async()=>{
  const {view,panels,getState}=workbenchFixture(tmpdir());
  const rows=sql=>({kind:'rows',sql,grid:sample});
  let opened=0;
  try{
    await view.show('client','console.sql','test',[
      {kind:'affected',sql:'UPDATE items SET amount=1',count:3,elapsedMs:1},
      rows('SELECT a FROM items'),rows('SELECT b FROM items'),
      {kind:'error',sql:'SELECT missing',message:'Unknown column'}
    ],25,'sqlite',undefined,async()=>{opened++;});
    const panel=panels[0];
    const state=()=>getState(panel);
    const runId=state().runId;
    const send=(kind,payload={})=>panel.send({kind,runId:state().runId,...payload});
    assert.equal(state().statement,1);
    assert.deepEqual(state().tabs.map(t=>t.statement),[1,2]);
    assert.equal(state().output.length,4);
    assert.ok(state().output[3].failed);
    await send('openEditor');
    assert.equal(opened,1);
    await send('tab',{action:'rename',id:runId,index:2,name:'History'});
    await send('tab',{action:'pin',id:runId,index:2});
    await view.show('client','console.sql','test',[rows('SELECT c FROM items')]);
    assert.equal(state().tabs.length,2);
    assert.equal(state().tabs[1].name,'History');
    assert.equal(state().output.length,5);
    await send('run',{id:runId,statement:2});
    assert.equal(state().sql,'SELECT b FROM items');
    await send('tab',{action:'others',id:runId,index:2});
    assert.equal(state().tabs.length,1);
    await send('tab',{action:'close',id:runId,index:2});
    assert.equal(state().tabs.length,0);
    assert.equal(state().output.length,5);
    await send('clearOutput');
    assert.deepEqual(state().output,[]);
  }finally{view.dispose();}
});

test('Result extractors keep display order and full values, including long text and NULL',async()=>{
  const {view,panels,getState,clipboard}=workbenchFixture(tmpdir());
  const long='🌐'.repeat(200);
  const grid={...sample,rows:[[long],[null],['third']],cutCells:[],truncated:0,hasMore:false};
  try{
    await view.show('doc','console.sql','test',[{kind:'rows',sql:'SELECT field FROM items',grid}],100,'sqlite');
    const panel=panels[0];
    const send=(kind,payload)=>panel.send({kind,runId:getState(panel).runId,statement:0,...payload});
    await send('copySelection',{format:'tsv',columns:[0],rows:[2,0]});
    assert.equal(clipboard.at(-1),'third\n'+long);
    await send('extract',{action:'copy',format:'json',scope:'page',rows:[2,1,0]});
    assert.deepEqual(JSON.parse(clipboard.at(-1)),[{field:'third'},{field:null},{field:long}]);
    await send('extract',{action:'preview',format:'where',scope:'selection',rows:[1],request:123});
    assert.deepEqual(panel.messages.at(-1),{kind:'preview',request:123,text:'WHERE ("field" IS NULL)',count:1});
    await send('extract',{action:'copy',format:'tsv',scope:'page',rows:[3]});
    assert.equal(panel.messages.at(-1).kind,'error');
    assert.equal(clipboard.length,2);
  }finally{view.dispose();}
});

test('Result export keeps numeric digits and transposes headers, row numbers and NULL values',()=>{
  const {extractResult}=loadResultModule('result-extract.ts');
  const grid={
    columns:[{name:'id',typeName:'bigint'},{name:'code',typeName:'text'}],
    rows:[['9007199254740993','001'],['2',null]]
  };
  const target={dialect:'sqlite',table:'items'};
  const layout={header:true,rowHeader:true,transpose:true};
  const json=extractResult(grid,'json',target,layout);
  assert.match(json,/"id": 9007199254740993/);
  assert.match(json,/"code": "001"/);
  assert.equal(extractResult(grid,'tsv',target,layout),'#\t1\t2\nid\t9007199254740993\t2\ncode\t001\t');
  assert.throws(()=>extractResult({...grid,columns:[grid.columns[0],grid.columns[0]]},'json',target,layout),/distinct column aliases/);
});

test('MySQL result selection uses complete keys or all originals, never the first displayed column',async()=>{
  const {resultSelect,resultEditTarget,resultEditCells,resultUpdates}=loadResultModule('result-edit.ts');
  const {decodeTableDetails}=loadResultModule('sidecar.ts');
  const sql="select * from livebos.txtdm where FLDM like '%account_opening_type%';";
  const columns=['FLDM','FLMC','IBM','CBM','NOTE','FLAG','TYPE','CATEGORY'].map(name=>({
    name,dataType:name==='FLAG'?'tinyint(1)':'varchar(128)',nullable:true,primaryKey:false,default:null,comment:null
  }));
  const raw={columns,engine:'InnoDB',indexes:[],comment:null,foreignKeys:[]};
  const source={id:'mysql-fixture',driver:'mysql'};
  const db={tables:async()=>[{name:'txtdm',kind:'table'}],tableDetails:async()=>decodeTableDetails(raw)};
  const grid={columns,rows:['1','2'].map(id=>['account_opening_type','same',id,'code',null,'1','type','group']),cutCells:[]};
  const select=(text=sql,out=grid)=>resultEditTarget({source,db},resultSelect(text,'mysql'),out);
  assert.equal(resultSelect('SELECT count(*) FROM livebos.txtdm','mysql'),undefined);
  assert.equal(resultSelect('SELECT * FROM livebos.txtdm JOIN other USING (FLDM)','mysql'),undefined);
  const data={...grid,...await select(),offset:0};
  const cells=()=>resultEditCells(data,grid,'mysql').cells;
  const [edit]=resultUpdates(data,cells(),[{row:1,column:4,value:"it's new"}],'mysql');
  assert.deepEqual(edit.key.map(k=>k.value),grid.rows[1]);
  assert.ok(data.columns.every(c=>c.resultKey==='original'));
  grid.cutCells=[{row:1,column:7,length:800}];
  assert.ok(cells()[1].every(x=>x===false));
  grid.cutCells=[];
  grid.rows.push(grid.rows[1]);
  assert.ok(cells()[1].every(x=>x===false));
  grid.rows.pop();
  raw.engine='MyISAM';
  await assert.rejects(select(),/InnoDB/);
  raw.engine='InnoDB';
  const index={name:'u',unique:true,key:'unique',columns:['FLDM','IBM']};
  raw.indexes=[index];
  const keys=async()=> (await select()).columns.filter(c=>c.resultKey==='key').map(c=>c.name);
  assert.deepEqual(await keys(),['FLDM','IBM']);
  index.incomplete=true;
  assert.deepEqual(await keys(),[]);
  index.incomplete=false;
  index.columns=['NOTE'];
  assert.deepEqual(await keys(),[]);
  index.columns=['IBM'];
  assert.deepEqual(await keys(),['IBM']);
  columns[0].primaryKey=columns[2].primaryKey=true;
  assert.deepEqual(await keys(),['FLDM','IBM']);
  raw.indexes=[];
  await assert.rejects(select('select FLDM from livebos.txtdm',{columns:[columns[0]],rows:[['a']]}),/every supported primary key/);
  columns[0].dataType='blob';
  await assert.rejects(select(),/primary key contains a type/);
  columns[0].primaryKey=columns[2].primaryKey=false;
  await assert.rejects(select(),/Cannot safely match/);
});

test('keyless SQL Results save only the original SQLite row and retain stale drafts',
  {skip:!process.env.VSCODE_DB_SERVER_BINARY,timeout:15_000},async()=>{
    const dir=await mkdtemp(join(tmpdir(),'result-original-'));
    const file=join(dir,'test.sqlite');
    const {view,panels,getState}=workbenchFixture(dir);
    const db=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(dir,'storage')});
    const source={id:'test',name:'Fixture',driver:'sqlite',file,readOnly:false};
    const exec=sql=>execFileSync('sqlite3',[file,sql],{encoding:'utf8'}).trim();
    const sql="select * from main.txtdm where FLDM like '%account_opening_type%';";
    const query=text=>db.query({id:source.id,text,from:0,to:text.length,maxRows:10,capture:{rows:10,cellUnits:512}});
    try{
      exec("CREATE TABLE txtdm(FLDM TEXT, IBM INT, NOTE TEXT, \"a\"\"b\" TEXT);"+
        "INSERT INTO txtdm VALUES('account_opening_type',1,NULL,'a'),('account_opening_type',2,NULL,'a');");
      await db.saveSource(source);
      await db.connect(source);
      const show=async text=>view.show('file','test.sql',source.name,await query(text),10,'sqlite',
        {db,source,revision:db.revision,beforeWrite(){},refresh:async s=>(await query(s))[0].grid,onSaved(){}});
      await show(sql);
      const [panel]=panels;
      const send=(kind,payload)=>panel.send({kind,runId:getState(panel).runId,statement:0,...payload});
      const current=()=>getState(panel).detail.edit;
      await send('edit');
      assert.equal(current().cells[1][2],null);
      assert.deepEqual(current().deletable,[false,false]);
      await send('saveEdits',{editId:current().id,changes:[{row:1,column:2,value:"x'y"},{row:1,column:3,value:'b'}]});
      assert.equal(current(),undefined,JSON.stringify(panel.messages.at(-1)));
      const rows=()=>exec('SELECT IBM,NOTE,"a""b" FROM txtdm ORDER BY IBM');
      assert.equal(rows(),"1||a\n2|x'y|b");
      await send('edit');
      const draft=current().id;
      exec("UPDATE txtdm SET NOTE='concurrent' WHERE IBM=2");
      await send('saveEdits',{editId:draft,changes:[{row:0,column:3,value:'new'},{row:1,column:3,value:'new'}]});
      assert.equal(current().id,draft);
      assert.match(panel.messages.at(-1).message,/changed 0/);
      assert.equal(rows(),"1||a\n2|concurrent|b");
      await send('discardEdits',{editId:draft});
      exec("UPDATE txtdm SET NOTE=printf('%0600d',1) WHERE IBM=2");
      await show(sql);
      await send('edit');
      assert.ok(current().cells[1].every(x=>x===false));
      assert.match(current().reasons[1],/truncated/);
      await send('discardEdits',{editId:current().id});
      await show('SELECT count(*) FROM txtdm');
      assert.equal(getState(panel).detail.editable,false);
    }finally{
      view.dispose();
      await db.stop();
      await rm(dir,{recursive:true,force:true});
    }
  });
