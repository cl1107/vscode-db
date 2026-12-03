const assert=require('node:assert/strict');
const {test}=require('node:test');
const {once}=require('node:events');
const {execFileSync}=require('node:child_process');
const {mkdtemp,rm}=require('node:fs/promises');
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

test('result workspace isolates documents, preserves pinned runs, and exports the selected snapshot',async()=>{
  const fixture=await mkdtemp(join(tmpdir(),'vscode-db-workbench-'));
  const {readFile}=require('node:fs/promises');
  const {buildSync}=require('esbuild');
  const {resolve}=require('node:path');
  const code=buildSync({
    entryPoints:[resolve(__dirname,'../src/results.ts')],bundle:true,platform:'node',format:'cjs',
    external:['vscode'],write:false
  }).outputFiles[0].text;
  const panels=[],toasts=[];
  const uri=(fsPath)=>({scheme:'file',fsPath,toString:()=>fsPath});
  const fake={
    Uri:{file:uri,joinPath:(base,file)=>uri(join(base.fsPath,file))},
    ViewColumn:{Beside:-2},ProgressLocation:{Notification:15},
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
  const mod={exports:{}};
  new Function('module','exports','require',code)(mod,mod.exports,name=>name==='vscode'?fake:require(name));
  const view=new mod.exports.ResultWorkbench({extensionUri:uri(fixture)});
  const getState=panel=>panel.messages.filter(x=>x.kind==='state').at(-1);
  const until=async fn=>{for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setTimeout(r,10));}assert.fail('Workbench did not update');};
  const outcome=(text)=>[{kind:'rows',sql:'SELECT fixture',grid:{...sample,rows:[[text],['second']],hasMore:false,truncated:0,cutCells:[]}}];
  try{
    view.show('a','same.sql','one',outcome('first-A'),1);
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
    first.send({kind:'page',runId:id,statement:0,direction:'next'});
    await until(()=>getState(first).detail.index===1);
    assert.equal(getState(first).detail.rows[0][0].value,'second');
    first.send({kind:'csv',runId:id,statement:0,scope:'capture'});
    await until(()=>toasts.length===1);
    assert.equal(await readFile(join(fixture,'test.csv'),'utf8'),'"field"\r\n"first-A"\r\n"second"\r\n');
  }finally{
    view.dispose();await rm(fixture,{recursive:true,force:true});
  }
});
