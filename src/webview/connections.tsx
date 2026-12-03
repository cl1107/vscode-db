import {useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import type {Source} from '../sidecar';
import './connections.css';

declare function acquireVsCodeApi():{postMessage(message:object):void};
const vscode=acquireVsCodeApi();
const drivers={mysql:'MySQL / MariaDB',oracle:'Oracle',postgres:'PostgreSQL',sqlite:'SQLite'};
const defaults={mysql:'3306',oracle:'1521',postgres:'5432',sqlite:''};
type Driver=keyof typeof drivers;
type Draft={name:string;driver:Driver;host:string;port:string;database:string;user:string;password:string;clearPassword:boolean;file:string;ssl:'prefer'|'verifyFull';readOnly:boolean;oracleMode:'service'|'alias'|'ezconnect'|'descriptor'};
function draftOf(source:Source|null):Draft{
  const driver=source?.driver??'mysql';
  const base:Draft={name:source?.name??'',driver,host:'localhost',port:defaults[driver],database:'',user:'',password:'',clearPassword:false,file:'',ssl:'prefer',readOnly:source?.readOnly??true,oracleMode:'service'};
  if(!source)return base;
  if(source.driver==='sqlite')return {...base,file:source.file};
  return {...base,host:source.host,port:String(source.port),database:source.database,user:source.user,ssl:source.ssl,
    oracleMode:source.driver!=='oracle'?'service':source.database.startsWith('(')?'descriptor':source.database.includes('/')?'ezconnect':!source.host?'alias':'service'};
}
function Connection({source}:{source:Source|null}){
  const [draft,set]=useState(()=>draftOf(source));
  const [busy,setBusy]=useState<'test'|'save'>();
  const [status,setStatus]=useState<{ok:boolean;text:string}>();
  function update<K extends keyof Draft>(key:K,value:Draft[K]){
    set(d=>({...d,[key]:value}));setStatus(undefined);
  }
  useEffect(()=>{
    const receive=(event:MessageEvent<unknown>)=>{
      const message=event.data;
      if(typeof message!=='object'||message===null||!('action' in message))return;
      if(message.action==='file'&&'file' in message&&typeof message.file==='string')update('file',message.file);
      if(message.action==='status'&&'text' in message&&typeof message.text==='string'&&'ok' in message&&typeof message.ok==='boolean'){
        setStatus({ok:message.ok,text:message.text});setBusy(undefined);
      }
    };
    window.addEventListener('message',receive);
    return ()=>window.removeEventListener('message',receive);
  },[]);
  function submit(action:'test'|'save'){
    if(busy)return;
    setStatus(undefined);setBusy(action);vscode.postMessage({action,draft});
  }
  const oracle=draft.driver==='oracle',sqlite=draft.driver==='sqlite';
  const address=!oracle||draft.oracleMode==='service';
  const dbLabel=!oracle?'Database':{service:'Service name',alias:'TNS alias',ezconnect:'Easy Connect address',descriptor:'TNS descriptor'}[draft.oracleMode];
  return <main>
    <header><h1>{source?'Edit Database Connection':'Add Database Connection'}</h1><p>To check your settings, select Test Connection. A failed test leaves the form intact.</p></header>
    <form noValidate onSubmit={event=>{event.preventDefault();submit('save');}}>
      <fieldset disabled={!!busy}>
        <legend>Connection</legend>
        <div className="fields">
          <label>Connection name<input value={draft.name} onChange={e=>update('name',e.target.value)} autoFocus placeholder="e.g. Test database"/></label>
          <label>Driver<select value={draft.driver} onChange={e=>{const driver=e.target.value;if(driver==='mysql'||driver==='postgres'||driver==='oracle'||driver==='sqlite'){set(d=>({...d,driver,port:defaults[driver],password:'',clearPassword:false}));setStatus(undefined);}}}>{Object.entries(drivers).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
          {sqlite?<label className="wide">Database file<span className="file"><input value={draft.file} onChange={e=>update('file',e.target.value)} placeholder="Absolute path to an existing database"/><button type="button" className="secondary" onClick={()=>vscode.postMessage({action:'browse'})}>Browse…</button></span></label>:<>
            {oracle&&<label className="wide">Connection type<select value={draft.oracleMode} onChange={e=>{const mode=e.target.value;if(mode==='service'||mode==='alias'||mode==='ezconnect'||mode==='descriptor')update('oracleMode',mode);}}><option value="service">Service name</option><option value="alias">TNS alias</option><option value="ezconnect">Easy Connect</option><option value="descriptor">TNS descriptor</option></select></label>}
            {address&&<><label>Host<input value={draft.host} onChange={e=>update('host',e.target.value)} spellCheck={false}/></label>
            <label>Port<input value={draft.port} onChange={e=>update('port',e.target.value)} inputMode="numeric"/></label></>}
            <label className="wide">{dbLabel}{oracle&&draft.oracleMode==='descriptor'?<textarea value={draft.database} onChange={e=>update('database',e.target.value)} rows={4} spellCheck={false}/>:<input value={draft.database} onChange={e=>update('database',e.target.value)} spellCheck={false}/>}
            {oracle&&draft.oracleMode==='alias'&&<small>Set VS Code DB: Oracle Tns Admin to the folder that contains tnsnames.ora.</small>}</label>
            <label>Username<input value={draft.user} onChange={e=>update('user',e.target.value)} autoComplete="off"/></label>
            <label>Password<input type="password" disabled={draft.clearPassword} value={draft.password} onChange={e=>update('password',e.target.value)} autoComplete="new-password" placeholder={source?'Leave blank to keep saved password for the same target':''}/></label>
            {source&&source.driver!=='sqlite'&&<label className="wide checkbox"><input type="checkbox" checked={draft.clearPassword} onChange={e=>{set(d=>({...d,clearPassword:e.target.checked,password:''}));setStatus(undefined);}}/><span>Forget saved password</span></label>}
            {!oracle&&<label className="wide">TLS mode<select value={draft.ssl} onChange={e=>update('ssl',e.target.value==='verifyFull'?'verifyFull':'prefer')}><option value="prefer">Prefer TLS (may allow plaintext)</option><option value="verifyFull">Verify server certificate and hostname</option></select></label>}
          </>}
          <label className="wide checkbox"><input type="checkbox" checked={draft.readOnly} onChange={e=>update('readOnly',e.target.checked)}/><span>Read-only connection<small>{draft.readOnly?'Prevents writes through this connection.':'Write operations are enabled. Use an account with only the permissions you need.'}</small></span></label>
        </div>
      </fieldset>
      {status&&<p className={status.ok?'success':'error'} role={status.ok?'status':'alert'}>{status.text}</p>}
      <footer><button type="button" className="secondary" disabled={!!busy} onClick={()=>submit('test')}>{busy==='test'?'Testing…':'Test Connection'}</button><div><button type="button" className="secondary" disabled={!!busy} onClick={()=>vscode.postMessage({action:'cancel'})}>Cancel</button><button type="submit" disabled={!!busy}>{busy==='save'?'Saving…':'Save Connection'}</button></div></footer>
    </form>
  </main>;
}
const root=document.getElementById('root'),initial=document.getElementById('initial');
if(root&&initial?.textContent)createRoot(root).render(<Connection source={JSON.parse(initial.textContent)}/>);
