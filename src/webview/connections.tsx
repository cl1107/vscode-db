import {useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import type {Color,Driver,Source,SshAuth} from '../sidecar';
import './connections.css';

declare function acquireVsCodeApi():{postMessage(message:object):void};
const vscode=acquireVsCodeApi();
const driverOptions:Record<Driver,string>={
  mysql:'MySQL / MariaDB',
  postgres:'PostgreSQL',
  oracle:'Oracle',
  sqlite:'SQLite',
  sqlServer:'SQL Server',
  clickhouse:'ClickHouse'
};
const defaults:Record<Driver,string>={
  mysql:'3306',postgres:'5432',oracle:'1521',sqlite:'',sqlServer:'1433',clickhouse:'8123'
};
const colorOptions:{value:''|Color;label:string}[]=[
  {value:'',label:'Default'},
  {value:'red',label:'Red (e.g. Production)'},
  {value:'orange',label:'Orange'},
  {value:'yellow',label:'Yellow'},
  {value:'green',label:'Green'},
  {value:'blue',label:'Blue'},
  {value:'violet',label:'Violet'}
];
type Draft={
  name:string;driver:Driver;host:string;port:string;database:string;user:string;password:string;clearPassword:boolean;
  file:string;ssl:'prefer'|'verifyFull';readOnly:boolean;oracleMode:'service'|'sid'|'alias'|'ezconnect'|'descriptor';
  color:''|Color;comment:string;
  sshEnabled:boolean;sshHost:string;sshPort:string;sshUser:string;sshAuth:SshAuth;sshKeyFile:string;sshSecret:string;clearSshSecret:boolean;
};
function isDriver(v:string):v is Driver{return v in driverOptions;}
function draftOf(source:Source|null):Draft{
  const driver:Driver=source?.driver??'mysql';
  const base:Draft={
    name:source?.name??'',driver,host:'localhost',port:defaults[driver],database:'',user:'',password:'',clearPassword:false,
    file:'',ssl:'prefer',readOnly:source?.readOnly??true,oracleMode:'service',
    color:source?.color??'',comment:source?.comment??'',
    sshEnabled:false,sshHost:'',sshPort:'22',sshUser:'',sshAuth:'openSsh',sshKeyFile:'',sshSecret:'',clearSshSecret:false
  };
  if(!source)return base;
  if(source.driver==='sqlite')return {...base,file:source.file};
  const ssh=source.ssh;
  const isOracleSid=source.driver==='oracle'&&/^sid:/i.test(source.database);
  return {
    ...base,host:source.host,port:String(source.port),database:isOracleSid?source.database.slice(4):source.database,user:source.user,ssl:source.ssl,
    oracleMode:source.driver!=='oracle'?'service':isOracleSid?'sid':source.database.startsWith('(')?'descriptor':source.database.includes('/')?'ezconnect':!source.host?'alias':'service',
    sshEnabled:Boolean(ssh?.enabled),sshHost:ssh?.host??'',sshPort:String(ssh?.port??22),sshUser:ssh?.user??'',
    sshAuth:ssh?.auth??'openSsh',sshKeyFile:ssh?.keyFile??''
  };
}
function Connection({source,workspaceName}:{source:Source|null;workspaceName?:string}){
  const [link,setLink]=useState(Boolean(workspaceName));
  const [draft,set]=useState(()=>draftOf(source));
  const [busy,setBusy]=useState<'test'|'testTunnel'|'save'>();
  const [status,setStatus]=useState<{ok:boolean;text:string}>();
  function update<K extends keyof Draft>(key:K,value:Draft[K]){
    set(d=>({...d,[key]:value}));setStatus(undefined);
  }
  useEffect(()=>{
    const receive=(event:MessageEvent<unknown>)=>{
      const message=event.data;
      if(typeof message!=='object'||message===null||!('action' in message))return;
      if(message.action==='file'&&'file' in message&&typeof message.file==='string')update('file',message.file);
      if(message.action==='keyFile'&&'file' in message&&typeof message.file==='string')update('sshKeyFile',message.file);
      if(message.action==='status'&&'text' in message&&typeof message.text==='string'&&'ok' in message&&typeof message.ok==='boolean'){
        setStatus({ok:message.ok,text:message.text});setBusy(undefined);
      }
    };
    window.addEventListener('message',receive);
    return ()=>window.removeEventListener('message',receive);
  },[]);
  function submit(action:'test'|'testTunnel'|'save'){
    if(busy)return;
    setStatus(undefined);setBusy(action);vscode.postMessage({action,draft,link});
  }
  const oracle=draft.driver==='oracle',sqlite=draft.driver==='sqlite';
  const address=!oracle||draft.oracleMode==='service'||draft.oracleMode==='sid';
  const dbLabel=!oracle?'Database':{service:'Service name',sid:'SID',alias:'TNS alias',ezconnect:'Easy Connect address',descriptor:'TNS descriptor'}[draft.oracleMode];
  const hasExistingSsh=Boolean(source&&source.driver!=='sqlite'&&source.ssh?.enabled);
  return <main>
    <header><h1>{source?'Edit Database Connection':'Add Database Connection'}</h1><p>To check your settings, select Test Connection. A failed test leaves the form intact.</p></header>
    <form noValidate onSubmit={event=>{event.preventDefault();submit('save');}}>
      <fieldset disabled={!!busy}>
        <legend>Connection</legend>
        <div className="fields">
          <label>Connection name<input value={draft.name} onChange={e=>update('name',e.target.value)} autoFocus placeholder="e.g. Test database"/></label>
          <label>Driver<select value={draft.driver} onChange={e=>{const driver=e.target.value;if(isDriver(driver)){set(d=>({...d,driver,port:defaults[driver],password:'',clearPassword:false}));setStatus(undefined);}}}>{Object.entries(driverOptions).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
          {sqlite?<label className="wide">Database file<span className="file"><input value={draft.file} onChange={e=>update('file',e.target.value)} placeholder="Absolute path to an existing database"/><button type="button" className="secondary" onClick={()=>vscode.postMessage({action:'browse'})}>Browse…</button></span></label>:<>
            {oracle&&<label className="wide">Connection type<select value={draft.oracleMode} onChange={e=>{const mode=e.target.value;if(mode==='service'||mode==='sid'||mode==='alias'||mode==='ezconnect'||mode==='descriptor')update('oracleMode',mode);}}><option value="service">Service name</option><option value="sid">SID (legacy)</option><option value="alias">TNS alias</option><option value="ezconnect">Easy Connect</option><option value="descriptor">TNS descriptor</option></select></label>}
            {address&&<><label>Host<input value={draft.host} onChange={e=>update('host',e.target.value)} spellCheck={false}/></label>
            <label>Port<input value={draft.port} onChange={e=>update('port',e.target.value)} inputMode="numeric"/></label></>}
            <label className="wide">{dbLabel}{oracle&&draft.oracleMode==='descriptor'?<textarea value={draft.database} onChange={e=>update('database',e.target.value)} rows={4} spellCheck={false}/>:<input value={draft.database} onChange={e=>update('database',e.target.value)} spellCheck={false} placeholder={draft.driver==='clickhouse'?'default':''}/>}
            {oracle&&draft.oracleMode==='alias'&&<small>Set VS Code DB: Oracle Tns Admin to the folder that contains tnsnames.ora.</small>}</label>
            <label>Username<input value={draft.user} onChange={e=>update('user',e.target.value)} autoComplete="off" placeholder={draft.driver==='clickhouse'?'default':''}/></label>
            <label>Password<input type="password" disabled={draft.clearPassword} value={draft.password} onChange={e=>update('password',e.target.value)} autoComplete="new-password" placeholder={source?'Leave blank to keep saved password for the same target':''}/></label>
            {source&&source.driver!=='sqlite'&&<label className="wide checkbox"><input type="checkbox" checked={draft.clearPassword} onChange={e=>{set(d=>({...d,clearPassword:e.target.checked,password:''}));setStatus(undefined);}}/><span>Forget saved password</span></label>}
            {!oracle&&<label className="wide">TLS mode<select value={draft.ssl} onChange={e=>update('ssl',e.target.value==='verifyFull'?'verifyFull':'prefer')}><option value="prefer">Prefer TLS (may allow plaintext)</option><option value="verifyFull">Verify server certificate and hostname</option></select></label>}
          </>}
          <label>Color<select value={draft.color} onChange={e=>update('color',e.target.value as ''|Color)}>{colorOptions.map(c=><option key={c.value} value={c.value}>{c.label}</option>)}</select></label>
          <label>Comment<input value={draft.comment} onChange={e=>update('comment',e.target.value)} placeholder="Optional note shown in tooltip"/></label>
          {workspaceName&&<label className="wide checkbox"><input type="checkbox" checked={link} onChange={event=>setLink(event.target.checked)}/><span>Link to workspace · {workspaceName}</span></label>}
          {draft.readOnly&&(oracle||draft.driver==='sqlServer')&&<span className="wide">Read-only GUI access is limited to browsing. SQL execution is unavailable.</span>}
          <label className="wide checkbox"><input type="checkbox" checked={draft.readOnly} onChange={e=>update('readOnly',e.target.checked)}/><span>Read-only connection<small>{draft.readOnly?'Prevents writes through this connection.':'Write operations are enabled. Use an account with only the permissions you need.'}</small></span></label>
        </div>
      </fieldset>
      {!sqlite&&<fieldset disabled={!!busy} style={{marginTop:14}}>
        <legend>SSH Tunnel</legend>
        <div className="fields">
          <label className="wide checkbox"><input type="checkbox" checked={draft.sshEnabled} onChange={e=>update('sshEnabled',e.target.checked)}/><span>Connect through SSH tunnel<small>The database host and port above will be reached from the SSH bastion host.</small></span></label>
          {draft.sshEnabled&&<>
            <label>SSH host<input value={draft.sshHost} onChange={e=>update('sshHost',e.target.value)} spellCheck={false} placeholder="bastion.example.com or ~/.ssh/config alias"/></label>
            <label>SSH port<input value={draft.sshPort} onChange={e=>update('sshPort',e.target.value)} inputMode="numeric"/></label>
            <label>SSH user<input value={draft.sshUser} onChange={e=>update('sshUser',e.target.value)} autoComplete="off"/></label>
            <label>Authentication<select value={draft.sshAuth} onChange={e=>{const a=e.target.value;if(a==='openSsh'||a==='password'||a==='keyPair')update('sshAuth',a);}}><option value="openSsh">Default local keys (no config or agent)</option><option value="keyPair">Private key file</option><option value="password">Password</option></select></label>
            {draft.sshAuth==='keyPair'&&<label className="wide">Private key file<span className="file"><input value={draft.sshKeyFile} onChange={e=>update('sshKeyFile',e.target.value)} placeholder="~/.ssh/id_ed25519"/><button type="button" className="secondary" onClick={()=>vscode.postMessage({action:'browseKey'})}>Browse…</button></span></label>}
            {draft.sshAuth!=='openSsh'&&<>
              <label className="wide">{draft.sshAuth==='keyPair'?'Key passphrase (optional)':'SSH password'}<input type="password" disabled={draft.clearSshSecret} value={draft.sshSecret} onChange={e=>update('sshSecret',e.target.value)} autoComplete="new-password" placeholder={hasExistingSsh?'Leave blank to keep saved SSH secret':''}/></label>
              {hasExistingSsh&&<label className="wide checkbox"><input type="checkbox" checked={draft.clearSshSecret} onChange={e=>{set(d=>({...d,clearSshSecret:e.target.checked,sshSecret:''}));setStatus(undefined);}}/><span>Forget saved SSH secret</span></label>}
            </>}
            <div className="wide"><button type="button" className="secondary" disabled={!!busy} onClick={()=>submit('testTunnel')}>{busy==='testTunnel'?'Testing SSH Tunnel…':'Test SSH Tunnel'}</button></div>
          </>}
        </div>
      </fieldset>}
      {status&&<p className={status.ok?'success':'error'} role={status.ok?'status':'alert'}>{status.text}</p>}
      <footer><button type="button" className="secondary" disabled={!!busy} onClick={()=>submit('test')}>{busy==='test'?'Testing…':'Test Connection'}</button><div><button type="button" className="secondary" disabled={!!busy} onClick={()=>vscode.postMessage({action:'cancel'})}>Cancel</button><button type="submit" disabled={!!busy}>{busy==='save'?'Saving…':'Save Connection'}</button></div></footer>
    </form>
  </main>;
}
const root=document.getElementById('root'),initial=document.getElementById('initial');
if(root&&initial?.textContent)createRoot(root).render(<Connection {...JSON.parse(initial.textContent)}/>);
