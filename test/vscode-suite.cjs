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
    execFileSync('sqlite3',[file,'CREATE TABLE test_rows (value INTEGER PRIMARY KEY); INSERT INTO test_rows VALUES(9007199254740993);']);
    const source={id:'host-fixture',name:'VS Code fixture',driver:'sqlite',file,readOnly:true};
    await db.saveSource(source);
    const [root]=await api.provider.getChildren();
    assert.equal(api.provider.getTreeItem(root).label,'VS Code fixture');
    const other={...source,id:'other',name:'Other workspace'};
    await db.saveSource(other);
    await vscode.commands.executeCommand('vscode-db.linkConnections',root);
    await vscode.commands.executeCommand('vscode-db.setWorkspaceDefault',root);
    assert.deepEqual((await api.provider.getChildren()).map(node=>node.source.id),[source.id]);
    assert.match(api.provider.getTreeItem(root).description,/Default/);
    assert.equal((await db.sources()).length,2);
    const revision=db.revision;
    assert.equal(await vscode.commands.executeCommand('vscode-db.testConnection',root),true);
    assert.equal(db.revision,revision,'Testing a connection must not reset the editing sidecar');
    const [schema]=(await api.provider.getChildren(root)).filter(x=>x.schema==='main');
    const [table]=(await api.provider.getChildren(schema)).filter(x=>x.table==='test_rows');
    assert.equal((await api.provider.getChildren(table))[0].name,'value');
    await vscode.commands.executeCommand('vscode-db.edit',root);
    const findWebview=label=>vscode.window.tabGroups.all.flatMap(g=>g.tabs).find(t=>t.label===label&&t.input instanceof vscode.TabInputWebview);
    const findSoon=async label=>{
      for(let i=0;i<100;i++){
        const hit=findWebview(label);if(hit)return hit;
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      throw new Error('Expected VS Code Webview: '+label);
    };
    await vscode.window.tabGroups.close(await findSoon('Edit Connection'));
    await vscode.commands.executeCommand('vscode-db.newConsole',schema);
    const consoleEditor=vscode.window.activeTextEditor;
    assert.equal(consoleEditor.document.languageId,'sql');
    assert.equal(api.sql.get(consoleEditor.document).sourceId,source.id);
    assert.equal(api.sql.get(consoleEditor.document).schema,'main');
    const commands=await vscode.commands.getCommands(true);
    assert.ok(commands.includes('vscode-db.switchSchema'),'Expected vscode-db.switchSchema command to be registered');
    const lenses=await vscode.commands.executeCommand('vscode.executeCodeLensProvider',consoleEditor.document.uri);
    assert.ok(lenses.some(l=>l.command?.command==='vscode-db.switchSchema'&&l.command.title.includes('Schema: main')),
      'Expected SQL header CodeLens to expose current schema switcher: '+JSON.stringify(lenses.map(l=>l.command)));
    await api.sql.bindUri(consoleEditor.document.uri,source,undefined);
    const defaultLenses=await vscode.commands.executeCommand('vscode.executeCodeLensProvider',consoleEditor.document.uri);
    assert.ok(defaultLenses.some(l=>l.command?.command==='vscode-db.switchSchema'&&l.command.title.includes('Schema: main (default)')),
      'Expected SQL header CodeLens to reflect default schema after bindUri');
    await api.sql.bindUri(consoleEditor.document.uri,source,'main');
    await consoleEditor.edit(builder=>builder.insert(consoleEditor.selection.active,'SELECT t.val FROM test_rows t;'));
    const at=consoleEditor.document.positionAt(consoleEditor.document.getText().indexOf('t.val')+5);
    const completions=await vscode.commands.executeCommand('vscode.executeCompletionItemProvider',consoleEditor.document.uri,at);
    assert.ok(completions.items.some(item=>item.label==='value'||item.label.label==='value'),
      'Connected schema completion should offer the real table column: '+JSON.stringify(completions.items.map(item=>item.label)));
    consoleEditor.selection=new vscode.Selection(new vscode.Position(2,0),new vscode.Position(2,0));
    await consoleEditor.edit(builder=>builder.replace(consoleEditor.document.lineAt(2).range,'SELECT value,NULL FROM test_rows;'));
    await vscode.commands.executeCommand('vscode-db.query');
    await findSoon(consoleEditor.document.fileName.split(/[\\/]/).at(-1)+' · SQL Results');
    const tableObjects=(await api.provider.getChildren(table)).find(x=>x.kind==='tableObjects');
    assert.ok(tableObjects);
    const constraints=(await api.provider.getChildren(tableObjects)).find(x=>x.label==='Constraints');
    const key=(await api.provider.getChildren(constraints))[0];
    assert.ok(key?.label);
    await vscode.commands.executeCommand('vscode-db.openObject',key);
    assert.equal(vscode.window.activeTextEditor.document.uri.scheme,'vscode-db-definition');
    await vscode.commands.executeCommand('vscode-db.openTable',table);
    await findSoon('test_rows');
    await vscode.commands.executeCommand('vscode-db.tableDdl',table);
    assert.match(vscode.window.activeTextEditor.document.getText(),/CREATE TABLE.*test_rows/i);

    const text='SELECT value, NULL FROM test_rows;';
    const data=await db.query({id:source.id,text,from:0,to:text.length,maxRows:20});
    assert.deepEqual(data[0].grid.rows,[['9007199254740993',null]]);
    api.showResults(source.name,data);
    const hasResults=()=>vscode.window.tabGroups.all.some(g=>g.tabs.some(t=>t.label==='SQL Results'&&t.input instanceof vscode.TabInputWebview));
    const deadline=Date.now()+5000;
    while(!hasResults()&&Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,50));
    assert.ok(hasResults(),'Results Webview tab did not open.');
    await vscode.commands.executeCommand('vscode-db.newConsole');
    const created=vscode.window.activeTextEditor.document;
    assert.equal(api.sql.get(created).sourceId,source.id);
    assert.match(created.uri.path,/workspaceStorage.*sql-consoles/i);
    await vscode.commands.executeCommand('vscode-db.unlinkConnections',root);
    assert.deepEqual(await api.provider.getChildren(),[]);
    assert.equal(api.sql.get(created),undefined);
    assert.equal((await db.sources()).length,2);
    const nodes=(await db.sources()).map(source=>({kind:'source',source}));
    await vscode.commands.executeCommand('vscode-db.linkConnections',root,nodes);
    assert.equal((await api.provider.getChildren()).length,2);
    assert.doesNotMatch(api.provider.getTreeItem(root).description,/Default/);
    const rebound=await api.sql.bind(created,source);
    assert.ok(rebound.console,'Rebinding a detached console must retain independent PostgreSQL transactions');
    console.log('Extension Development Host: connection editor, bound SQL console, metadata completion, SQL result, table Webview and DDL passed.');
  }finally{
    db?.dispose();
    await rm(dir,{recursive:true,force:true});
  }
};
