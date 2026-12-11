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

test('official sidecar captures SQL only once, reports both row and cell caps, and exposes stored history', {skip:!process.env.OPENIDEA_SERVER_BINARY,timeout:25_000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'vscode-db-result-test-'));
  const file=join(dir,'fixture.sqlite');
  execFileSync('sqlite3',[file,'CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1),(2),(3),(4),(5);']);
  const engine=new Sidecar({binary:process.env.OPENIDEA_SERVER_BINARY,storage:join(dir,'state')});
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
  const fake={
    Uri:{file:uri,joinPath:(base,file)=>uri(join(base.fsPath,file))},
    ViewColumn:{Beside:-2},ProgressLocation:{Notification:15},
    env:{clipboard:{async writeText(text){clipboard.push(text);}}},
    window:{
      createWebviewPanel(_type,label){
        let received,disposer;
        const messages=[];
        const panel={label,messages,reveal(){},dispose(){disposer?.();},onDidDispose(fn){disposer=fn;return {dispose(){}};},send:x=>received?.(x),
          webview:{cspSource:'fake:',asWebviewUri:x=>x,onDidReceiveMessage(fn){received=fn;return {dispose(){}};},async postMessage(x){messages.push(x);return true;}}};
        panels.push(panel);return panel;
      },
      async showWarningMessage(_text,_opts,yes){return yes;},
      async showSaveDialog(){return uri(join(fixture,'test.csv'));},
      async withProgress(_opts,fn){return fn({},{isCancellationRequested:false});},
      showInformationMessage(message){toasts.push(message);}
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
    view.show('a','same.sql','one',captured,1,'mysql');
    const first=panels[0],id=getState(first).runId;
    first.send({kind:'pin',runId:id});
    await until(()=>getState(first).runs[0].pinned);
    view.show('b','same.sql','two',outcome('first-B'),1);
    view.show('a','same.sql','one',outcome('new-A'),1);
    assert.equal(panels.length,2);
    assert.equal(getState(panels[1]).detail.rows[0][0].value,'first-B');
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
  {skip:!process.env.OPENIDEA_SERVER_BINARY,timeout:15_000},async()=>{
    const fixture=await mkdtemp(join(tmpdir(),'vscode-db-result-edits-'));
    const {view,panels,getState,until}=workbenchFixture(fixture);
    const file=join(fixture,'data.sqlite');
    const db=new Sidecar({binary:process.env.OPENIDEA_SERVER_BINARY,storage:join(fixture,'state')});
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
      view.show('edit','edit.sql',source.name,outcomes,1,'sqlite',editing);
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
      view.show('edit','edit.sql',source.name,missingKey,2,'sqlite',editing);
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
