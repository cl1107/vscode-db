import * as vscode from 'vscode';
import {randomBytes,randomUUID} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {stat} from 'node:fs/promises';
import {oracleEndpoint,record,type Source} from './sidecar';

type Options={
  source?:Source;
  test:(source:Source,password?:string)=>Promise<string>;
  save:(source:Source,password?:string)=>Promise<void>;
};

export function openConnectionEditor(context:vscode.ExtensionContext,options:Options):void {
  const existing=options.source;
  const initialSource=existing?(
    existing.driver==='sqlite'?
      {id:existing.id,name:existing.name,driver:existing.driver,file:existing.file,readOnly:existing.readOnly}:
      {id:existing.id,name:existing.name,driver:existing.driver,host:existing.host,port:existing.port,database:existing.database,user:existing.user,ssl:existing.ssl,readOnly:existing.readOnly}
  ):null;
  const dist=vscode.Uri.joinPath(context.extensionUri,'dist');
  const panel=vscode.window.createWebviewPanel('vscode-db.connection',existing?'Edit Connection':'Add Connection',vscode.ViewColumn.Active,{
    enableScripts:true,localResourceRoots:[dist],retainContextWhenHidden:true
  });
  let disposed=false,busy=false;
  const notify=(message:object)=>{if(!disposed)void panel.webview.postMessage(message);};
  const listener=panel.webview.onDidReceiveMessage(async (message:unknown)=>{
    if(!record(message)||busy||disposed)return;
    const action=message.action;
    if(action==='cancel'){panel.dispose();return;}
    if(action==='browse'){
      const files=await vscode.window.showOpenDialog({canSelectFiles:true,canSelectFolders:false,openLabel:'Select SQLite Database'});
      if(files?.[0])notify({action:'file',file:files[0].fsPath});
      return;
    }
    if(action!=='test'&&action!=='save')return;
    busy=true;
    let submittedPassword:string|undefined;
    try {
      const value=parseDraft(message.draft,existing?.id??randomUUID());
      if(value.source.driver==='sqlite'&&!(await stat(value.source.file).catch(()=>undefined))?.isFile())
        throw new Error('Choose an existing SQLite database file.');
      const password=value.password??(existing&&!sameTarget(existing,value.source)?'':undefined);
      submittedPassword=password;
      if(action==='test'){
        const version=await options.test(value.source,password);
        notify({action:'status',ok:true,text:version?'Connection succeeded · '+version:'Connection succeeded.'});
      }else{
        await options.save(value.source,password);
        panel.dispose();
      }
    }catch(error){
      const detail=error instanceof Error?error.message:'Connection operation failed.';
      notify({action:'status',ok:false,text:submittedPassword?detail.split(submittedPassword).join('••••••'):detail});
    }finally{busy=false;}
  });
  panel.onDidDispose(()=>{disposed=true;listener.dispose();});
  context.subscriptions.push(panel);
  const resource=(name:string)=>panel.webview.asWebviewUri(vscode.Uri.joinPath(dist,name));
  const nonce=randomBytes(24).toString('base64');
  const initial=JSON.stringify(initialSource).replace(/</g,'\\u003c');
  panel.webview.html=`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}'">
    <link rel="stylesheet" href="${resource('connections.css')}"><title>Database Connection</title></head>
    <body><div id="root"></div><script id="initial" type="application/json" nonce="${nonce}">${initial}</script>
    <script src="${resource('connections.js')}" nonce="${nonce}" defer></script></body></html>`;
}

function sameTarget(previous:Source,next:Source):boolean {
  if(previous.driver==='sqlite'||next.driver==='sqlite')return previous.driver===next.driver;
  return previous.driver===next.driver&&previous.host===next.host&&previous.port===next.port&&
    previous.database===next.database&&previous.user===next.user&&previous.ssl===next.ssl;
}

function parseDraft(value:unknown,id:string):{source:Source;password?:string} {
  if(!record(value))throw new Error('Invalid connection form.');
  const get=(key:string)=>typeof value[key]==='string'?value[key]:'';
  const name=get('name').trim();
  if(!name)throw new Error('Enter a connection name.');
  const driver=get('driver');
  const base={id,name,readOnly:value.readOnly!==false};
  if(driver==='sqlite'){
    const file=get('file').trim();
    if(!isAbsolute(file))throw new Error('Choose an existing SQLite database file.');
    return {source:{...base,driver,file}};
  }
  if(driver!=='oracle'&&driver!=='postgres'&&driver!=='mysql')throw new Error('Choose a supported driver.');
  const host=get('host').trim(),database=get('database').trim(),user=get('user').trim();
  const mode=get('oracleMode');
  const rawPort=get('port').trim(),port=Number(rawPort);
  if(!database)throw new Error('Enter a database name or Oracle connection identifier.');
  if(!user)throw new Error('Enter a database username.');
  const needsHost=driver!=='oracle'||mode==='service';
  if(needsHost&&(!host||!/^[0-9]+$/.test(rawPort)||port<1||port>65535))
    throw new Error('Enter a database host and a port between 1 and 65535.');
  if(driver==='oracle'){
    if(mode!=='service'&&mode!=='alias'&&mode!=='descriptor'&&mode!=='ezconnect')throw new Error('Choose an Oracle connection type.');
    if(mode==='descriptor'&&!database.startsWith('('))throw new Error('Enter a full Oracle TNS descriptor.');
    if(mode==='ezconnect'&&!database.includes('/'))throw new Error('Enter an Easy Connect address such as host:1521/service.');
    if((mode==='service'||mode==='alias')&&(database.includes('/')||database.startsWith('(')))throw new Error('Choose Easy Connect or TNS Descriptor for this address.');
    if(/\(\s*(?:password|access_token)\s*=/i.test(database))throw new Error('Enter credentials in the password field, not in the Oracle descriptor.');
  }
  const endpoint=driver==='oracle'?oracleEndpoint(database,mode==='alias'?'alias':'service',host,port):{host,port,database};
  const ssl=get('ssl')==='verifyFull'?'verifyFull':'prefer';
  const password=get('password');
  return {source:{...base,...endpoint,driver,user,ssl},password:password||(value.clearPassword===true?'':undefined)};
}
