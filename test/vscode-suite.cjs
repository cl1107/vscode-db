const assert=require('node:assert/strict');
const vscode=require('vscode');
const {execFileSync}=require('node:child_process');
const {mkdtemp,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
exports.run=async()=>{
  const dir=await mkdtemp(join(tmpdir(),'vscode-db-vscode-fixture-'));
  const config=vscode.workspace.getConfiguration('vscode-db');
  let db;
  try{
    await config.update('serverPath',process.env.OPENIDEA_SERVER_BINARY,vscode.ConfigurationTarget.Global);
    const ext=vscode.extensions.getExtension('cl1107.vscode-db');
    assert.ok(ext);
    const api=await ext.activate();
    assert.equal(await vscode.commands.executeCommand('vscode-db.check'),true);
    db=api.engine();
    const file=join(dir,'data.sqlite');
    execFileSync('sqlite3',[file,'CREATE TABLE test_rows (value INTEGER); INSERT INTO test_rows VALUES(9007199254740993);']);
    const source={id:'host-fixture',name:'VS Code fixture',driver:'sqlite',file,readOnly:true};
    await db.saveSource(source);
    const [root]=await api.provider.getChildren();
    assert.equal(api.provider.getTreeItem(root).label,'VS Code fixture');
    const [schema]=(await api.provider.getChildren(root)).filter(x=>x.schema==='main');
    const [table]=(await api.provider.getChildren(schema)).filter(x=>x.table==='test_rows');
    assert.equal((await api.provider.getChildren(table))[0].name,'value');
    const text='SELECT value, NULL FROM test_rows;';
    const data=await db.query({id:source.id,text,from:0,to:text.length,maxRows:20});
    assert.deepEqual(data[0].grid.rows,[['9007199254740993',null]]);
    api.showResults(source.name,data);
    const hasResults=()=>vscode.window.tabGroups.all.some(g=>g.tabs.some(t=>t.label==='SQL Results'&&t.input instanceof vscode.TabInputWebview));
    const deadline=Date.now()+5000;
    while(!hasResults()&&Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,50));
    assert.ok(hasResults(),'Results Webview tab did not open.');
    console.log('Extension Development Host: sidecar command, Connections tree, real SQLite and results Webview passed.');
  }finally{
    db?.dispose();
    await rm(dir,{recursive:true,force:true});
  }
};
