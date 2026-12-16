import * as vscode from 'vscode';
import {startGateway} from './gateway';
import {workspaceKey} from './protocol';
import {agentService,eligible,grantFor,type AgentHost,type Grant} from './service';
import type {Source} from '../sidecar';

const stateKey='db.agentGrants.v1';
const setting='vscode-db.agent.enabled';

function localRoot() {
  const folders=vscode.workspace.workspaceFolders;
  if(!vscode.workspace.isTrusted||vscode.env.remoteName||!['linux','darwin'].includes(process.platform)||
     folders?.length!==1||folders[0].uri.scheme!=='file')return;
  return folders[0].uri.fsPath;
}

// Never read the merged setting: .vscode/settings.json must not opt a user in.
const enabled=()=>vscode.workspace.getConfiguration('vscode-db').inspect<boolean>('agent.enabled')?.globalValue===true;

export function registerAgent(context:vscode.ExtensionContext,options:Omit<AgentHost,'root'|'grants'> & {
  loadProfiles:()=>Promise<Source[]>;
}) {
  let gateway:vscode.Disposable|undefined;
  let generation=0;
  const grants=()=>context.workspaceState.get<Grant[]>(stateKey,[]);
  const root=()=>context.storageUri&&enabled()?localRoot():undefined;
  const stop=()=>{generation++;gateway?.dispose();gateway=undefined;};
  const refresh=()=>{
    stop();
    const folder=root();
    if(!folder)return;
    const epoch=generation;
    const handler=agentService(folder,{
      ...options,grants,root:()=>epoch===generation?root():undefined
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
      const current=grants(),next=current.filter(grant=>!ids.includes(grant.id));
      if(current.length!==next.length)await context.workspaceState.update(stateKey,next);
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
