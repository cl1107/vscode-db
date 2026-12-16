import * as vscode from 'vscode';
import {startGateway} from './gateway';
import {AgentError,workspaceKey} from './protocol';
import {agentService,eligible,eligibleForSql,grantFor,type AgentHost,type AgentSqlExecutor,type AgentSqlGrant,type Grant} from './service';
import {driverLabels,type Source} from '../sidecar';

const stateKey='db.agentGrants.v1';
const sqlStateKey='db.agentSqlGrants.v1';
const setting='vscode-db.agent.enabled';

function localRoot() {
  const folders=vscode.workspace.workspaceFolders;
  if(!vscode.workspace.isTrusted||vscode.env.remoteName||!['linux','darwin'].includes(process.platform)||
     folders?.length!==1||folders[0].uri.scheme!=='file')return;
  return folders[0].uri.fsPath;
}

// Never read the merged setting: .vscode/settings.json must not opt a user in.
const enabled=()=>vscode.workspace.getConfiguration('vscode-db').inspect<boolean>('agent.enabled')?.globalValue===true;

export function registerAgent(context:vscode.ExtensionContext,options:Omit<AgentHost,'root'|'grants'|'sql'> & {
  loadProfiles:()=>Promise<Source[]>;
  sql?:Pick<AgentSqlExecutor,'execute'|'supports'>;
}) {
  let gateway:vscode.Disposable|undefined;
  let generation=0;
  const grants=()=>context.workspaceState.get<Grant[]>(stateKey,[]);
  let sqlGrants=context.workspaceState.get<AgentSqlGrant[]>(sqlStateKey,[]);
  let sqlGrantsRevision=0;
  let sqlSave=Promise.resolve();
  let confirmationVisible=false;
  const persistSqlGrants=(revision:number,values:AgentSqlGrant[])=>{
    const result=sqlSave.then(async()=>{
      if(revision!==sqlGrantsRevision)return false;
      await context.workspaceState.update(sqlStateKey,values);
      if(revision!==sqlGrantsRevision)return false;
      sqlGrants=values;
      return true;
    });
    sqlSave=result.then(()=>{},()=>{});
    return result;
  };
  const isolated=options.sql;
  const sql:AgentSqlExecutor|undefined=isolated&&{
    ...isolated,
    grants:()=>sqlGrants,
    confirm:async(source,request)=>{
      if(confirmationVisible)throw new AgentError('BUSY','Dismiss the previous Agent SQL approval in VS Code first.');
      confirmationVisible=true;
      try{
        const action=request.write?'Run with write access':'Run read-only';
        const summary=request.write?'Run Agent SQL with write access? Changes may commit immediately.':'Run Agent SQL in an isolated read-only session?';
        const detail=`Profile: ${source.name}
Driver: ${driverLabels[source.driver]}
Connection ID: ${source.id}

SQL may be recorded in local sidecar history. Do not put secrets in it.

Exact SQL:
${request.sql}`;
        return await vscode.window.showWarningMessage(summary,{modal:true,detail},action)===action;
      }finally{confirmationVisible=false;}
    }
  };
  const root=()=>context.storageUri&&enabled()?localRoot():undefined;
  const stop=()=>{generation++;gateway?.dispose();gateway=undefined;};
  const refresh=()=>{
    stop();
    const folder=root();
    if(!folder)return;
    const epoch=generation;
    const handler=agentService(folder,{
      ...options,grants,sql,root:()=>epoch===generation?root():undefined
    });
    void startGateway(folder,handler).then(server=>{
      if(epoch!==generation||root()!==folder)server.dispose();
      else gateway=server;
    }).catch(()=>{
      if(epoch===generation)void vscode.window.showWarningMessage('VS Code DB: Could not start the local Agent gateway. Check folder access and reload the window.');
    });
  };
  context.subscriptions.push(
    {dispose:stop},
    vscode.workspace.onDidChangeConfiguration(event=>{if(event.affectsConfiguration(setting))refresh();}),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh),
    vscode.workspace.onDidGrantWorkspaceTrust(refresh)
  );
  refresh();

  return {
    async revoke(ids:readonly string[]){
      // Invalidate even a permission picker currently showing an old version
      // of the profile. Revoke in memory before any new credentials are set.
      const revision=++sqlGrantsRevision;
      sqlGrants=sqlGrants.filter(grant=>!ids.includes(grant.id));
      const current=grants(),next=current.filter(grant=>!ids.includes(grant.id));
      const [saved]=await Promise.all([
        persistSqlGrants(revision,sqlGrants),
        current.length!==next.length?context.workspaceState.update(stateKey,next):undefined
      ]);
      if(!saved)throw new Error('Agent SQL permissions changed. Retry this connection action.');
    },
    async manageSql(){
      const folder=root();
      if(!folder)throw new Error('Enable Agent access in User settings and open a single trusted local folder on macOS or Linux.');
      const revision=sqlGrantsRevision;
      const key=await workspaceKey(folder);
      const profiles=(await options.loadProfiles()).filter(s=>eligibleForSql(s,options.workspace));
      const items=profiles.flatMap(source=>(['read','write'] as const).flatMap(mode=>{
        const grant={...grantFor(key,source),mode};
        const picked=sqlGrants.some(g=>g.mode===grant.mode&&g.fingerprint===grant.fingerprint);
        // Only offer enforceable modes. Keep existing grants visible for
        // revocation if a different sidecar build is now active.
        const supported=(!source.readOnly||mode==='read')&&isolated?.supports(source,mode==='write');
        if(!picked&&!supported)return [];
        return [{
          label:(mode==='write'?'Allow writable SQL: ':'Allow read-only SQL: ')+source.name,
          description:source.driver+' · '+source.id+(supported?'':' · Currently unavailable'),
          grant,picked
        }];
      }));
      if(!items.length){
        void vscode.window.showInformationMessage('VS Code DB: No linked profile has isolated Agent SQL available on this sidecar.');
        return;
      }
      const picks=await vscode.window.showQuickPick(items,{
        title:'Agent SQL Permissions for This Workspace',
        placeHolder:'Select modes per profile. Running SQL always requires a separate confirmation. Uncheck to revoke.',
        canPickMany:true
      });
      if(!picks)return;
      const latest=(await options.loadProfiles()).filter(source=>eligibleForSql(source,options.workspace));
      if(root()!==folder||key!==await workspaceKey(folder)||revision!==sqlGrantsRevision||
        picks.some(({grant})=>!latest.some(s=>s.id===grant.id&&grantFor(key,s).fingerprint===grant.fingerprint)))
        throw new Error('Workspace or a database profile changed. Manage Agent SQL permissions again.');
      if(!await persistSqlGrants(++sqlGrantsRevision,picks.map(item=>item.grant)))
        throw new Error('Agent SQL permissions changed. Open the picker again.');
      void vscode.window.showInformationMessage(picks.length
        ?'VS Code DB: Agent SQL permissions saved. Review each SQL request in VS Code before it runs.'
        :'VS Code DB: All Agent SQL permissions revoked for this workspace.');
    },
    async manage(){
      const folder=localRoot();
      if(!folder||!context.storageUri)throw new Error('Open a single trusted local workspace folder on macOS or Linux to manage Agent access.');
      if(!enabled()){
        const action=await vscode.window.showInformationMessage('Agent access is off. Enable vscode-db.agent.enabled in User settings, then manage connections here.','Open Settings');
        if(action)await vscode.commands.executeCommand('workbench.action.openSettings',setting);
        return;
      }
      const key=await workspaceKey(folder);
      const profiles=(await options.loadProfiles()).filter(s=>eligible(s,options.workspace));
      if(!profiles.length){
        void vscode.window.showInformationMessage('VS Code DB: Save a read-only connection and link it to this workspace first.');
        return;
      }
      const items=profiles.map(source=>{
        const grant=grantFor(key,source);
        return {label:source.name,description:source.driver+' · '+source.id,grant,
          picked:grants().some(g=>g.fingerprint===grant.fingerprint)};
      });
      const picks=await vscode.window.showQuickPick(items,{
        title:'Agent Access: Share Catalog Metadata with Local Processes Running as You',
        placeHolder:'Select linked read-only profiles. Uncheck all to revoke access. No SQL or row data.',
        canPickMany:true
      });
      if(!picks)return;
      if(root()!==folder||key!==await workspaceKey(folder))throw new Error('Workspace changed. Manage Agent connections again.');
      await context.workspaceState.update(stateKey,picks.map(item=>item.grant));
      void vscode.window.showInformationMessage(picks.length
        ?'VS Code DB: Agent metadata enabled for '+picks.length+' connection(s). Expand each connection in the database tree before use.'
        :'VS Code DB: All Agent connection access revoked for this workspace.');
    }
  };
}
