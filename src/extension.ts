import * as vscode from 'vscode';
import {randomUUID} from 'node:crypto';
import {basename,join} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {mkdtemp,rm} from 'node:fs/promises';
import {Sidecar,VERSION,type Source,type Outcome} from './sidecar';
import {openConnectionEditor} from './connections';
import {openTable,showTableDdl} from './table';
import {registerSqlCompletion} from './completion';
import {SqlContexts,type SqlBinding} from './sql-context';
import {isObjectDocument,openObjectDocument,schemaObjectNodes,tableObjectNodes,type ObjectNode} from './objects';
import {ResultWorkbench} from './results';

type Node =
  {kind:'source';source:Source} |
  {kind:'schema';source:Source;schema:string} |
  {kind:'table';source:Source;schema:string;table:string;tableKind:string} |
  {kind:'column';name:string;dataType:string} |
  {kind:'schemaObjects';source:Source;schema:string} |
  {kind:'tableObjects';source:Source;schema:string;table:string} | ObjectNode;
type SqlTarget={source:Source;binding:SqlBinding};
type Manual={sidecar:Sidecar;revision:number;source:Source;console?:string};
const labels={oracle:'Oracle',sqlite:'SQLite',postgres:'PostgreSQL',mysql:'MySQL / MariaDB'};
const settings=()=>vscode.workspace.getConfiguration('vscode-db');
const errorText=(x:unknown)=>x instanceof Error?x.message:String(x);
const txKey=(source:Source,binding:SqlBinding)=>source.driver==='postgres'&&binding.console?
  JSON.stringify([source.id,binding.console]):source.id;

function defaultBinary() {
  const os=process.platform==='darwin'?'macos':process.platform;
  const arch=process.arch==='arm64'?'aarch64':process.arch==='x64'?'x86_64':process.arch;
  return join(homedir(),'.local','share','vscode-db',`v${VERSION}`,`${os}-${arch}`,'openidea-server');
}

export function activate(context:vscode.ExtensionContext) {
  let sidecar:Sidecar|undefined;
  let selectedId:string|undefined;
  let activeQuery:AbortController|undefined;
  const refresh=new vscode.EventEmitter<Node|undefined>();
  const output=vscode.window.createOutputChannel('VS Code DB');
  const sql=new SqlContexts(context);
  const workbench=new ResultWorkbench(context);
  const untitledResults=new WeakMap<vscode.TextDocument,string>();
  context.subscriptions.push(workbench);
  const manual=new Map<string,Manual>();
  const known=new Map<string,Source>();
  const bar=vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left,40);
  bar.command='vscode-db.bindConnection';
  context.subscriptions.push(refresh,output,bar,{dispose:()=>{activeQuery?.abort();sidecar?.dispose();}});
  const newSidecar=(storage:string)=>{
    if(!vscode.workspace.isTrusted)throw new Error('VS Code DB is unavailable in Restricted Mode.');
    return new Sidecar({
      binary:settings().get<string>('serverPath')?.trim()||defaultBinary(),
      storage,
      tnsAdmin:settings().get<string>('oracleTnsAdmin')?.trim()
    });
  };
  const engine=()=>sidecar??=newSidecar(context.globalStorageUri.fsPath);
  const testCandidate=async(source:Source,pass?:string)=>{
    const temp=await mkdtemp(join(tmpdir(),'vscode-db-connection-'));
    let probe:Sidecar|undefined;
    try{
      probe=newSidecar(temp);
      const secret=pass===undefined?await password(source):pass;
      try{return await probe.test(source,secret);}catch(error){
        const detail=errorText(error);
        throw new Error(secret?detail.split(secret).join('••••••'):detail);
      }
    }finally{
      await probe?.stop();
      await rm(temp,{recursive:true,force:true});
    }
  };
  const syncSources=async ()=>{
    const values=await engine().sources();
    known.clear();
    for(const src of values)known.set(src.id,src);
    return values;
  };
  const secretKey=(id:string)=>`db.password.${id}`;
  const password=(source:Source)=>source.driver==='sqlite'?Promise.resolve(undefined):context.secrets.get(secretKey(source.id));
  const connect=async (source:Source,db=engine())=>db.connect(source,await password(source));
  const report=(error:unknown)=>{const msg=errorText(error);void vscode.window.showErrorMessage(`VS Code DB: ${msg}`);};
  const provider:vscode.TreeDataProvider<Node>={
    onDidChangeTreeData:refresh.event,
    getTreeItem(node) {
      switch(node.kind){
        case 'source': {
          const item=new vscode.TreeItem(node.source.name,vscode.TreeItemCollapsibleState.Collapsed);
          item.id=node.source.id;item.contextValue='vscodeDbSource';item.description=`${labels[node.source.driver]}${node.source.readOnly?' · read only':''}`;
          item.iconPath=new vscode.ThemeIcon('database');return item;
        }
        case 'schema':{
          const item=new vscode.TreeItem(node.schema,vscode.TreeItemCollapsibleState.Collapsed);
          item.id=JSON.stringify([node.source.id,node.schema]);item.contextValue='vscodeDbSchema';item.iconPath=new vscode.ThemeIcon('folder');
          return item;
        }
        case 'table':{
          const item=new vscode.TreeItem(node.table,vscode.TreeItemCollapsibleState.Collapsed);
          item.id=JSON.stringify([node.source.id,node.schema,node.table]);item.contextValue='vscodeDbTable';item.description=node.tableKind;
          item.iconPath=new vscode.ThemeIcon(node.tableKind==='table'?'table':'eye');
          item.command={command:'vscode-db.openTable',title:'Open Data',arguments:[node]};
          return item;
        }
        case 'schemaObjects':
        case 'tableObjects':{
          const item=new vscode.TreeItem('Database Objects',vscode.TreeItemCollapsibleState.Collapsed);
          item.id=JSON.stringify([node.kind,node.source.id,node.schema,node.kind==='tableObjects'?node.table:'']);
          item.iconPath=new vscode.ThemeIcon('symbol-namespace');return item;
        }
        case 'objectGroup':{
          const item=new vscode.TreeItem(node.label,vscode.TreeItemCollapsibleState.Collapsed);
          item.id=node.id;item.iconPath=new vscode.ThemeIcon(node.icon);return item;
        }
        case 'catalogObject':{
          const item=new vscode.TreeItem(node.label);
          item.id=node.id;item.iconPath=new vscode.ThemeIcon(node.icon);item.description=node.detail;item.contextValue='vscodeDbObject';
          item.command={command:'vscode-db.openObject',title:'View Object Definition',arguments:[node]};
          return item;
        }
        case 'column':{
          const item=new vscode.TreeItem(node.name);
          item.description=node.dataType;item.iconPath=new vscode.ThemeIcon('symbol-field');return item;
        }
      }
    },
    async getChildren(node):Promise<Node[]> {
      try {
        const db=engine();
        if(!node)return (await syncSources()).map(source=>({kind:'source',source}));
        switch(node.kind) {
          case 'source':await connect(node.source,db);return (await db.schemas(node.source.id)).map(schema=>({kind:'schema',source:node.source,schema}));
          case 'schema':return [
            ...(node.source.driver==='sqlite'?[]:[{kind:'schemaObjects',source:node.source,schema:node.schema} as const]),
            ...(await db.tables(node.source.id,node.schema)).map(x=>({kind:'table' as const,source:node.source,schema:node.schema,table:x.name,tableKind:x.kind}))
          ];
          case 'table':return [
            ...(await db.columns(node.source.id,node.schema,node.table)).map(x=>({kind:'column' as const,name:x.name,dataType:x.typeName})),
            {kind:'tableObjects',source:node.source,schema:node.schema,table:node.table}
          ];
          case 'schemaObjects':return schemaObjectNodes(db,{id:node.source.id,schema:node.schema});
          case 'tableObjects':return tableObjectNodes(db,{id:node.source.id,schema:node.schema,table:node.table});
          case 'objectGroup':return node.children;
          case 'catalogObject':
          case 'column':return [];
        }
      }catch(error){output.appendLine(`Tree unavailable: ${errorText(error)}`);throw new Error(errorText(error));}
    }
  };
  context.subscriptions.push(vscode.window.registerTreeDataProvider('vscode-db.sources',provider));
  const register=(name:string,fn:(arg?:Node)=>unknown)=>{
    context.subscriptions.push(vscode.commands.registerCommand(`vscode-db.${name}`,async (arg?:Node)=>{
      try{return await fn(arg);}catch(error){report(error);return undefined;}
    }));
  };
  const pickSource=async (node?:Node)=>{
    if(node&&'source' in node)return node.source;
    const sources=await syncSources();
    if(!sources.length){void vscode.window.showInformationMessage('VS Code DB: Add a connection first.');return;}
    const ordered=[...sources].sort((a,b)=>Number(b.id===selectedId)-Number(a.id===selectedId));
    const pick=await vscode.window.showQuickPick(ordered.map(source=>({label:source.name,description:labels[source.driver],source})),{title:'VS Code DB: Choose connection'});
    return pick?.source;
  };
  function updateBar() {
    const doc=vscode.window.activeTextEditor?.document;
    if(!doc||doc.languageId!=='sql'||isObjectDocument(doc)){bar.hide();return;}
    const binding=sql.get(doc);
    const src=binding?known.get(binding.sourceId):undefined;
    const pending=binding&&src&&manual.has(txKey(src,binding));
    bar.text=src?`$(database) ${src.name}${binding?.schema?' · '+binding.schema:''}${pending?' · TX':''}`:'$(database) Choose SQL Connection';
    bar.tooltip='Change the connection or schema for this SQL file';
    bar.show();
  }
  const pickTarget=async (document:vscode.TextDocument,force=false,node?:Node):Promise<SqlTarget|undefined>=>{
    const old=sql.get(document);
    if(old&&!force){
      const source=(await syncSources()).find(x=>x.id===old.sourceId);
      if(source)return {source,binding:old};
    }
    const source=await pickSource(node);
    if(!source)return;
    let schema=node?.kind==='schema'||node?.kind==='table'?node.schema:undefined;
    if(force&&!schema){
      const db=engine();
      await connect(source,db);
      const values=await db.schemas(source.id);
      const choice=await vscode.window.showQuickPick([{label:'Default schema',schema:undefined},...values.map(x=>({label:x,schema:x}))],{title:'VS Code DB: SQL schema'});
      if(!choice)return;
      schema=choice.schema;
    }
    selectedId=source.id;
    const binding=await sql.bind(document,source,schema);
    updateBar();
    return {source,binding};
  };
  const validManual=(key:string,db:Sidecar)=>{
    const tx=manual.get(key);
    if(tx&&(tx.sidecar!==db||tx.revision!==db.revision||!db.running)){
      manual.delete(key);
      updateBar();
      throw new Error('The sidecar restarted. The manual transaction is no longer active; check the database before retrying.');
    }
    return tx;
  };
  const requireNoManual=(id:string)=>{
    if([...manual.values()].some(tx=>tx.source.id===id))throw new Error('Finish the manual transaction and return to auto-commit first.');
  };
  const connectionEditor=(source?:Source)=>openConnectionEditor(context,{
    source,
    test:testCandidate,
    save:async(candidate,pass)=>{
      if(activeQuery)throw new Error('Wait for the current query to finish.');
      requireNoManual(candidate.id);
      const db=engine(),key=secretKey(candidate.id),old=await context.secrets.get(key);
      const change=candidate.driver==='sqlite'||pass!==undefined;
      if(change){
        if(candidate.driver!=='sqlite'&&pass)await context.secrets.store(key,pass);
        else await context.secrets.delete(key);
      }
      try{await db.saveSource(candidate);}catch(error){
        if(change){if(old!==undefined)await context.secrets.store(key,old);else await context.secrets.delete(key);}
        throw error;
      }
      await syncSources();
      selectedId=candidate.id;
      refresh.fire(undefined);updateBar();
    }
  });
  register('add',()=>connectionEditor());
  register('edit',async node=>{const source=await pickSource(node);if(source)connectionEditor(source);});
  register('remove',async node=>{
    const source=await pickSource(node); if(!source)return;
    if(activeQuery)throw new Error('Wait for the current query to finish.');
    requireNoManual(source.id);
    const answer=await vscode.window.showWarningMessage(`Remove the saved connection “${source.name}”? No database data will be deleted.`,{modal:true},'Remove');
    if(answer!=='Remove')return;
    await engine().removeSource(source.id);
    await context.secrets.delete(secretKey(source.id));
    await sql.forgetSource(source.id);
    known.delete(source.id);
    if(selectedId===source.id)selectedId=undefined;
    refresh.fire(undefined);updateBar();
  });
  register('testConnection',async node=>{
    const source=await pickSource(node);if(!source)return;
    const version=await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:`Testing ${source.name}`},()=>testCandidate(source));
    void vscode.window.showInformationMessage(`VS Code DB: ${source.name} connected (${version}).`);
    return true;
  });
  register('check',async()=>{
    await engine().start();await syncSources();refresh.fire(undefined);updateBar();
    void vscode.window.showInformationMessage(`VS Code DB: OpenIDEA ${VERSION} is ready.`);
    return true;
  });
  register('refresh',()=>refresh.fire(undefined));
  register('reset',async()=>{
    if(manual.size){
      const answer=await vscode.window.showWarningMessage('Stopping the sidecar closes all connections and rolls back uncommitted work.',{modal:true},'Stop');
      if(answer!=='Stop')return;
    }
    activeQuery?.abort();sidecar?.dispose();sidecar=undefined;manual.clear();updateBar();
  });
  register('disconnect',async node=>{
    const source=await pickSource(node);if(!source)return;
    if(activeQuery)throw new Error('Wait for the current query to finish.');
    requireNoManual(source.id);
    await engine().disconnect(source.id);refresh.fire(undefined);
  });
  register('newConsole',async node=>{
    const source=await pickSource(node);if(!source)return;
    await connect(source);
    await sql.create(source,node?.kind==='schema'||node?.kind==='table'?node.schema:undefined);
    known.set(source.id,source);updateBar();
  });
  register('bindConnection',async node=>{
    const document=vscode.window.activeTextEditor?.document;
    if(!document||isObjectDocument(document))throw new Error('Open an editable SQL editor first.');
    const old=sql.get(document);
    const src=old&&known.get(old.sourceId);
    if(src&&old&&manual.has(txKey(src,old)))throw new Error('Finish the current manual transaction before rebinding.');
    await pickTarget(document,true,node);
  });
  register('openTable',async node=>{
    if(node?.kind!=='table')return;
    const db=engine();await connect(node.source,db);
    await openTable({context,db,source:node.source,schema:node.schema,table:node.table,tableKind:node.tableKind,beforeWrite:()=>requireNoManual(node.source.id)});
  });
  register('tableDdl',async node=>{
    if(node?.kind!=='table')return;
    const db=engine();await connect(node.source,db);
    await showTableDdl({context,db,source:node.source,schema:node.schema,table:node.table,tableKind:node.tableKind});
  });
  register('openObject',async node=>{
    if(node?.kind!=='catalogObject')return;
    const db=engine();
    if(node.definition.kind==='ddl'){
      const {id}=node.definition.address;
      const source=(await syncSources()).find(x=>x.id===id);
      if(!source)throw new Error('This connection was removed.');
      await connect(source,db);
    }
    await openObjectDocument(context,db,node);
  });
  register('queryHistory',async node=>{
    const source=await pickSource(node);if(!source)return;
    const history=await engine().history(source.id);
    if(!history.length){void vscode.window.showInformationMessage('VS Code DB: No saved SQL for this connection.');return;}
    const selected=await vscode.window.showQuickPick(history.map(entry=>({
      label:entry.text.replace(/\s+/g,' ').trim().slice(0,110)||'SQL',
      description:new Date(entry.time).toLocaleString(),
      detail:entry.text.slice(0,1800),entry
    })),{
      title:`Query History · ${source.name}`,matchOnDetail:true,
      placeHolder:'Search statements. Selecting one opens it without executing.'
    });
    if(!selected)return;
    const document=await vscode.workspace.openTextDocument({language:'sql',content:selected.entry.text});
    await sql.bind(document,source);
    await vscode.window.showTextDocument(document,{preview:false});
  });
  register('query',async()=>{
    if(activeQuery)throw new Error('A query is already running in this window.');
    const editor=vscode.window.activeTextEditor;
    if(!editor||isObjectDocument(editor.document))throw new Error('Open an editable SQL editor first.');
    const {document,selection}=editor;
    const text=document.getText(),from=document.offsetAt(selection.start),to=document.offsetAt(selection.end);
    const abort=new AbortController();
    activeQuery=abort;
    try {
      const target=await pickTarget(document);if(!target||abort.signal.aborted)return;
      const {source,binding}=target;
      const db=engine(),tx=validManual(txKey(source,binding),db);
      const maxRows=settings().get<number>('maxRows',200);
      const outcomes=await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:`Querying ${source.name}`,cancellable:true},async (_progress,token)=>{
        const cancel=token.onCancellationRequested(()=>abort.abort());
        if(token.isCancellationRequested)abort.abort();
        try {
          if(!abort.signal.aborted)await connect(source,db);
          if(abort.signal.aborted)return [];
          if(tx)validManual(txKey(source,binding),db);
          const console=source.driver==='postgres'?binding.console:undefined;
          return await db.query({
            id:source.id,text,from,to,maxRows,schema:binding.schema,console,manual:console?Boolean(tx):undefined,
            capture:{rows:settings().get<number>('captureRows',1000),cellUnits:settings().get<number>('captureCellUnits',32768)}
          },abort.signal)
            .catch(error=>{if(abort.signal.aborted)return [];throw error;});
        } finally {cancel.dispose();}
      });
      if(outcomes.length){
        let owner=document.uri.toString();
        if(document.isUntitled){
          owner=untitledResults.get(document)??randomUUID();
          untitledResults.set(document,owner);
        }
        workbench.show(owner,basename(document.fileName)||'SQL',source.name,outcomes,maxRows);
      }
      else if(abort.signal.aborted)void vscode.window.showInformationMessage('VS Code DB: Query cancelled.');
      else void vscode.window.showInformationMessage('VS Code DB: No SQL statement at the cursor.');
    } finally {activeQuery=undefined;updateBar();}
  });
  register('cancelQuery',()=>activeQuery?.abort());
  const requireTarget=async()=>{
    if(activeQuery)throw new Error('Wait for the current query to finish.');
    const document=vscode.window.activeTextEditor?.document;
    if(!document||isObjectDocument(document))throw new Error('Open a SQL console first.');
    return pickTarget(document);
  };
  register('toggleManualCommit',async()=>{
    const target=await requireTarget();if(!target)return;
    const {source,binding}=target,db=engine(),key=txKey(source,binding),existing=validManual(key,db);
    if(source.readOnly)throw new Error('Manual transactions are available on writable connections only.');
    if(existing){
      const answer=await vscode.window.showWarningMessage('Return to auto-commit and roll back uncommitted work?',{modal:true},'Switch to auto-commit');
      if(answer!=='Switch to auto-commit')return;
      await db.setManual(source.id,false,existing.console);
      manual.delete(key);
    }else{
      const console=source.driver==='postgres'?binding.console:undefined;
      if(!console){
        const answer=await vscode.window.showInformationMessage('Manual mode is shared by SQL editors using this connection. Commit or roll back before disconnecting.',{modal:true},'Enable manual mode');
        if(answer!=='Enable manual mode')return;
      }
      await connect(source,db);
      await db.setManual(source.id,true,console);
      manual.set(key,{sidecar:db,revision:db.revision,source,console});
    }
    updateBar();
    void vscode.window.showInformationMessage(existing?'VS Code DB: Auto-commit enabled.':'VS Code DB: Manual commit enabled.');
  });
  const finish=async(commit:boolean)=>{
    const target=await requireTarget();if(!target)return;
    const {source,binding}=target,db=engine(),tx=validManual(txKey(source,binding),db);
    if(!tx)throw new Error('Manual commit is not enabled for this SQL console.');
    const action=commit?'Commit':'Roll back';
    const answer=await vscode.window.showWarningMessage(`${action} pending SQL changes on “${source.name}”?`,{modal:true},action);
    if(answer!==action)return;
    validManual(txKey(source,binding),db);
    await db.transaction(source.id,commit,tx.console);
    void vscode.window.showInformationMessage(commit?'VS Code DB: Transaction committed.':'VS Code DB: Transaction rolled back.');
  };
  register('commit',()=>finish(true));
  register('rollback',()=>finish(false));
  registerSqlCompletion(context,document=>{
    const binding=sql.get(document),src=binding&&known.get(binding.sourceId);
    return src&&sidecar?.running?{engine:sidecar,source:src,schema:binding?.schema}:undefined;
  });
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(updateBar),
    vscode.workspace.onDidCloseTextDocument(document=>{
      const binding=sql.get(document),src=binding&&known.get(binding.sourceId);
      if(document.isUntitled)sql.forgetTemporary(document);
      if(!binding?.console||src?.driver!=='postgres'||!sidecar?.running)return;
      manual.delete(txKey(src,binding));
      void sidecar.releaseConsole(binding.console,src.id).catch(report);
    }),
    vscode.workspace.onDidChangeConfiguration(event=>{
      if(event.affectsConfiguration('vscode-db.serverPath')||event.affectsConfiguration('vscode-db.oracleTnsAdmin')){
        activeQuery?.abort();sidecar?.dispose();sidecar=undefined;refresh.fire(undefined);updateBar();
      }
    })
  );
  updateBar();
  return {engine,provider,sql,showResults:(source:string,outcomes:Outcome[])=>workbench.show('integration-fixture','SQL Results',source,outcomes)};
}
