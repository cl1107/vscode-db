import * as vscode from 'vscode';
import {randomBytes,randomUUID} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {stat} from 'node:fs/promises';
import {colors,drivers,oracleEndpoint,record,type Color,type ServerDriver,type Source,type Ssh} from './sidecar';

type Options={
  source?:Source;
  workspaceName?:string;
  test:(source:Source,password?:string,sshSecret?:string)=>Promise<string>;
  testTunnel?:(source:Source,sshSecret?:string)=>Promise<string>;
  save:(source:Source,password?:string,sshSecret?:string,link?:boolean)=>Promise<void>;
};

function sanitizeInitial(existing:Source|undefined) {
  if(!existing)return null;
  const base={id:existing.id,name:existing.name,driver:existing.driver,readOnly:existing.readOnly,
    ...(existing.color?{color:existing.color}:{}),...(existing.comment?{comment:existing.comment}:{})};
  if(existing.driver==='sqlite')return {...base,file:existing.file};
  return {...base,host:existing.host,port:existing.port,database:existing.database,user:existing.user,ssl:existing.ssl,
    ...(existing.ssh?{ssh:existing.ssh}:{})};
}

export function openConnectionEditor(context:vscode.ExtensionContext,options:Options):void {
  const existing=options.source;
  const initialSource=sanitizeInitial(existing);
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
    if(action==='browseKey'){
      const files=await vscode.window.showOpenDialog({canSelectFiles:true,canSelectFolders:false,openLabel:'Select SSH Private Key'});
      if(files?.[0])notify({action:'keyFile',file:files[0].fsPath});
      return;
    }
    if(action!=='test'&&action!=='testTunnel'&&action!=='save')return;
    busy=true;
    let submittedPassword:string|undefined;
    let submittedSshSecret:string|undefined;
    try {
      const value=parseDraft(message.draft,existing?.id??randomUUID());
      if(value.source.driver==='sqlite'&&!(await stat(value.source.file).catch(()=>undefined))?.isFile())
        throw new Error('Choose an existing SQLite database file.');
      const password=value.password??(existing&&!sameTarget(existing,value.source)?'':undefined);
      const sshSecret=value.sshSecret??(existing&&!sameSshTarget(existing,value.source)?'':undefined);
      submittedPassword=password;
      submittedSshSecret=sshSecret;
      if(action==='test'){
        const version=await options.test(value.source,password,sshSecret);
        notify({action:'status',ok:true,text:version?'Connection succeeded · '+version:'Connection succeeded.'});
      }else if(action==='testTunnel'){
        if(!options.testTunnel)throw new Error('SSH tunnel testing is unavailable.');
        const info=await options.testTunnel(value.source,sshSecret);
        notify({action:'status',ok:true,text:info?'SSH tunnel succeeded · '+info:'SSH tunnel succeeded.'});
      }else{
        await options.save(value.source,password,sshSecret,Boolean(options.workspaceName)&&message.link===true);
        panel.dispose();
      }
    }catch(error){
      let detail=error instanceof Error?error.message:'Connection operation failed.';
      if(submittedPassword)detail=detail.split(submittedPassword).join('••••••');
      if(submittedSshSecret)detail=detail.split(submittedSshSecret).join('••••••');
      notify({action:'status',ok:false,text:detail});
    }finally{busy=false;}
  });
  panel.onDidDispose(()=>{disposed=true;listener.dispose();});
  context.subscriptions.push(panel);
  const resource=(name:string)=>panel.webview.asWebviewUri(vscode.Uri.joinPath(dist,name));
  const nonce=randomBytes(24).toString('base64');
  const initial=JSON.stringify({source:initialSource,workspaceName:options.workspaceName}).replace(/</g,'\\u003c');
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

function sameSshTarget(previous:Source,next:Source):boolean {
  if(previous.driver==='sqlite'||next.driver==='sqlite')return false;
  const a=previous.ssh,b=next.ssh;
  if(!a?.enabled||!b?.enabled)return false;
  return a.host===b.host&&(a.port??22)===(b.port??22)&&a.user===b.user&&a.auth===b.auth&&a.keyFile===b.keyFile;
}

function parseDraft(value:unknown,id:string):{source:Source;password?:string;sshSecret?:string} {
  if(!record(value))throw new Error('Invalid connection form.');
  const get=(key:string)=>typeof value[key]==='string'?value[key]:'';
  const name=get('name').trim();
  if(!name)throw new Error('Enter a connection name.');
  const driver=get('driver');
  const rawColor=get('color');
  const color=colors.includes(rawColor as Color)?rawColor as Color:undefined;
  const comment=get('comment').trim()||undefined;
  const base={id,name,readOnly:value.readOnly!==false,...(color?{color}:{}),...(comment?{comment}:{})};
  if(driver==='sqlite'){
    const file=get('file').trim();
    if(!isAbsolute(file))throw new Error('Choose an existing SQLite database file.');
    return {source:{...base,driver,file}};
  }
  if(!drivers.includes(driver as ServerDriver)||driver==='sqlite')throw new Error('Choose a supported driver.');
  const serverDriver=driver as ServerDriver;
  const host=get('host').trim(),database=get('database').trim(),user=get('user').trim();
  const mode=get('oracleMode');
  const rawPort=get('port').trim(),port=Number(rawPort);
  if(!database&&serverDriver!=='clickhouse')throw new Error('Enter a database name or Oracle connection identifier.');
  if(!user&&serverDriver!=='clickhouse')throw new Error('Enter a database username.');
  const needsHost=serverDriver!=='oracle'||mode==='service'||mode==='sid';
  if(needsHost&&(!host||!/^[0-9]+$/.test(rawPort)||port<1||port>65535))
    throw new Error('Enter a database host and a port between 1 and 65535.');
  if(serverDriver==='oracle'){
    if(mode!=='service'&&mode!=='sid'&&mode!=='alias'&&mode!=='descriptor'&&mode!=='ezconnect')throw new Error('Choose an Oracle connection type.');
    if(mode==='descriptor'&&!database.startsWith('('))throw new Error('Enter a full Oracle TNS descriptor.');
    if(mode==='ezconnect'&&!database.includes('/'))throw new Error('Enter an Easy Connect address such as host:1521/service.');
    if((mode==='service'||mode==='sid'||mode==='alias')&&(database.includes('/')||database.startsWith('(')))throw new Error('Choose Easy Connect or TNS Descriptor for this address.');
    if(/\(\s*(?:password|access_token)\s*=/i.test(database))throw new Error('Enter credentials in the password field, not in the Oracle descriptor.');
  }
  const endpoint=serverDriver==='oracle'?oracleEndpoint(database,mode==='alias'?'alias':mode==='sid'?'sid':'service',host,port):{host,port,database:database||'default'};
  const ssl=get('ssl')==='verifyFull'?'verifyFull':'prefer';
  const password=get('password');
  let ssh:Ssh|undefined;
  let sshSecret:string|undefined;
  if(value.sshEnabled===true){
    const sshHost=get('sshHost').trim();
    const sshUser=get('sshUser').trim();
    const rawSshPort=get('sshPort').trim();
    const sshPort=rawSshPort?Number(rawSshPort):22;
    const rawAuth=get('sshAuth');
    const auth=rawAuth==='password'||rawAuth==='keyPair'?rawAuth:'openSsh';
    const keyFile=get('sshKeyFile').trim();
    if(!sshHost)throw new Error('Enter an SSH tunnel host.');
    if(!Number.isInteger(sshPort)||sshPort<1||sshPort>65535)throw new Error('Enter an SSH port between 1 and 65535.');
    if(serverDriver==='oracle'&&(!endpoint.host||endpoint.database.startsWith('(')))
      throw new Error('For Oracle over SSH use a service name, SID or Easy Connect host. TNS aliases and descriptors cannot be forwarded.');
    if(!sshUser)throw new Error('Enter an SSH username.');
    if(auth==='keyPair'&&!keyFile)throw new Error('Choose an SSH private key file.');
    ssh={enabled:true,host:sshHost,port:sshPort,user:sshUser,auth,keyFile};
    const rawSecret=get('sshSecret');
    sshSecret=rawSecret||(value.clearSshSecret===true?'':undefined);
  }
  return {
    source:{...base,...endpoint,driver:serverDriver,user:user||'default',ssl,...(ssh?{ssh}:{})},
    password:password||(value.clearPassword===true?'':undefined),
    sshSecret
  };
}
