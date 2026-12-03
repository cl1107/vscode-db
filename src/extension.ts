import * as vscode from 'vscode';
import {randomBytes, randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {Sidecar,VERSION,drivers,oracleEndpoint,type Driver,type Source,type Outcome} from './sidecar';

type Node =
  {kind:'source';source:Source} |
  {kind:'schema';source:Source;schema:string} |
  {kind:'table';source:Source;schema:string;table:string;tableKind:string} |
  {kind:'column';name:string;dataType:string};
const ports={oracle:1521,postgres:5432,mysql:3306};
const labels={oracle:'Oracle',sqlite:'SQLite',postgres:'PostgreSQL',mysql:'MySQL / MariaDB'};
const settings=()=>vscode.workspace.getConfiguration('vscode-db');
const errorText=(x:unknown)=>x instanceof Error?x.message:String(x);
function defaultBinary() {
  const os=process.platform==='darwin'?'macos':process.platform;
  const arch=process.arch==='arm64'?'aarch64':process.arch==='x64'?'x86_64':process.arch;
  return join(homedir(),'.local','share','vscode-db',`v${VERSION}`,`${os}-${arch}`,'openidea-server');
}

export function activate(context:vscode.ExtensionContext) {
  let sidecar:Sidecar|undefined;
  let selectedId:string|undefined;
  let running=false;
  const refresh=new vscode.EventEmitter<Node|undefined>();
  const output=vscode.window.createOutputChannel('VS Code DB');
  context.subscriptions.push(refresh,output,{dispose:()=>sidecar?.dispose()});
  const engine=()=> {
    if(!vscode.workspace.isTrusted) throw new Error('VS Code DB is unavailable in Restricted Mode.');
    return sidecar??=new Sidecar({
      binary:settings().get<string>('serverPath')?.trim()||defaultBinary(),
      storage:context.globalStorageUri.fsPath,
      tnsAdmin:settings().get<string>('oracleTnsAdmin')?.trim()
    });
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
          item.id=node.source.id;item.contextValue='vscodeDbSource';item.description=labels[node.source.driver];item.iconPath=new vscode.ThemeIcon('database');
          return item;
        }
        case 'schema':{
          const item=new vscode.TreeItem(node.schema,vscode.TreeItemCollapsibleState.Collapsed);
          item.id=JSON.stringify([node.source.id,node.schema]); item.iconPath=new vscode.ThemeIcon('folder');
          return item;
        }
        case 'table':{
          const item=new vscode.TreeItem(node.table,vscode.TreeItemCollapsibleState.Collapsed);
          item.id=JSON.stringify([node.source.id,node.schema,node.table]); item.description=node.tableKind; item.iconPath=new vscode.ThemeIcon('table');
          return item;
        }
        case 'column':{
          const item=new vscode.TreeItem(node.name);
          item.description=node.dataType;item.iconPath=new vscode.ThemeIcon('symbol-field');
          return item;
        }
      }
    },
    async getChildren(node):Promise<Node[]> {
      try {
        const db=engine();
        if(!node) return (await db.sources()).map(source=>({kind:'source',source}));
        switch(node.kind) {
          case 'source': await connect(node.source,db); return (await db.schemas(node.source.id)).map(schema=>({kind:'schema',source:node.source,schema}));
          case 'schema': return (await db.tables(node.source.id,node.schema)).map(x=>({kind:'table',source:node.source,schema:node.schema,table:x.name,tableKind:x.kind}));
          case 'table': return (await db.columns(node.source.id,node.schema,node.table)).map(x=>({kind:'column',name:x.name,dataType:x.typeName}));
          case 'column': return [];
        }
      } catch(error) {
        output.appendLine(`Tree unavailable: ${errorText(error)}`);
        throw new Error(errorText(error));
      }
    }
  };
  context.subscriptions.push(vscode.window.registerTreeDataProvider('vscode-db.sources',provider));
  const register=(name:string,fn:(arg?:Node)=>unknown)=>{
    context.subscriptions.push(vscode.commands.registerCommand(`vscode-db.${name}`,async (arg?:Node)=>{
      try{return await fn(arg);}catch(error){report(error);return undefined;}
    }));
  };
  const pickSource=async (node?:Node,remember=false)=>{
    if(node?.kind==='source')return node.source;
    const sources=await engine().sources();
    if(!sources.length){void vscode.window.showInformationMessage('VS Code DB: Add a connection first.');return;}
    const ordered=remember?[...sources].sort((a,b)=>Number(b.id===selectedId)-Number(a.id===selectedId)):sources;
    const items=ordered.map(source=>({label:source.name,description:labels[source.driver],source}));
    const pick=await vscode.window.showQuickPick(items,{
      title:'VS Code DB: Choose a read-only connection',
      placeHolder:remember&&selectedId?'Last used connection appears first':undefined
    });
    return pick?.source;
  };
  register('add',async ()=>{
    const input=await vscode.window.showQuickPick(drivers.map(driver=>({label:labels[driver],driver})),{title:'VS Code DB: Add read-only connection'});
    if(!input)return;
    const name=await ask('Connection name');
    if(name===undefined)return;
    const base={id:randomUUID(),name,readOnly:true as const};
    const driver:Driver=input.driver;
    let source:Source,pass:string|undefined;
    if(driver==='sqlite'){
      const files=await vscode.window.showOpenDialog({canSelectMany:false,canSelectFiles:true,canSelectFolders:false,openLabel:'Use existing SQLite file'});
      if(!files?.[0])return;
      source={...base,driver,file:files[0].fsPath};
    }else{
      const oracle=driver==='oracle';
      const database=oracle?await ask('Oracle service name, TNS alias, EZConnect or full TNS descriptor'):undefined;
      if(oracle&&database===undefined)return;
      const isDescriptor=oracle&&!!database&&(database.startsWith('(')||database.includes('/'));
      const tnsAlias=oracle&&!isDescriptor?
        await vscode.window.showQuickPick(['TNS alias','Service name'],{title:'How should OpenIDEA resolve this name?'}):'Service name';
      if(tnsAlias===undefined)return;
      if(tnsAlias==='TNS alias'&&!settings().get<string>('oracleTnsAdmin')?.trim()&&!process.env.TNS_ADMIN&&!process.env.ORACLE_HOME) {
        throw new Error('Set VS Code DB: Oracle Tns Admin to the directory containing tnsnames.ora before adding a TNS alias.');
      }
      const host=isDescriptor||tnsAlias==='TNS alias'?'localhost':await ask('Database host',{value:'localhost'});
      if(host===undefined)return;
      const rawPort=isDescriptor||tnsAlias==='TNS alias'?String(ports[driver]):await ask('Database port',{value:String(ports[driver]),validateInput:v=>/^\d+$/.test(v)&&Number(v)>0&&Number(v)<=65535?undefined:'Enter a port between 1 and 65535.'});
      if(rawPort===undefined)return;
      const db=oracle?database:await ask('Database name');
      if(db===undefined)return;
      const user=await ask('Database username');
      if(user===undefined)return;
      pass=await vscode.window.showInputBox({title:'Database password',password:true,ignoreFocusOut:true,prompt:'Stored in VS Code SecretStorage only'});
      if(pass===undefined)return;
      const tls=oracle?'prefer':await vscode.window.showQuickPick([
        {label:'Verify server certificate and hostname',value:'verifyFull' as const},
        {label:'Prefer TLS (may allow plaintext)',value:'prefer' as const}
      ],{title:'Database TLS mode'}).then(x=>x?.value);
      if(tls===undefined)return;
      const endpoint=oracle?oracleEndpoint(db,tnsAlias==='TNS alias'?'alias':'service',host,Number(rawPort)):
        {host,port:Number(rawPort),database:db};
      source={...base,driver,...endpoint,user,ssl:tls};
    }
    const db=engine();
    const version=await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:'VS Code DB: Testing connection'},()=>db.test(source,pass));
    if(pass!==undefined)await context.secrets.store(secretKey(source.id),pass);
    try{await db.saveSource(source);}catch(error){await context.secrets.delete(secretKey(source.id));throw error;}
    selectedId=source.id;refresh.fire(undefined);
    void vscode.window.showInformationMessage(`VS Code DB: Added ${name} (${version}).`);
  });
  register('remove',async node=>{
    const source=await pickSource(node); if(!source)return;
    const answer=await vscode.window.showWarningMessage(`Remove the saved connection “${source.name}”? No database data will be deleted.`,{modal:true},'Remove');
    if(answer!=='Remove')return;
    await engine().removeSource(source.id);
    await context.secrets.delete(secretKey(source.id));
    if(selectedId===source.id)selectedId=undefined;
    refresh.fire(undefined);
  });
  register('testConnection',async node=>{
    const source=await pickSource(node);if(!source)return;
    const version=await engine().test(source,await password(source));
    void vscode.window.showInformationMessage(`VS Code DB: ${source.name} connected (${version}).`);
  });
  register('check',async()=>{
    await engine().start();
    refresh.fire(undefined);
    void vscode.window.showInformationMessage(`VS Code DB: OpenIDEA ${VERSION} is ready.`);
    return true;
  });
  register('refresh',()=>refresh.fire(undefined));
  register('reset',()=>{sidecar?.dispose();sidecar=undefined;});
  register('query',async()=>{
    if(running)throw new Error('A query is already running in this window.');
    const editor=vscode.window.activeTextEditor;
    if(!editor)throw new Error('Open a SQL editor first.');
    const {document,selection}=editor;
    const text=document.getText(),from=document.offsetAt(selection.start),to=document.offsetAt(selection.end);
    running=true;
    try {
      const source=await pickSource(undefined,true);if(!source)return;
      selectedId=source.id;
      const db=engine();
      const maxRows=settings().get<number>('maxRows',200);
      const outcomes=await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:`VS Code DB: Querying ${source.name}`,cancellable:true},async (_progress,token)=>{
        const abort=new AbortController();
        const cancel=token.onCancellationRequested(()=>abort.abort());
        if(token.isCancellationRequested)abort.abort();
        try {
          if(!abort.signal.aborted)await connect(source,db);
          if(abort.signal.aborted)return [];
          return await db.query({id:source.id,text,from,to,maxRows},abort.signal).catch(error=>{
            if(abort.signal.aborted)return [];
            throw error;
          });
        } finally {cancel.dispose();}
      });
      if(outcomes.length)showResults(context,source.name,outcomes);
    } finally {running=false;}
  });
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event=>{
    if(event.affectsConfiguration('vscode-db.serverPath')||event.affectsConfiguration('vscode-db.oracleTnsAdmin')){
      sidecar?.dispose();sidecar=undefined;refresh.fire(undefined);
    }
  }));
  // Internal API used by the Extension Development Host integration test.
  return {engine,provider,showResults:(source:string,outcomes:Outcome[])=>showResults(context,source,outcomes)};
}

async function ask(title:string,options:vscode.InputBoxOptions={}) {
  const value=await vscode.window.showInputBox({title,ignoreFocusOut:true,validateInput:v=>v.trim()?undefined:'Required.',...options});
  return value?.trim();
}

let resultPanel:vscode.WebviewPanel|undefined;
function showResults(context:vscode.ExtensionContext,source:string,outcomes:Outcome[]) {
  const dist=vscode.Uri.joinPath(context.extensionUri,'dist');
  if(!resultPanel){
    const panel=vscode.window.createWebviewPanel('vscode-db.results','SQL Results',vscode.ViewColumn.Beside,{enableScripts:true,localResourceRoots:[dist]});
    resultPanel=panel;
    context.subscriptions.push(panel,panel.onDidDispose(()=>{if(resultPanel===panel)resultPanel=undefined;}));
  }
  const panel=resultPanel;
  panel.reveal(undefined,true);
  const nonce=randomBytes(24).toString('base64');
  const js=panel.webview.asWebviewUri(vscode.Uri.joinPath(dist,'results.js'));
  const css=panel.webview.asWebviewUri(vscode.Uri.joinPath(dist,'results.css'));
  // JSON is inert and escaped before insertion. The webview never receives secrets.
  const json=JSON.stringify({source,outcomes}).replace(/</g,'\\u003c');
  panel.webview.html=`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}'"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="${css}"><title>SQL results</title></head><body><div id="root"></div><script id="payload" type="application/json" nonce="${nonce}">${json}</script><script nonce="${nonce}" src="${js}" defer></script></body></html>`;
}
