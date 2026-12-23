import * as vscode from 'vscode';
import {randomUUID} from 'node:crypto';
import {basename} from 'node:path';
import {Sidecar,VERSION,driverLabels,sshNeedsSecret,type Color,type Outcome,type Source,type SourceFolder} from './sidecar';
import {DEFAULT_PROGRESS_DELAY_MS,withDelayedProgress} from './progress';
import {
  SidecarInstallError,SidecarProvisioner,downloadSidecar,findExistingSidecar,resolvePlatformTarget,storageBinaryPath,
  type DownloadProgress,type SupportedPlatformTarget
} from './sidecar-installer';
import {registerAgent} from './agent/host';
import {AgentError} from './agent/protocol';
import {installAgentCli,refreshInstalledAgentCli} from './agent/install-cli';
import {WorkspaceConnections} from './workspace-connections';
import {openConnectionEditor} from './connections';
import {openTable,showTableDdl} from './table';
import {TableActivation,tableKey,tableSelection} from './tree-table-interaction';
import {registerSqlCompletion} from './completion';
import {SqlContexts,type SqlBinding} from './sql-context';
import {SchemaCache,SqlHeaderCodeLensProvider,formatResultSourceLabel,pickSchemaQuickPick,schemaStatusLabel} from './schema-switcher';
import {StatementCodeLenses,lensBindingKey,matchesStatement,type StatementLensTarget,type StatementSpan} from './statement-lens';
import {ConsolesTreeProvider,type ConsoleNode} from './consoles-view';
import {isObjectDocument,openObjectDocument,schemaObjectNodes,tableObjectNodes,type ObjectNode} from './objects';
import {ResultWorkbench} from './results';
import {DatabaseLog} from './db-output';
import {detectUnsafeStatements,formatSql,substituteSqlParameters,uniqueSqlParameters} from './sql-tools';
import {showExplainPlan} from './explain';
import {DIAGRAM_TABLE_LIMIT,buildDiagramFromDetails,type DiagramSourceTable} from './diagram-model';
import {showDiagram} from './diagram';
import {compareSchemas,type SchemaTableSnapshot} from './schema-compare-model';
import {showSchemaCompare} from './schema-compare';
import {
  addFolder,createDatabaseSql,deleteFolder,dropDatabaseSql,dropTableSql,generateTableScript,
  matchesNameSearch,moveSourceToFolder,pruneSourceFromFolders,renameFolder,renameTableSql,truncateTableSql,type ScriptKind
} from './tree-actions';
import {qualifiedName,quoteIdent} from './dialect';

type Node =
  {kind:'folder';folder:SourceFolder} |
  {kind:'source';source:Source} |
  {kind:'schema';source:Source;schema:string} |
  {kind:'table';source:Source;schema:string;table:string;tableKind:string} |
  {kind:'column';source:Source;schema:string;table:string;name:string;dataType:string} |
  {kind:'schemaObjects';source:Source;schema:string} |
  {kind:'tableObjects';source:Source;schema:string;table:string} | ObjectNode;
type SqlTarget={source:Source;binding:SqlBinding};
type Manual={sidecar:Sidecar;revision:number;source:Source;console?:string};
const labels=driverLabels;
const colorTheme:Record<Color,string>={
  red:'charts.red',
  orange:'charts.orange',
  yellow:'charts.yellow',
  green:'charts.green',
  blue:'charts.blue',
  violet:'charts.purple'
};
const settings=()=>vscode.workspace.getConfiguration('vscode-db');
const progressDelay=()=>Math.max(0,Math.min(10_000,Math.floor(settings().get<number>('progressNotificationDelayMs',DEFAULT_PROGRESS_DELAY_MS))));
const errorText=(x:unknown)=>x instanceof Error?x.message:String(x);
const txKey=(source:Source,binding:SqlBinding)=>source.driver==='postgres'&&binding.console?
  JSON.stringify([source.id,binding.console]):source.id;
const formatMb=(bytes:number)=>`${(bytes/(1024*1024)).toFixed(1)} MB`;

export function activate(context:vscode.ExtensionContext) {
  let sidecar:Sidecar|undefined;
  let selectedId:string|undefined;
  let activeQuery:AbortController|undefined;
  const refresh=new vscode.EventEmitter<Node|undefined>();
  const log=new DatabaseLog('VS Code DB: Database Log');
  const workspace=new WorkspaceConnections(context.storageUri?context.workspaceState:undefined);
  const sql=new SqlContexts(context);
  const workbench=new ResultWorkbench(context);
  const untitledResults=new WeakMap<vscode.TextDocument,string>();
  const lastParams=new Map<string,string>();
  context.subscriptions.push(sql,workbench);
  const manual=new Map<string,Manual>();
  const known=new Map<string,Source>();
  const connectedSessions=new Map<string,{revision:number;signature:string;ddlWarmupStarted?:boolean}>();
  const consolesView=new ConsolesTreeProvider(sql,()=>known);
  context.subscriptions.push(consolesView,vscode.window.registerTreeDataProvider('vscode-db.consoles',consolesView));
  let cachedFolders:SourceFolder[]=[];
  let lastSourcesSnapshot='';
  let tableFilter='';
  let sourcesSynced=false;
  let hydrateAttempted=false;
  let hydratePromise:Promise<void>|undefined;
  let warmupTimer:ReturnType<typeof setTimeout>|undefined;
  const schemaCache=new SchemaCache();
  const bar=vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left,41);
  bar.command='vscode-db.bindConnection';
  const schemaBar=vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left,40);
  schemaBar.command='vscode-db.switchSchema';
  const statementLenses=new StatementCodeLenses({
    context:document=>{
      if(!vscode.workspace.isTrusted||!settings().get<boolean>('showStatementCodeLens',true))return;
      const binding=sql.get(document),db=sidecar;
      const source=binding&&known.get(binding.sourceId);
      if(!binding||!source||!workspace.visible(source.id)||!db?.running)return;
      const key=lensBindingKey(binding);
      return {key:JSON.stringify([key,source.driver,db.revision]),binding:key,parse:text=>db.previewStatements(source.id,text)};
    },
    changed:()=>codeLens.refresh()
  });
  const codeLens=new SqlHeaderCodeLensProvider({
    isEnabled:()=>settings().get<boolean>('showEditorCodeLens',true),
    isIgnored:document=>isObjectDocument(document),
    statementLenses:document=>statementLenses.provide(document),
    resolve:document=>{
      const binding=sql.get(document);
      if(!binding)return {kind:'unbound'};
      const src=known.get(binding.sourceId);
      if(!src){
        if(!sourcesSynced&&!hydrateAttempted){
          hydrateKnownSources();
          return {kind:'loading',schema:binding.schema};
        }
        if(hydratePromise)return {kind:'loading',schema:binding.schema};
        return {kind:'unbound'};
      }
      return {kind:'bound',source:src,schema:binding.schema,manualTransaction:manual.has(txKey(src,binding))};
    }
  });
  context.subscriptions.push(
    refresh,log,bar,schemaBar,codeLens,statementLenses,
    vscode.languages.registerCodeLensProvider({language:'sql'},codeLens),
    sql.onDidChange(()=>{updateBar();codeLens.refresh();}),
    {dispose:()=>{if(warmupTimer)clearTimeout(warmupTimer);activeQuery?.abort();sidecar?.dispose();}}
  );
  const provisioner=new SidecarProvisioner();
  let lastInstallAlertAt=0;
  const downloadWithProgress=async (targetPath:string,target:SupportedPlatformTarget):Promise<string>=>{
    const mirrorBaseUrl=settings().get<string>('downloadMirror')?.trim()||undefined;
    log.info('Server',`Downloading VS Code DB server v${VERSION} (${target.os}-${target.arch})${mirrorBaseUrl?` via mirror ${mirrorBaseUrl}`:''}…`);
    return vscode.window.withProgress({
      location:vscode.ProgressLocation.Notification,
      title:`VS Code DB: Installing database server v${VERSION}`,
      cancellable:true
    },async (progress,token)=>{
      const controller=new AbortController();
      const sub=token.onCancellationRequested(()=>controller.abort());
      let lastPercent=0;
      const reportProgress=(state:DownloadProgress)=>{
        switch(state.phase){
          case 'checksum':
            progress.report({message:'Fetching SHA-256 checksum…'});
            break;
          case 'downloading':{
            if(state.totalBytes){
              const percent=Math.min(100,Math.floor((state.receivedBytes/state.totalBytes)*100));
              const increment=Math.max(0,percent-lastPercent);
              lastPercent=percent;
              progress.report({
                increment,
                message:`Downloading ${formatMb(state.receivedBytes)} / ${formatMb(state.totalBytes)} (${percent}%)…`
              });
            }else{
              progress.report({message:`Downloading ${formatMb(state.receivedBytes)}…`});
            }
            break;
          }
          case 'verifying':
            progress.report({message:'Verifying SHA-256 checksum…'});
            break;
          case 'extracting':
            progress.report({message:'Extracting binary…'});
            break;
        }
      };
      try{
        const installed=await downloadSidecar({
          version:VERSION,
          targetPath,
          target,
          mirrorBaseUrl,
          signal:controller.signal,
          onProgress:reportProgress
        });
        log.info('Server',`Installed VS Code DB server v${VERSION} to ${installed}.`);
        return installed;
      }finally{
        sub.dispose();
      }
    });
  };
  const ensureSidecarBinary=(options?:{forceDownload?:boolean;interactive?:boolean}):Promise<string>=>
    provisioner.runSingleFlight(async()=>{
      if(options?.forceDownload){
        const target=resolvePlatformTarget({version:VERSION});
        if(!target.supported)throw new SidecarInstallError('unsupported',target.reason);
        const targetPath=storageBinaryPath(context.globalStorageUri.fsPath,VERSION,target);
        return downloadWithProgress(targetPath,target);
      }
      const resolved=await findExistingSidecar({
        version:VERSION,
        storageDir:context.globalStorageUri.fsPath,
        configuredPath:settings().get<string>('serverPath'),
        extensionPath:context.extensionPath
      });
      switch(resolved.kind){
        case 'found':
          return resolved.path;
        case 'configured-invalid':
          throw new SidecarInstallError('configured-invalid',resolved.reason);
        case 'unsupported':
          throw new SidecarInstallError('unsupported',resolved.reason);
        case 'missing':{
          const mirror=settings().get<string>('downloadMirror')?.trim();
          if(!mirror){
            throw new SidecarInstallError(
              'configured-invalid',
              `Bundled vscode-db-server v${VERSION} (${resolved.target.os}-${resolved.target.arch}) was not found. Install the platform VSIX for ${resolved.target.os}-${resolved.target.arch}, run npm run build:server, or set vscode-db.serverPath / vscode-db.downloadMirror.`
            );
          }
          const autoDownload=settings().get<boolean>('autoDownloadSidecar',true);
          if(!autoDownload&&!options?.interactive){
            const pick=await vscode.window.showInformationMessage(
              `VS Code DB requires database server v${VERSION} (${resolved.target.os}-${resolved.target.arch}). Download it from your configured mirror now?`,
              'Download Now','Set Server Path'
            );
            if(pick==='Set Server Path'){
              void vscode.commands.executeCommand('workbench.action.openSettings','vscode-db.serverPath');
              throw new SidecarInstallError('cancelled','Set VS Code DB: Server Path or configure a download mirror.');
            }
            if(pick!=='Download Now'){
              throw new SidecarInstallError('cancelled','Database server download was skipped.');
            }
          }
          return downloadWithProgress(resolved.targetPath,resolved.target);
        }
      }
    });
  const handleInstallError=(error:SidecarInstallError)=>{
    if(error.code==='cancelled'){
      log.info('Sidecar',error.message);
      return;
    }
    log.error('Sidecar',error.message);
    const now=Date.now();
    if(now-lastInstallAlertAt<1500)return;
    lastInstallAlertAt=now;
    const actions=error.code==='unsupported'||error.code==='configured-invalid'
      ?['Set Server Path','Show Log']
      :error.code==='invalid-mirror'
        ?['Configure Mirror','Show Log']
        :['Retry Download','Configure Mirror','Set Server Path','Show Log'];
    const hint=error.code==='network'
      ?' Check your network/proxy or set vscode-db.downloadMirror.'
      :'';
    void vscode.window.showErrorMessage(`VS Code DB: ${error.message}${hint}`,...actions).then(choice=>{
      if(choice==='Retry Download')void vscode.commands.executeCommand('vscode-db.installSidecar');
      else if(choice==='Configure Mirror')void vscode.commands.executeCommand('workbench.action.openSettings','vscode-db.downloadMirror');
      else if(choice==='Set Server Path')void vscode.commands.executeCommand('workbench.action.openSettings','vscode-db.serverPath');
      else if(choice==='Show Log')log.show(false);
    });
  };
  const newSidecar=(storage:string,workspaceStorage?:string,installed?:string)=>{
    if(!vscode.workspace.isTrusted)throw new Error('VS Code DB is unavailable in Restricted Mode.');
    return new Sidecar({
      binary:installed??(()=>ensureSidecarBinary()),
      storage,workspaceStorage,
      tnsAdmin:settings().get<string>('oracleTnsAdmin')?.trim()
    });
  };
  const engine=()=>sidecar??=newSidecar(context.globalStorageUri.fsPath,context.storageUri?.fsPath);
  const secretKey=(id:string)=>`db.password.${id}`;
  const sshSecretKey=(id:string)=>`db.ssh.${id}`;
  const password=(source:Source)=>source.driver==='sqlite'?Promise.resolve(undefined):context.secrets.get(secretKey(source.id));
  const sshSecret=(source:Source)=>sshNeedsSecret(source)?context.secrets.get(sshSecretKey(source.id)):Promise.resolve(undefined);

  const withSshTrust=async <T>(db:Sidecar,source:Source,attempt:()=>Promise<T>):Promise<T>=>{
    try{return await attempt();}catch(error){
      const data=error instanceof Error&&'data' in error?error.data:undefined;
      if(!data||typeof data!=='object'||!('code' in data)||data.code!=='SSH_HOST_UNTRUSTED'||
          !('fingerprint' in data)||typeof data.fingerprint!=='string')throw error;
      const trust=await vscode.window.showWarningMessage(
        'Trust and record the unknown SSH host key for “'+source.name+'”?',
        {modal:true,detail:errorText(error)},'Trust Host Key'
      );
      if(trust!=='Trust Host Key')throw error;
      await db.trustSshHost(source,data.fingerprint);
      return attempt();
    }
  };
  const runProbe=async <T>(fn:(probe:Sidecar)=>Promise<T>,secrets:(string|undefined)[]):Promise<T>=>{
    const probe=engine();
    try{return await fn(probe);}catch(error){
      let detail=errorText(error);
      for(const s of secrets)if(s)detail=detail.split(s).join('••••••');
      throw new Error(detail);
    }
  };
  const testCandidate=async(source:Source,pass?:string,ssh?:string)=>{
    const [secret,sshSec]=await Promise.all([
      pass===undefined?password(source):Promise.resolve(pass),
      ssh===undefined?sshSecret(source):Promise.resolve(ssh)
    ]);
    return runProbe(probe=>withSshTrust(probe,source,()=>probe.test(source,secret,sshSec)),[secret,sshSec]);
  };
  const testTunnelCandidate=async(source:Source,ssh?:string)=>{
    const sshSec=ssh===undefined?await sshSecret(source):ssh;
    return runProbe(probe=>withSshTrust(probe,source,()=>probe.testTunnel(source,sshSec)),[sshSec]);
  };

  const syncSources=async ()=>{
    const db=engine();
    const [sources,folders]=await Promise.all([db.sources(),db.sourceFolders().catch(()=>[] as SourceFolder[])]);
    const values=sources.filter(source=>workspace.visible(source.id));
    known.clear();
    for(const src of values)known.set(src.id,src);
    const wasSynced=sourcesSynced;
    sourcesSynced=true;
    hydrateAttempted=true;
    cachedFolders=folders;
    const snapshot=JSON.stringify([values,folders]);
    if(!wasSynced||snapshot!==lastSourcesSnapshot){
      lastSourcesSnapshot=snapshot;
      consolesView.refresh();
      updateBar();
      codeLens.refresh();
    }
    return values;
  };
  const hydrateKnownSources=()=>{
    if(sourcesSynced||hydrateAttempted||hydratePromise||!vscode.workspace.isTrusted)return;
    hydrateAttempted=true;
    hydratePromise=(async()=>{
      const resolved=await findExistingSidecar({
        version:VERSION,
        storageDir:context.globalStorageUri.fsPath,
        configuredPath:settings().get<string>('serverPath'),
        extensionPath:context.extensionPath
      });
      if(resolved.kind!=='found')return;
      await syncSources();
    })().catch(()=>{
      // Background hydration stays silent; explicit commands report setup errors.
    }).finally(()=>{
      hydratePromise=undefined;
      updateBar();
      codeLens.refresh();
    });
  };
  const requireVisible=(id:string)=>{
    if(!workspace.visible(id))throw new Error('Choose a connection in the current scope.');
  };
  const connect=async (source:Source,db=engine(),force=false)=>{
    requireVisible(source.id);
    const signature=JSON.stringify(source);
    const cached=connectedSessions.get(source.id);
    if(!force&&db.running&&cached&&cached.revision===db.revision&&cached.signature===signature){
      return;
    }
    const [pass,ssh]=await Promise.all([password(source),sshSecret(source)]);
    await withSshTrust(db,source,()=>db.connect(source,pass,ssh));
    connectedSessions.set(source.id,{revision:db.revision,signature});
  };
  const report=(error:unknown)=>{
    if(error instanceof SidecarInstallError){
      handleInstallError(error);
      return;
    }
    const msg=errorText(error);
    log.error('Extension',msg);
    void vscode.window.showErrorMessage(`VS Code DB: ${msg}`);
  };
  const provider:vscode.TreeDataProvider<Node>={
    onDidChangeTreeData:refresh.event,
    getTreeItem(node) {
      switch(node.kind){
        case 'folder':{
          const item=new vscode.TreeItem(node.folder.name,vscode.TreeItemCollapsibleState.Expanded);
          item.id=`folder:${node.folder.id}`;
          item.contextValue='vscodeDbFolder';
          item.description=`${node.folder.sources.length}`;
          item.iconPath=new vscode.ThemeIcon('folder-library');
          return item;
        }
        case 'source': {
          const item=new vscode.TreeItem(node.source.name,vscode.TreeItemCollapsibleState.Collapsed);
          item.id=node.source.id;
          item.contextValue=node.source.driver==='postgres'?'vscodeDbSourcePostgres':'vscodeDbSource';
          if(workspace.has(node.source.id))item.contextValue+=workspace.defaultId===node.source.id?'Default':'Linked';
          const sshTag=node.source.driver!=='sqlite'&&node.source.ssh?.enabled?' · SSH':'';
          item.description=`${labels[node.source.driver]}${sshTag}${node.source.readOnly?' · read only':''}`;
          if(node.source.id===workspace.defaultId)item.description+=' · Default';
          else if(workspace.scope==='all'&&workspace.has(node.source.id))item.description+=' · Linked';
          if(node.source.comment)item.tooltip=node.source.comment;
          item.iconPath=new vscode.ThemeIcon('database',node.source.color?new vscode.ThemeColor(colorTheme[node.source.color]):undefined);
          return item;
        }
        case 'schema':{
          const item=new vscode.TreeItem(node.schema,vscode.TreeItemCollapsibleState.Collapsed);
          item.id=JSON.stringify([node.source.id,node.schema]);item.contextValue='vscodeDbSchema';item.iconPath=new vscode.ThemeIcon('folder');
          return item;
        }
        case 'table':{
          const item=new vscode.TreeItem(node.table,vscode.TreeItemCollapsibleState.Collapsed);
          item.id=JSON.stringify([node.source.id,node.schema,node.table]);item.contextValue='vscodeDbTable';
          if(node.source.readOnly||!['table','view'].includes(node.tableKind))item.contextValue+='ReadOnly';
          else if(node.tableKind==='view')item.contextValue+='View';
          if(node.tableKind!=='table')item.description=node.tableKind;
          item.tooltip=qualifiedName(node.source.driver,node.schema,node.table);
          item.iconPath=new vscode.ThemeIcon(node.tableKind==='table'?'table':'eye');
          item.command={command:'vscode-db.activateTable',title:'Open Data on Double Click',arguments:[node]};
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
          item.contextValue='vscodeDbColumn';
          item.description=node.dataType;item.iconPath=new vscode.ThemeIcon('symbol-field');return item;
        }
      }
    },
    async getChildren(node):Promise<Node[]> {
      try {
        const db=engine();
        if(!node){
          const sources=await syncSources();
          const grouped=new Set(cachedFolders.flatMap(f=>f.sources));
          const folders=[...workspace.folders(cachedFolders,known)].sort((a,b)=>a.order-b.order).map(folder=>({kind:'folder' as const,folder}));
          const rootSources=sources.filter(s=>!grouped.has(s.id)).map(source=>({kind:'source' as const,source}));
          return [...folders,...rootSources];
        }
        switch(node.kind) {
          case 'folder':{
            const byId=new Map([...known.entries()]);
            return node.folder.sources.map(id=>byId.get(id)).filter((s):s is Source=>Boolean(s)).map(source=>({kind:'source' as const,source}));
          }
          case 'source':await connect(node.source,db);return (await db.schemas(node.source.id)).map(schema=>({kind:'schema',source:node.source,schema}));
          case 'schema':{
            const allTables=await db.tables(node.source.id,node.schema);
            const visibleTables=tableFilter?allTables.filter(x=>matchesNameSearch(x.name,tableFilter)):allTables;
            // Oracle initializes DBMS_METADATA per session. Keep this off the tree's
            // critical path and discard the definition so later DDL is always fresh.
            const session=connectedSessions.get(node.source.id);
            if(node.source.driver==='oracle'&&session?.revision===db.revision&&!session.ddlWarmupStarted&&
                settings().get<boolean>('oracleWarmupTableDdl',true)){
              const first=visibleTables.find(t=>t.kind==='table');
              if(first){
                session.ddlWarmupStarted=true;
                void db.tableCommand('db_ddl',{id:node.source.id,schema:node.schema,table:first.name}).catch(()=>{});
              }
            }
            return [
              ...(!tableFilter&&node.source.driver!=='sqlite'?[{kind:'schemaObjects',source:node.source,schema:node.schema} as const]:[]),
              ...visibleTables.map(x=>({kind:'table' as const,source:node.source,schema:node.schema,table:x.name,tableKind:x.kind}))
            ];
          }
          case 'table':return [
            ...(await db.columns(node.source.id,node.schema,node.table)).map(x=>({kind:'column' as const,source:node.source,schema:node.schema,table:node.table,name:x.name,dataType:x.typeName})),
            {kind:'tableObjects',source:node.source,schema:node.schema,table:node.table}
          ];
          case 'schemaObjects':return schemaObjectNodes(db,{id:node.source.id,schema:node.schema});
          case 'tableObjects':return tableObjectNodes(db,{id:node.source.id,schema:node.schema,table:node.table});
          case 'objectGroup':return node.children;
          case 'catalogObject':
          case 'column':return [];
        }
      }catch(error){
        if(error instanceof SidecarInstallError)handleInstallError(error);
        else log.error('Tree',errorText(error));
        throw new Error(errorText(error));
      }
    }
  };
  const tree=vscode.window.createTreeView('vscode-db.sources',{treeDataProvider:provider,canSelectMany:true});
  const tableActivation=new TableActivation();
  context.subscriptions.push(tree,
    tree.onDidChangeSelection(({selection})=>{
      const table=selection.length===1&&selection[0].kind==='table'?selection[0]:undefined;
      tableActivation.selectionChanged(table?tableKey(table):undefined);
      void vscode.commands.executeCommand('setContext','vscode-db.singleTableSelected',Boolean(table));
    }),
    tree.onDidChangeVisibility(({visible})=>{if(!visible)tableActivation.reset();}),
    vscode.workspace.onDidChangeConfiguration(event=>{
      if(event.affectsConfiguration('workbench.list.openMode'))tableActivation.reset();
    }),
  );
  const updateDescription=()=>{
    const scope=workspace.scope==='workspace'?'Workspace':'All';
    tree.description=[workspace.enabled?scope:'',tableFilter?'Filter: '+tableFilter:''].filter(Boolean).join(' · ')||undefined;
  };
  updateDescription();
  const setTableFilter=(next:string)=>{
    tableFilter=next.trim();
    void vscode.commands.executeCommand('setContext','vscode-db.tableFilterActive',Boolean(tableFilter));
    updateDescription();
    refresh.fire(undefined);
  };
  const register=(name:string,fn:(arg?:Node|ConsoleNode,selected?:readonly Node[])=>unknown)=>{
    context.subscriptions.push(vscode.commands.registerCommand(`vscode-db.${name}`,async (arg?:Node|ConsoleNode,selected?:readonly Node[])=>{
      try{return await fn(arg,selected);}catch(error){report(error);return undefined;}
    }));
  };
  const pickSource=async (node?:Node|ConsoleNode,title='VS Code DB: Choose connection')=>{
    if(node&&'source' in node&&node.source){
      requireVisible(node.source.id);
      return node.source;
    }
    const sources=await syncSources();
    if(!sources.length){
      const message=workspace.scope==='workspace'?'Link a connection to this workspace first.':'Add a connection first.';
      void vscode.window.showInformationMessage('VS Code DB: '+message);
      return;
    }
    const preferred=workspace.defaultId&&known.has(workspace.defaultId)?workspace.defaultId:selectedId;
    const ordered=[...sources].sort((a,b)=>Number(b.id===preferred)-Number(a.id===preferred));
    const pick=await vscode.window.showQuickPick(ordered.map(source=>({label:source.name,description:labels[source.driver]+(source.id===workspace.defaultId?' · Workspace default':''),source})),{title});
    return pick?.source;
  };
  const pickSchemaForSource=async(source:Source,title='VS Code DB: Choose schema')=>{
    const db=engine();
    await connect(source,db);
    const values=await db.schemas(source.id);
    if(!values.length)throw new Error(`No schemas found in “${source.name}”.`);
    if(values.length===1)return values[0];
    const pick=await vscode.window.showQuickPick(values.map(s=>({label:s})),{title});
    return pick?.label;
  };
  const fetchSchemasForSource=async(source:Source):Promise<string[]>=>{
    const db=engine();
    await connect(source,db);
    return db.schemas(source.id);
  };
  function updateBar() {
    const doc=vscode.window.activeTextEditor?.document;
    if(!doc||doc.languageId!=='sql'||isObjectDocument(doc)){bar.hide();schemaBar.hide();return;}
    const binding=sql.get(doc);
    const src=binding?known.get(binding.sourceId):undefined;
    if(binding&&!src&&!sourcesSynced&&!hydrateAttempted){
      hydrateKnownSources();
    }
    const loading=Boolean(binding&&!src&&hydratePromise);
    const pending=Boolean(binding&&src&&manual.has(txKey(src,binding)));
    bar.text=src
      ?`$(database) ${src.name}${pending?' · TX':''}`
      :loading
        ?'$(loading~spin) Loading SQL Connection…'
        :'$(database) Choose SQL Connection';
    bar.tooltip=src?.comment?`${src.comment} — click to change connection`:'Change the connection for this SQL file';
    bar.backgroundColor=src?.color==='red'?new vscode.ThemeColor('statusBarItem.errorBackground'):
      src?.color==='orange'||src?.color==='yellow'?new vscode.ThemeColor('statusBarItem.warningBackground'):undefined;
    bar.show();
    if(src){
      schemaBar.text=`$(symbol-namespace) ${schemaStatusLabel(src,binding?.schema)}`;
      schemaBar.tooltip=`Switch active schema for this SQL editor (${src.name})`;
      schemaBar.show();
    }else{
      schemaBar.hide();
    }
  }
  const pickTarget=async (document:vscode.TextDocument,force=false,node?:Node|ConsoleNode):Promise<SqlTarget|undefined>=>{
    const old=sql.get(document);
    if(old&&!force){
      const cached=sourcesSynced?known.get(old.sourceId):undefined;
      const source=cached??(await syncSources()).find(x=>x.id===old.sourceId);
      if(source)return {source,binding:old};
    }
    const source=await pickSource(node,old?'Rebind SQL File · Choose Connection':undefined);
    if(!source)return;
    let schema=node?.kind==='schema'||node?.kind==='table'?node.schema:undefined;
    if(force&&!schema){
      const choice=await pickSchemaQuickPick({
        source,
        currentSchema:old?.sourceId===source.id?old.schema:workspace.schema(source.id),
        cache:schemaCache,
        fetchSchemas:()=>fetchSchemasForSource(source),
        includeSwitchConnection:false
      });
      if(!choice||choice.kind==='switchConnection')return;
      schema=choice.schema;
      await workspace.rememberSchema(source.id,schema);
    }else if(!schema){
      schema=workspace.schema(source.id);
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
      codeLens.refresh();
      throw new Error('The sidecar restarted. The manual transaction is no longer active; check the database before retrying.');
    }
    return tx;
  };
  const requireNoManual=(id:string)=>{
    if([...manual.values()].some(tx=>tx.source.id===id))throw new Error('Finish the manual transaction and return to auto-commit first.');
  };
  const checkGridWrite=(id:string)=>{
    requireVisible(id);
    requireNoManual(id);
  };
  const changeScope=async(change:()=>Promise<void>)=>{
    if(activeQuery)throw new Error('Wait for the current query to finish.');
    if(manual.size)throw new Error('Finish manual transactions before changing the connection scope.');
    await change();
    updateDescription();
    await syncSources();
    refresh.fire(undefined);
  };
  const agent=registerAgent(context,{
    workspace,
    sidecar:()=>sidecar,
    loadProfiles:()=>engine().sources(),
    busy:id=>Boolean(activeQuery)||[...manual.values()].some(tx=>tx.source.id===id),
    sql:{
      supports:(source,write)=>sidecar?.supportsAgentSql(source,write)===true,
      execute:async(source,input,signal,authorize)=>{
        const db=sidecar;
        if(!db?.running)throw new AgentError('SQL_UNAVAILABLE','Start VS Code DB before running Agent SQL.');
        await authorize();
        const [pass,ssh]=await Promise.all([password(source),sshSecret(source)]).catch(()=>{
          throw new AgentError('SQL_UNAVAILABLE','Could not load the saved database credentials in VS Code.');
        });
        await authorize();
        return db.executeAgentSql(source,input,{password:pass,sshSecret:ssh},signal,authorize);
      }
    },
    active:()=>{
      const document=vscode.window.activeTextEditor?.document;
      if(document?.languageId==='sql'&&!isObjectDocument(document))return sql.get(document);
    }
  });
  register('manageAgentConnections',agent.manage);
  register('manageAgentSqlConnections',agent.manageSql);
  register('installAgentCli',()=>installAgentCli(context));
  void refreshInstalledAgentCli(context).catch(()=>{});
  const linkConnections=async(node?:Node|ConsoleNode,selected?:readonly Node[])=>{
    if(!workspace.enabled)return;
    const targets=selected?.length?selected:node?[node]:[];
    let ids=targets.flatMap(item=>item.kind==='source'?[item.source.id]:[]);
    if(!ids.length){
      const available=(await engine().sources()).filter(source=>!workspace.has(source.id));
      if(!available.length){
        void vscode.window.showInformationMessage('VS Code DB: No more saved connections to link.');
        return;
      }
      const picks=await vscode.window.showQuickPick(available.map(source=>({
        label:source.name,description:labels[source.driver],id:source.id
      })),{canPickMany:true,title:'Link Connections to Workspace'});
      if(!picks?.length)return;
      ids=picks.map(item=>item.id);
    }
    await changeScope(()=>workspace.link(ids));
  };
  register('linkConnections',linkConnections);
  register('connectionScope',async()=>{
    if(!workspace.enabled)return;
    const choice=await vscode.window.showQuickPick([
      {label:'Current Workspace',description:vscode.workspace.name,scope:'workspace' as const},
      {label:'All Connections',scope:'all' as const},
      {label:'$(add) Link Connections…',scope:'link' as const}
    ],{title:'Connection Scope'});
    if(!choice)return;
    const scope=choice.scope;
    if(scope==='link')return linkConnections();
    if(scope!==workspace.scope)await changeScope(()=>workspace.setScope(scope));
  });
  register('unlinkConnections',async(node,selected)=>{
    const targets=selected?.length?selected:node?[node]:[];
    const ids=targets.flatMap(item=>item.kind==='source'&&workspace.has(item.source.id)?[item.source.id]:[]);
    if(!ids.length)return;
    await changeScope(async()=>{
      await agent.revoke(ids);
      await workspace.unlink(ids);
      await sql.forgetSources(ids);
    });
  });
  register('setWorkspaceDefault',async node=>{
    if(node?.kind!=='source')return;
    await workspace.setDefault(node.source.id);
    refresh.fire(undefined);
  });
  register('clearWorkspaceDefault',async()=>{
    await workspace.setDefault(undefined);
    refresh.fire(undefined);
  });
  const connectionEditor=(source?:Source,creating=!source)=>openConnectionEditor(context,{
    workspaceName:creating&&workspace.enabled?vscode.workspace.name:undefined,
    source,
    test:testCandidate,
    testTunnel:testTunnelCandidate,
    save:async(candidate,pass,ssh,link)=>{
      if(link&&manual.size)throw new Error('Finish manual transactions before linking a new connection.');
      if(activeQuery)throw new Error('Wait for the current query to finish.');
      requireNoManual(candidate.id);
      await agent.revoke([candidate.id]);
      const db=engine(),key=secretKey(candidate.id),sshKey=sshSecretKey(candidate.id);
      const oldPass=await context.secrets.get(key),oldSsh=await context.secrets.get(sshKey);
      const changePass=candidate.driver==='sqlite'||pass!==undefined;
      const changeSsh=!sshNeedsSecret(candidate)||ssh!==undefined;
      if(changePass){
        if(candidate.driver!=='sqlite'&&pass)await context.secrets.store(key,pass);
        else await context.secrets.delete(key);
      }
      if(changeSsh){
        if(sshNeedsSecret(candidate)&&ssh)await context.secrets.store(sshKey,ssh);
        else await context.secrets.delete(sshKey);
      }
      try{await db.saveSource(candidate,creating?null:source);}catch(error){
        if(changePass){if(oldPass!==undefined)await context.secrets.store(key,oldPass);else await context.secrets.delete(key);}
        if(changeSsh){if(oldSsh!==undefined)await context.secrets.store(sshKey,oldSsh);else await context.secrets.delete(sshKey);}
        throw error;
      }
      if(link){
        await workspace.link([candidate.id]);
        updateDescription();
      }
      schemaCache.invalidate(candidate.id);
      connectedSessions.delete(candidate.id);
      await syncSources();
      selectedId=candidate.id;
      log.info(candidate.name,`Saved ${labels[candidate.driver]} connection.`);
      refresh.fire(undefined);updateBar();codeLens.refresh();
    }
  });

  // --- Connection & Folder commands ---
  register('add',()=>connectionEditor());
  register('edit',async node=>{const source=await pickSource(node);if(source)connectionEditor(source);});
  register('duplicate',async node=>{
    const source=await pickSource(node,'VS Code DB: Choose connection to duplicate');
    if(!source)return;
    const clone:Source={...source,id:randomUUID(),name:`${source.name} (Copy)`};
    connectionEditor(clone,true);
  });
  register('remove',async node=>{
    const source=await pickSource(node); if(!source)return;
    if(activeQuery)throw new Error('Wait for the current query to finish.');
    requireNoManual(source.id);
    const answer=await vscode.window.showWarningMessage(`Delete “${source.name}” and its saved credentials from all workspaces? Database data will be preserved.`,{modal:true},'Remove');
    if(answer!=='Remove')return;
    const db=engine();
    await agent.revoke([source.id]);
    await db.removeSource(source.id,source);
    await context.secrets.delete(secretKey(source.id));
    await context.secrets.delete(sshSecretKey(source.id));
    if(cachedFolders.some(f=>f.sources.includes(source.id))){
      const current=await db.sourceFolders();
      cachedFolders=pruneSourceFromFolders(current,source.id);
      await db.saveSourceFolders(cachedFolders,current).catch(report);
    }
    await workspace.unlink([source.id]);
    await sql.forgetSources([source.id]);
    schemaCache.invalidate(source.id);
    connectedSessions.delete(source.id);
    known.delete(source.id);
    if(selectedId===source.id)selectedId=undefined;
    log.info(source.name,'Connection removed.');
    refresh.fire(undefined);updateBar();codeLens.refresh();
  });
  register('testConnection',async node=>{
    const source=await pickSource(node);if(!source)return;
    const version=await withDelayedProgress({title:`Testing ${source.name}`,delayMs:progressDelay()},()=>testCandidate(source));
    log.info(source.name,`Connection test succeeded (${version}).`);
    void vscode.window.showInformationMessage(`VS Code DB: ${source.name} connected (${version}).`);
    return true;
  });
  register('newFolder',async()=>{
    const name=await vscode.window.showInputBox({title:'VS Code DB: New Connection Folder',prompt:'Folder name',placeHolder:'e.g. Production, Staging'});
    if(!name)return;
    const db=engine();
    const current=await db.sourceFolders();
    const next=addFolder(current,randomUUID(),name);
    await db.saveSourceFolders(next,current);
    cachedFolders=next;
    refresh.fire(undefined);
  });
  register('renameFolder',async node=>{
    if(node?.kind!=='folder')return;
    const name=await vscode.window.showInputBox({title:'VS Code DB: Rename Folder',value:node.folder.name});
    if(!name||name.trim()===node.folder.name)return;
    const db=engine();
    const current=await db.sourceFolders();
    const next=renameFolder(current,node.folder.id,name);
    await db.saveSourceFolders(next,current);
    cachedFolders=next;
    refresh.fire(undefined);
  });
  register('deleteFolder',async node=>{
    if(node?.kind!=='folder')return;
    const answer=await vscode.window.showWarningMessage(`Delete folder “${node.folder.name}”? Connections inside will move back to the root.`,{modal:true},'Delete Folder');
    if(answer!=='Delete Folder')return;
    const db=engine();
    const current=await db.sourceFolders();
    const next=deleteFolder(current,node.folder.id);
    await db.saveSourceFolders(next,current);
    cachedFolders=next;
    refresh.fire(undefined);
  });
  register('moveToFolder',async node=>{
    const source=await pickSource(node,'VS Code DB: Choose connection to move');
    if(!source)return;
    const db=engine();
    const folders=await db.sourceFolders();
    const choices:[{label:string;folderId?:string},...{label:string;folderId?:string}[]]=[
      {label:'$(root-folder) Root (no folder)',folderId:undefined},
      ...folders.map(f=>({label:`$(folder-library) ${f.name}`,folderId:f.id}))
    ];
    const picked=await vscode.window.showQuickPick(choices,{title:`Move “${source.name}” to Folder`});
    if(!picked)return;
    const next=moveSourceToFolder(folders,source.id,picked.folderId);
    await db.saveSourceFolders(next,folders);
    cachedFolders=next;
    refresh.fire(undefined);
  });

  // --- PostgreSQL Database Management ---
  register('createDatabase',async node=>{
    const source=await pickSource(node);if(!source)return;
    if(source.driver!=='postgres')throw new Error('Create Database is currently supported for PostgreSQL connections.');
    if(source.readOnly)throw new Error('This connection is read-only.');
    const name=await vscode.window.showInputBox({title:`Create Database on ${source.name}`,prompt:'New database name'});
    if(!name?.trim())return;
    const stmt=createDatabaseSql(name.trim());
    const answer=await vscode.window.showWarningMessage(`Execute:\n${stmt}`,{modal:true},'Create Database');
    if(answer!=='Create Database')return;
    const db=engine();
    await connect(source,db);
    await db.createDatabase(source.id,'',stmt);
    schemaCache.invalidate(source.id);
    log.info(source.name,`Created database ${name.trim()}.`);
    void vscode.window.showInformationMessage(`VS Code DB: Database “${name.trim()}” created.`);
    refresh.fire(undefined);
  });
  register('dropDatabase',async node=>{
    const source=await pickSource(node);if(!source)return;
    if(source.driver!=='postgres')throw new Error('Drop Database is currently supported for PostgreSQL connections.');
    if(source.readOnly)throw new Error('This connection is read-only.');
    const db=engine();
    await connect(source,db);
    const list=await db.databases(source.id);
    const candidates=list.names.filter(d=>d!==list.current);
    if(!candidates.length)throw new Error('No other databases available to drop.');
    const pick=await vscode.window.showQuickPick(candidates.map(d=>({label:d})),{title:`Drop Database on ${source.name}`});
    if(!pick)return;
    const stmt=dropDatabaseSql(pick.label);
    const answer=await vscode.window.showWarningMessage(`Permanently drop database “${pick.label}”?\n${stmt}`,{modal:true},'Drop Database');
    if(answer!=='Drop Database')return;
    await db.dropDatabase(source.id,pick.label,stmt);
    schemaCache.invalidate(source.id);
    log.warn(source.name,`Dropped database ${pick.label}.`);
    void vscode.window.showInformationMessage(`VS Code DB: Database “${pick.label}” dropped.`);
    refresh.fire(undefined);
  });

  // --- Core & Utility commands ---
  register('check',async()=>{
    await engine().start();await syncSources();refresh.fire(undefined);updateBar();
    log.info('Server',`VS Code DB server v${VERSION} is ready.`);
    void vscode.window.showInformationMessage(`VS Code DB: Database server v${VERSION} is ready.`);
    return true;
  });
  register('installSidecar',async()=>{
    if(activeQuery||manual.size)throw new Error('Finish active queries and manual transactions before reinstalling the server.');
    if(!vscode.workspace.isTrusted)throw new Error('VS Code DB is unavailable in Restricted Mode.');
    const configured=settings().get<string>('serverPath')?.trim();
    if(configured){
      const answer=await vscode.window.showWarningMessage(
        `vscode-db.serverPath is set to "${configured}". Clear it and download the managed sidecar v${VERSION}?`,
        {modal:true},'Clear & Download'
      );
      if(answer!=='Clear & Download')return false;
      await settings().update('serverPath','',vscode.ConfigurationTarget.Global);
    }
    if(activeQuery||manual.size)throw new Error('The server is busy. Finish active work first.');
    await sidecar?.stop();
    sidecar=undefined;
    connectedSessions.clear();
    schemaCache.invalidate();
    hydrateAttempted=false;
    const installed=await ensureSidecarBinary({forceDownload:true,interactive:true});
    sidecar=newSidecar(context.globalStorageUri.fsPath,context.storageUri?.fsPath,installed);
    await sidecar.start();
    await syncSources();
    refresh.fire(undefined);
    updateBar();codeLens.refresh();
    void vscode.window.showInformationMessage(`VS Code DB: Database server v${VERSION} installed and ready.`);
    return true;
  });
  register('showOutput',()=>log.show(false));
  register('refresh',()=>{sidecar?.invalidateCatalog();schemaCache.invalidate();refresh.fire(undefined);});
  register('refreshNode',node=>{
    if(node?.kind!=='source'&&node?.kind!=='schema'&&node?.kind!=='table')return;
    sidecar?.invalidateCatalog();
    schemaCache.invalidate(node.source.id);
    refresh.fire(node);
  });
  register('filterTables',async()=>{
    const value=await vscode.window.showInputBox({
      title:'VS Code DB: Filter Tables in Tree',
      prompt:'Filter tables by name (space-separated keywords; leave empty to clear)',
      value:tableFilter,
      placeHolder:'e.g. user, order_item'
    });
    if(value===undefined)return;
    setTableFilter(value);
  });
  register('clearTableFilter',()=>setTableFilter(''));
  register('searchTables',async node=>{
    const selectedNode=node??tree.selection[0];
    const source=selectedNode&&'source' in selectedNode&&selectedNode.source
      ?selectedNode.source
      :await pickSource(undefined,'VS Code DB: Choose connection to search tables');
    if(!source)return;
    const scopedSchema=node?.kind==='schema'?node.schema:undefined;
    const db=engine();
    type TablePickItem=vscode.QuickPickItem&{schema:string;table:string;tableKind:string};
    const items=await withDelayedProgress({
      title:`Loading tables from ${source.name}${scopedSchema?'.'+scopedSchema:''}`,
      delayMs:progressDelay()
    },async()=>{
      await connect(source,db);
      const schemas=scopedSchema?[scopedSchema]:await db.schemas(source.id);
      const out:TablePickItem[]=[];
      const concurrency=6;
      const ddlButton:vscode.QuickInputButton={iconPath:new vscode.ThemeIcon('file-code'),tooltip:'Show Table DDL'};
      for(let i=0;i<schemas.length;i+=concurrency){
        const chunk=schemas.slice(i,i+concurrency);
        const settled=await Promise.all(chunk.map(async schema=>{
          try{return {schema,tables:await db.tables(source.id,schema)};}
          catch{return {schema,tables:[]};}
        }));
        for(const {schema,tables} of settled){
          for(const t of tables){
            out.push({
              label:`$(${t.kind==='table'?'table':'eye'}) ${t.name}`,
              description:`${schema} · ${t.kind}`,
              schema,
              table:t.name,
              tableKind:t.kind,
              buttons:[ddlButton]
            });
          }
        }
      }
      return out;
    });
    if(!items.length){
      void vscode.window.showInformationMessage(`VS Code DB: No tables found in ${source.name}${scopedSchema?'.'+scopedSchema:''}.`);
      return;
    }
    const qp=vscode.window.createQuickPick<TablePickItem>();
    qp.title=`Search Tables · ${source.name}${scopedSchema?'.'+scopedSchema:''}`;
    qp.placeholder='Type table or view name to search (Enter to open data)';
    qp.matchOnDescription=true;
    qp.items=items;
    let handled=false;
    qp.onDidAccept(()=>{
      const picked=qp.selectedItems[0];
      if(!picked||handled)return;
      handled=true;
      qp.hide();
      void openTable({context,db,source,schema:picked.schema,table:picked.table,tableKind:picked.tableKind,beforeWrite:()=>checkGridWrite(source.id)}).catch(report);
    });
    qp.onDidTriggerItemButton(e=>{
      if(handled)return;
      handled=true;
      qp.hide();
      void showTableDdl({context,db,source,schema:e.item.schema,table:e.item.table,tableKind:e.item.tableKind}).catch(report);
    });
    qp.onDidHide(()=>qp.dispose());
    qp.show();
  });
  register('reset',async()=>{
    if(manual.size){
      const answer=await vscode.window.showWarningMessage('Stopping the sidecar closes all connections and rolls back uncommitted work.',{modal:true},'Stop');
      if(answer!=='Stop')return;
    }
    activeQuery?.abort();sidecar?.dispose();sidecar=undefined;manual.clear();connectedSessions.clear();schemaCache.invalidate();updateBar();codeLens.refresh();
    log.info('Sidecar','Sidecar stopped.');
  });
  register('disconnect',async node=>{
    const source=await pickSource(node);if(!source)return;
    if(activeQuery)throw new Error('Wait for the current query to finish.');
    requireNoManual(source.id);
    await engine().disconnect(source.id);
    connectedSessions.delete(source.id);
    schemaCache.invalidate(source.id);
    log.info(source.name,'Disconnected.');
    refresh.fire(undefined);
  });
  register('newConsole',async node=>{
    const preferred=!node&&workspace.defaultId?(await syncSources()).find(item=>item.id===workspace.defaultId):undefined;
    const source=preferred??await pickSource(node);
    if(!source)return;
    await connect(source);
    await sql.create(source,node?.kind==='schema'||node?.kind==='table'?node.schema:workspace.schema(source.id));
    known.set(source.id,source);updateBar();
  });
  register('openConsole',async node=>{
    if(node?.kind!=='consoleItem')return;
    const doc=await vscode.workspace.openTextDocument(node.entry.uri);
    await vscode.window.showTextDocument(doc,{preview:false});
    updateBar();
  });
  register('renameConsole',async node=>{
    if(node?.kind!=='consoleItem')return;
    const currentBase=node.entry.name.replace(/\.sql$/i,'');
    const nextName=await vscode.window.showInputBox({
      title:'VS Code DB: Rename SQL Console',
      prompt:'Enter a new console name (.sql is added automatically)',
      value:currentBase
    });
    if(!nextName||nextName.trim()===currentBase)return;
    const target=await sql.renameConsole(node.entry.uri,nextName);
    const wasOpen=vscode.workspace.textDocuments.some(d=>d.uri.toString()===node.entry.uri.toString());
    if(wasOpen){
      const doc=await vscode.workspace.openTextDocument(target);
      await vscode.window.showTextDocument(doc,{preview:false});
    }
    updateBar();
  });
  register('deleteConsole',async node=>{
    if(node?.kind!=='consoleItem')return;
    const answer=await vscode.window.showWarningMessage(
      `Delete SQL console “${node.entry.name}”? This permanently removes the console file.`,
      {modal:true},'Delete Console'
    );
    if(answer!=='Delete Console')return;
    await sql.deleteConsole(node.entry.uri);
    updateBar();
  });
  register('refreshConsoles',async()=>{
    await syncSources().catch(()=>{});
    consolesView.refresh();
  });
  register('bindConnection',async node=>{
    const document=vscode.window.activeTextEditor?.document;
    if(!document||isObjectDocument(document))throw new Error('Open an editable SQL editor first.');
    const old=sql.get(document);
    const src=old&&known.get(old.sourceId);
    if(src&&old&&manual.has(txKey(src,old)))throw new Error('Finish the current manual transaction before rebinding.');
    await pickTarget(document,true,node);
  });
  register('switchSchema',async node=>{
    const consoleItem=node?.kind==='consoleItem'?node:undefined;
    const document=consoleItem?undefined:vscode.window.activeTextEditor?.document;
    if(!consoleItem&&(!document||isObjectDocument(document)))throw new Error('Open an editable SQL editor first.');
    const targetUri=consoleItem?consoleItem.entry.uri:document!.uri;
    const old=sql.getByUri(targetUri);
    let source=old?known.get(old.sourceId):undefined;
    if(old&&!source){
      source=(await syncSources()).find(x=>x.id===old.sourceId);
    }
    if(source&&old&&manual.has(txKey(source,old))){
      throw new Error('Finish the current manual transaction before switching schema.');
    }
    if(!source){
      if(document){
        await pickTarget(document,true);
        return;
      }
      const pickedSource=await pickSource(undefined,'VS Code DB: Choose connection for console');
      if(!pickedSource)return;
      const choice=await pickSchemaQuickPick({
        source:pickedSource,
        cache:schemaCache,
        fetchSchemas:()=>fetchSchemasForSource(pickedSource),
        includeSwitchConnection:false
      });
      if(!choice||choice.kind==='switchConnection')return;
      selectedId=pickedSource.id;
      await sql.bindUri(targetUri,pickedSource,choice.schema);
      await workspace.rememberSchema(pickedSource.id,choice.schema);
      log.info(pickedSource.name,`Bound console to ${choice.schema??'default schema'}.`);
      return;
    }
    const choice=await pickSchemaQuickPick({
      source,
      currentSchema:old?.schema,
      cache:schemaCache,
      fetchSchemas:()=>fetchSchemasForSource(source),
      includeSwitchConnection:true
    });
    if(!choice)return;
    if(choice.kind==='switchConnection'){
      if(document){
        await pickTarget(document,true);
        return;
      }
      const pickedSource=await pickSource(undefined,'VS Code DB: Choose connection for console');
      if(!pickedSource)return;
      const nextChoice=await pickSchemaQuickPick({
        source:pickedSource,
        currentSchema:pickedSource.id===source.id?old?.schema:undefined,
        cache:schemaCache,
        fetchSchemas:()=>fetchSchemasForSource(pickedSource),
        includeSwitchConnection:false
      });
      if(!nextChoice||nextChoice.kind==='switchConnection')return;
      selectedId=pickedSource.id;
      await sql.bindUri(targetUri,pickedSource,nextChoice.schema);
      await workspace.rememberSchema(pickedSource.id,nextChoice.schema);
      log.info(pickedSource.name,`Switched console to ${nextChoice.schema??'default schema'}.`);
      return;
    }
    selectedId=source.id;
    await sql.bindUri(targetUri,source,choice.schema);
    await workspace.rememberSchema(source.id,choice.schema);
    log.info(source.name,`Switched schema to ${choice.schema??'default schema'}.`);
  });
  type TableNode=Extract<Node,{kind:'table'}>;
  const openTableNode=async(node:TableNode)=>{
    const db=engine();await connect(node.source,db);
    await openTable({context,db,source:node.source,schema:node.schema,table:node.table,tableKind:node.tableKind,beforeWrite:()=>checkGridWrite(node.source.id)});
  };
  const boundedTables=async(nodes:readonly TableNode[],action:(node:TableNode)=>Promise<void>)=>{
    if(nodes.length>12)throw new Error('Select up to 12 tables or views to avoid opening too many tabs at once.');
    tableActivation.reset();
    for(const node of nodes)await action(node);
  };
  register('activateTable',async node=>{
    if(node?.kind!=='table'||tree.selection.length!==1||tree.selection[0].kind!=='table'||
      tableKey(tree.selection[0])!==tableKey(node))return;
    const mode=vscode.workspace.getConfiguration('workbench.list').get<'singleClick'|'doubleClick'>('openMode','singleClick');
    if(tableActivation.accept(tableKey(node),mode))await openTableNode(node);
  });
  register('openTableFromKeyboard',async()=>{
    if(tree.selection.length===1&&tree.selection[0].kind==='table')
      await boundedTables([tree.selection[0]],openTableNode);
  });
  register('openTable',async(node,selected)=>{
    await boundedTables(tableSelection<Node|ConsoleNode>(node,selected),openTableNode);
  });
  register('tableDdl',async(node,selected)=>{
    const tables=tableSelection<Node|ConsoleNode>(node,selected);
    await boundedTables(tables,async table=>{
      const delayMs=progressDelay();
      await withDelayedProgress({title:`Loading DDL for ${table.schema}.${table.table}`,delayMs},async()=>{
        const started=performance.now();
        const db=engine();
        await connect(table.source,db);
        const connectMs=performance.now()-started;
        const {fetchMs,editorMs}=await showTableDdl({context,db,source:table.source,schema:table.schema,table:table.table,tableKind:table.tableKind},tables.length>1);
        if(table.source.driver==='oracle'||connectMs+fetchMs+editorMs>=delayMs){
          log.info(table.source.driver,`Table DDL: connect ${Math.round(connectMs)} ms, fetch ${Math.round(fetchMs)} ms, editor ${Math.round(editorMs)} ms.`);
        }
      });
    });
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

  // --- Object & Table Script Actions ---
  register('copyName',async (node,selected)=>{
    if(!node)return;
    const nodes=node.kind==='table'?tableSelection<Node|ConsoleNode>(node,selected):
      selected?.some(item=>item===node)?selected:[node];
    const names=nodes.flatMap(item=>{
      switch(item.kind){
        case 'source':return [item.source.name];
        case 'schema':return [item.schema];
        case 'table':return [item.table];
        case 'column':return [item.name];
        case 'catalogObject':return [item.label];
        default:return [];
      }
    });
    if(names.length)await vscode.env.clipboard.writeText(names.join(', '));
  });
  register('copyReference',async(node,selected)=>{
    if(!node)return;
    if(node.kind==='table'){
      const tables=tableSelection<Node|ConsoleNode>(node,selected);
      if(tables.length)await vscode.env.clipboard.writeText(tables.map(item=>
        qualifiedName(item.source.driver,item.schema,item.table)).join(', '));
      return;
    }
    let ref='';
    if(node.kind==='schema')ref=quoteIdent(node.schema,node.source.driver);
    else if(node.kind==='column')ref=`${qualifiedName(node.source.driver,node.schema,node.table)}.${quoteIdent(node.name,node.source.driver)}`;
    else if(node.kind==='source')ref=node.source.name;
    else if(node.kind==='catalogObject')ref=node.label;
    if(!ref)return;
    await vscode.env.clipboard.writeText(ref);
    void vscode.window.showInformationMessage(`VS Code DB: Copied ${ref}`);
  });
  register('copySelectedTableSelects',async(node,selected)=>{
    const tables=tableSelection<Node|ConsoleNode>(node,selected);
    if(tables.length<2)return;
    const source=tables[0].source;
    if(!tables.every(table=>table.source.id===source.id))
      throw new Error('Choose tables from the same connection for one set of SELECT statements.');
    await vscode.env.clipboard.writeText(tables.map(table=>
      generateTableScript('select',source.driver,table.schema,table.table,[])).join('\n'));
  });
  type ScriptAction=ScriptKind|'copyDdl'|'openDdl';
  async function openScript(node:Extract<Node,{kind:'table'}>,action:ScriptAction){
    const db=engine();
    await connect(node.source,db);
    let content:string;
    if(action==='copyDdl'||action==='openDdl'){
      const ddl=await db.tableCommand('db_ddl',{id:node.source.id,schema:node.schema,table:node.table});
      if(typeof ddl!=='string'||!ddl.trim())throw new Error('DDL is unavailable for this object.');
      if(action==='copyDdl'){
        await vscode.env.clipboard.writeText(ddl);
        void vscode.window.showInformationMessage('VS Code DB: Table DDL copied to clipboard.');
        return;
      }
      content=ddl;
    }else{
      const details=await db.tableDetails(node.source.id,node.schema,node.table);
      content=generateTableScript(action,node.source.driver,node.schema,node.table,details.columns);
    }
    const doc=await vscode.workspace.openTextDocument({language:'sql',content});
    await sql.bind(doc,node.source,node.schema);
    await vscode.window.showTextDocument(doc,{preview:false});
    updateBar();
  }
  for(const action of ['select','insert','update','delete','copyDdl','openDdl'] as const){
    register('script.'+action,node=>{
      if(node?.kind==='table')return openScript(node,action);
    });
  }
  register('generateSql',async node=>{
    node??=tree.selection[0];
    if(node?.kind!=='table')return;
    const choice=await vscode.window.showQuickPick([
      {label:'SELECT …',action:'select' as ScriptKind},
      {label:'INSERT INTO …',action:'insert' as ScriptKind},
      {label:'UPDATE …',action:'update' as ScriptKind},
      {label:'DELETE FROM …',action:'delete' as ScriptKind},
      {label:'Copy DDL to Clipboard',action:'copyDdl' as const},
      {label:'Open DDL in New SQL Editor',action:'openDdl' as const}
    ],{title:`Generate SQL · ${node.schema}.${node.table}`});
    if(choice)await openScript(node,choice.action);
  });
  const runTableDdlAction=async(source:Source,schema:string,statement:string,actionLabel:string)=>{
    if(source.readOnly)throw new Error('This connection is read-only. Enable writes in connection settings first.');
    requireNoManual(source.id);
    const answer=await vscode.window.showWarningMessage(`${actionLabel} on “${source.name}”?\n\n${statement}`,{modal:true},actionLabel);
    if(answer!==actionLabel)return false;
    const db=engine();
    await connect(source,db);
    const outcomes=await db.query({id:source.id,text:statement,from:0,to:statement.length,maxRows:1,schema});
    log.queryBatch(source.name,schema,outcomes);
    const failed=outcomes.find(o=>o.kind==='error');
    if(failed&&failed.kind==='error')throw new Error(failed.message);
    refresh.fire(undefined);
    return true;
  };
  register('truncateTable',async (node,selected)=>{
    if(node?.kind!=='table'||(selected?.length??0)>1)return;
    const stmt=truncateTableSql(node.source.driver,node.schema,node.table);
    if(await runTableDdlAction(node.source,node.schema,stmt,'Truncate Table')){
      void vscode.window.showInformationMessage(`VS Code DB: Truncated ${node.schema}.${node.table}.`);
    }
  });
  register('dropTable',async (node,selected)=>{
    if(node?.kind!=='table'||(selected?.length??0)>1)return;
    const stmt=dropTableSql(node.source.driver,node.schema,node.table,node.tableKind);
    const label=node.tableKind==='view'?'Drop View':'Drop Table';
    if(await runTableDdlAction(node.source,node.schema,stmt,label)){
      void vscode.window.showInformationMessage(`VS Code DB: Dropped ${node.schema}.${node.table}.`);
    }
  });
  register('renameTable',async (node,selected)=>{
    if(node?.kind!=='table'||(selected?.length??0)>1)return;
    if(node.source.readOnly)throw new Error('This connection is read-only.');
    const newName=await vscode.window.showInputBox({title:`Rename ${node.schema}.${node.table}`,value:node.table,prompt:'New table name'});
    if(!newName?.trim()||newName.trim()===node.table)return;
    const stmt=renameTableSql(node.source.driver,node.schema,node.table,newName.trim());
    if(await runTableDdlAction(node.source,node.schema,stmt,'Rename Table')){
      void vscode.window.showInformationMessage(`VS Code DB: Renamed ${node.table} to ${newName.trim()}.`);
    }
  });

  // --- ER Diagram ---
  type DiagramTarget={schema:string;name:string;kind?:string};
  const loadDiagramData=async(source:Source,targets:DiagramTarget[],title?:string,includeRefs=false)=>{
    const db=engine();
    await connect(source,db);
    const dedup=new Map<string,DiagramTarget>();
    for(const t of targets)dedup.set(`${t.schema}\u0000${t.name}`,t);
    const all=[...dedup.values()];
    const shown=all.slice(0,DIAGRAM_TABLE_LIMIT);
    if(all.length>shown.length){
      void vscode.window.showInformationMessage(`VS Code DB: Showing the first ${shown.length} of ${all.length} tables in the ER diagram. Use “Choose Tables…” to pick specific tables.`);
    }
    const loadBatch=async(list:DiagramTarget[]):Promise<DiagramSourceTable[]>=>{
      if(['oracle','mysql','sqlite'].includes(source.driver)){
        const details=new Map<DiagramTarget,DiagramSourceTable['details']>();
        for(const schema of new Set(list.map(t=>t.schema))){
          const group=list.filter(t=>t.schema===schema);
          const rows=await db.diagramDetails(source.id,schema,group.map(t=>t.name));
          group.forEach((t,i)=>details.set(t,rows[i]));
        }
        return list.map(t=>({...t,kind:t.kind??'table',details:details.get(t)!}));
      }
      const out:DiagramSourceTable[]=[];
      const concurrency=8;
      for(let i=0;i<list.length;i+=concurrency){
        const chunk=list.slice(i,i+concurrency);
        const settled=await Promise.all(chunk.map(async t=>{
          try{return {schema:t.schema,name:t.name,kind:t.kind??'table',details:await db.tableDetails(source.id,t.schema,t.name)};}
          catch{return null;}
        }));
        for(const item of settled)if(item)out.push(item);
      }
      return out;
    };
    const items=await loadBatch(shown);
    if(includeRefs&&items.length===1){
      const extra:DiagramTarget[]=[];
      const seen=new Set(items.map(i=>`${i.schema.toLowerCase()}\u0000${i.name.toLowerCase()}`));
      for(const fk of items[0].details.foreignKeys){
        const refSchema=fk.refSchema||items[0].schema;
        const k=`${refSchema.toLowerCase()}\u0000${fk.refTable.toLowerCase()}`;
        if(!seen.has(k)){seen.add(k);extra.push({schema:refSchema,name:fk.refTable});}
      }
      if(extra.length)items.push(...await loadBatch(extra.slice(0,DIAGRAM_TABLE_LIMIT-1)));
    }
    return buildDiagramFromDetails(items,title,{canPickTables:true});
  };

  const pickTablesForDiagram=async(source:Source,schema:string,current:{schema:string;name:string}[]=[]):Promise<DiagramTarget[]|undefined>=>{
    const db=engine();
    await connect(source,db);
    const list=await db.tables(source.id,schema);
    if(!list.length){
      void vscode.window.showInformationMessage(`VS Code DB: No tables found in schema “${schema}”.`);
      return undefined;
    }
    const currentSet=new Set(current.filter(c=>c.schema===schema).map(c=>c.name));
    const picked=await vscode.window.showQuickPick(
      list.map(t=>({label:t.name,description:t.kind,picked:currentSet.has(t.name),target:{schema,name:t.name,kind:t.kind}})),
      {canPickMany:true,title:`ER Diagram · Choose Tables (${schema})`,placeHolder:'Select tables to include in the ER diagram'}
    );
    if(!picked||!picked.length)return undefined;
    return picked.map(p=>p.target);
  };

  const openDiagramPanel=async(source:Source,targets:DiagramTarget[],title?:string,includeRefs=false)=>{
    const db=engine();
    const started=performance.now();
    let metadataMs=0;
    const diagram=loadDiagramData(source,targets,title,includeRefs).then(data=>{
      metadataMs=performance.now()-started;
      return data;
    });
    await showDiagram(context,title??targets[0].schema,diagram,{
      onRendered:()=>log.info(source.driver,`ER Diagram: metadata and layout ${Math.round(metadataMs)} ms, first render ${Math.round(performance.now()-started)} ms.`),
      onOpenTable:(s,t)=>{
        void openTable({context,db,source,schema:s,table:t,beforeWrite:()=>checkGridWrite(source.id)}).catch(report);
      },
      onPickTables:async current=>{
        const schema=current[0]?.schema||await pickSchemaForSource(source,'ER Diagram: Choose schema');
        if(!schema)return undefined;
        const nextTargets=await pickTablesForDiagram(source,schema,current);
        if(!nextTargets?.length)return undefined;
        const nextTitle=nextTargets.length===1?`${schema}.${nextTargets[0].name}`:`${schema} (${nextTargets.length} tables)`;
        return withDelayedProgress(
          {title:`Updating ER Diagram · ${nextTitle}`,delayMs:progressDelay()},
          ()=>loadDiagramData(source,nextTargets,nextTitle,false)
        );
      }
    });
  };

  register('showDiagram',async(node,selected)=>{
    const rawNodes=selected&&selected.length?selected:node?[node]:tree.selection;
    const validNodes=rawNodes.filter((n):n is Extract<Node,{kind:'table'|'schema'}>=>n.kind==='table'||n.kind==='schema');

    if(!validNodes.length){
      const source=await pickSource(node,'VS Code DB: Choose connection for ER Diagram');
      if(!source)return;
      const schema=await pickSchemaForSource(source,'VS Code DB: Choose schema for ER Diagram');
      if(!schema)return;
      const targets=await pickTablesForDiagram(source,schema);
      if(!targets?.length)return;
      const title=targets.length===1?`${schema}.${targets[0].name}`:`${schema} (${targets.length} tables)`;
      await openDiagramPanel(source,targets,title,false);
      return;
    }

    const source=validNodes[0].source;
    const sameSource=validNodes.filter(n=>n.source.id===source.id);
    if(sameSource.length!==validNodes.length)throw new Error('Choose tables from the same connection for one ER diagram.');
    const db=engine();
    await connect(source,db);
    const targets:DiagramTarget[]=[];
    for(const n of sameSource){
      if(n.kind==='table'){
        targets.push({schema:n.schema,name:n.table,kind:n.tableKind});
      }else if(n.kind==='schema'){
        const tables=await db.tables(source.id,n.schema);
        for(const t of tables)if(t.kind==='table')targets.push({schema:n.schema,name:t.name,kind:t.kind});
      }
    }
    if(!targets.length){
      void vscode.window.showInformationMessage('VS Code DB: No tables found in the selection.');
      return;
    }
    const isSingleTable=sameSource.length===1&&sameSource[0].kind==='table';
    const schemas=new Set(targets.map(t=>t.schema));
    const title=isSingleTable
      ? `${targets[0].schema}.${targets[0].name}`
      : schemas.size===1
        ? (sameSource.length===1&&sameSource[0].kind==='schema'?sameSource[0].schema:`${[...schemas][0]} (${targets.length} tables)`)
        : `Diagram (${targets.length} tables)`;
    await openDiagramPanel(source,targets,title,isSingleTable);
  });

  register('showDiagramSelectTables',async node=>{
    const source=node&&'source' in node?node.source:await pickSource(node,'VS Code DB: Choose connection for ER Diagram');
    if(!source)return;
    const schema=node?.kind==='schema'||node?.kind==='table'?node.schema:await pickSchemaForSource(source,'VS Code DB: Choose schema for ER Diagram');
    if(!schema)return;
    const initial=node?.kind==='table'?[{schema:node.schema,name:node.table}]:[];
    const targets=await pickTablesForDiagram(source,schema,initial);
    if(!targets?.length)return;
    const title=targets.length===1?`${schema}.${targets[0].name}`:`${schema} (${targets.length} tables)`;
    await openDiagramPanel(source,targets,title,false);
  });

  // --- Read-Only Schema Compare ---
  register('compareSchemas',async node=>{
    let leftSource=node&&'source' in node?node.source:await pickSource(undefined,'Schema Compare: Choose SOURCE connection');
    if(!leftSource)return;
    let leftSchema=node?.kind==='schema'||node?.kind==='table'?node.schema:await pickSchemaForSource(leftSource,'Schema Compare: Choose SOURCE schema');
    if(!leftSchema)return;

    const rightSource=await pickSource(undefined,'Schema Compare: Choose TARGET connection');
    if(!rightSource)return;
    const rightSchema=await pickSchemaForSource(rightSource,'Schema Compare: Choose TARGET schema');
    if(!rightSchema)return;

    const db=engine();
    const loadSnapshot=async(src:Source,sch:string):Promise<SchemaTableSnapshot[]>=>{
      await connect(src,db);
      const list=await db.tables(src.id,sch);
      const out:SchemaTableSnapshot[]=[];
      const concurrency=8;
      for(let i=0;i<list.length;i+=concurrency){
        const chunk=list.slice(i,i+concurrency);
        const settled=await Promise.all(chunk.map(async t=>({name:t.name,kind:t.kind,details:await db.tableDetails(src.id,sch,t.name)})));
        out.push(...settled);
      }
      return out;
    };
    const reportData=await withDelayedProgress({
      title:`Comparing ${leftSource.name}.${leftSchema} ↔ ${rightSource.name}.${rightSchema}`,
      delayMs:progressDelay()
    },async()=>{
      const [leftTables,rightTables]=await Promise.all([loadSnapshot(leftSource!,leftSchema!),loadSnapshot(rightSource,rightSchema)]);
      return compareSchemas({
        leftLabel:`${leftSource!.name}.${leftSchema}`,
        rightLabel:`${rightSource.name}.${rightSchema}`,
        leftTables,
        rightTables,
        targetDriver:rightSource.driver,
        targetSchema:rightSchema
      });
    });
    log.info('Schema Compare',`${reportData.leftLabel} vs ${reportData.rightLabel}: +${reportData.summary.added} -${reportData.summary.removed} ~${reportData.summary.modified} =${reportData.summary.same}`);
    showSchemaCompare(context,reportData);
  });

  // --- Query History ---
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
    await sql.bind(document,source,workspace.schema(source.id));
    await vscode.window.showTextDocument(document,{preview:false});
  });
  register('clearHistory',async node=>{
    const source=await pickSource(node,'VS Code DB: Choose connection to clear history');if(!source)return;
    const answer=await vscode.window.showWarningMessage(`Clear ${workspace.enabled?'this workspace’s':'global'} query history for “${source.name}”?`,{modal:true},'Clear History');
    if(answer!=='Clear History')return;
    await engine().removeHistory(source.id);
    log.info(source.name,'Query history cleared.');
    void vscode.window.showInformationMessage(`VS Code DB: Cleared query history for ${source.name}.`);
  });

  const staleStatement=()=>new Error('The SQL statement or its connection changed. Use the refreshed CodeLens.');
  const editorSqlInput=(lens?:StatementLensTarget)=>{
    const editor=vscode.window.activeTextEditor;
    if(!editor||isObjectDocument(editor.document))throw new Error('Open an editable SQL editor first.');
    const {document,selection}=editor;
    const text=document.getText();
    if(!lens)return {document,text,from:document.offsetAt(selection.start),to:document.offsetAt(selection.end)};
    const binding=sql.get(document);
    if(document.languageId!=='sql'||document.uri.toString()!==lens.uri||document.version!==lens.version||
      !binding||lensBindingKey(binding)!==lens.binding||!Number.isInteger(lens.from)||!Number.isInteger(lens.to)||
      lens.from<0||lens.to<=lens.from||lens.to>text.length)throw staleStatement();
    return {document,text,from:lens.from,to:lens.to};
  };
  const fixedTarget=async(document:vscode.TextDocument,lens:StatementLensTarget):Promise<SqlTarget>=>{
    editorSqlInput(lens);
    const binding=sql.get(document)!;
    let source=sourcesSynced?known.get(binding.sourceId):undefined;
    if(!source){
      const sources=await syncSources();
      editorSqlInput(lens);
      source=sources.find(item=>item.id===binding.sourceId);
    }
    if(!source)throw staleStatement();
    return {binding,source};
  };
  const checkFixedStatement=(text:string,stmts:readonly StatementSpan[],lens:StatementLensTarget)=>{
    editorSqlInput(lens);
    if(stmts.length!==1||!matchesStatement(text,stmts[0],lens))throw staleStatement();
  };
  const registerFixed=(command:string,action:(target:StatementLensTarget)=>Promise<void>)=>{
    context.subscriptions.push(vscode.commands.registerCommand(command,async (target?:StatementLensTarget)=>{
      try{if(!target)throw staleStatement();await action(target);}catch(error){report(error);}
    }));
  };
  // --- Explain Plan ---
  const explainPlan=async(lens?:StatementLensTarget)=>{
    if(activeQuery)throw new Error('A query is already running in this window.');
    const {document,text,from,to}=editorSqlInput(lens);
    const abort=new AbortController();
    activeQuery=abort;
    try{
      const target=lens?await fixedTarget(document,lens):await pickTarget(document);if(!target||abort.signal.aborted)return;
      const {source,binding}=target;
      const db=engine(),tx=validManual(txKey(source,binding),db);
      const stmts=await db.statements(source.id,text,from,to);
      if(lens)checkFixedStatement(text,stmts,lens);
      if(abort.signal.aborted)return;
      await connect(source,db);
      if(lens)editorSqlInput(lens);
      if(!stmts.length){void vscode.window.showInformationMessage('VS Code DB: No SQL statement at the cursor.');return;}
      const stmt=stmts[0].text;
      const nodes=await withDelayedProgress({
        title:`Explaining plan on ${source.name}`,
        cancellable:true,
        delayMs:progressDelay(),
        signal:abort.signal,
        onCancel:()=>abort.abort()
      },async()=>{
        const console=source.driver==='postgres'?binding.console:undefined;
        return await db.explain({id:source.id,statement:stmt,schema:binding.schema,console,manual:console?Boolean(tx):undefined},abort.signal);
      });
      if(abort.signal.aborted){log.warn(source.name,'Explain plan cancelled.');return;}
      log.info(source.name,`Explain plan returned ${nodes.length} node(s).`);
      showExplainPlan(context,{source:formatResultSourceLabel(source,binding.schema),sql:stmt,nodes});
    }finally{activeQuery=undefined;updateBar();}
  };
  register('explainPlan',()=>explainPlan());
  registerFixed('vscode-db.explainStatementLens',explainPlan);

  // --- Query Execution (with Parameter Prompting & Unsafe Guard) ---
  const runQuery=async(lens?:StatementLensTarget)=>{
    if(activeQuery)throw new Error('A query is already running in this window.');
    const input=editorSqlInput(lens),{document}=input;
    let {text,from,to}=input;
    const abort=new AbortController();
    activeQuery=abort;
    try {
      const target=lens?await fixedTarget(document,lens):await pickTarget(document);if(!target||abort.signal.aborted)return;
      const {source,binding}=target;
      const db=engine(),tx=validManual(txKey(source,binding),db);
      const maxRows=settings().get<number>('maxRows',200);
      const capture={rows:settings().get<number>('captureRows',1000),cellUnits:settings().get<number>('captureCellUnits',32768)};
      const console=source.driver==='postgres'?binding.console:undefined;
      const queryOptions={id:source.id,maxRows,schema:binding.schema,console,manual:console?Boolean(tx):undefined,capture};

      // Inspect statements only when CodeLens verification, parameters, or unsafe DML/DDL guards apply.
      const inspectSlice=from<to?text.slice(from,to):text;
      const mayHaveParams=settings().get<boolean>('promptParameters',true)&&/(?::[a-zA-Z_][a-zA-Z0-9_]*|\$\{[a-zA-Z_][a-zA-Z0-9_]*\})/.test(inspectSlice);
      const mayBeUnsafe=!source.readOnly&&settings().get<boolean>('confirmUnsafeStatements',true)&&/\b(?:delete|update|truncate|drop)\b/i.test(inspectSlice);
      let preparsed:StatementSpan[]|undefined;
      if(lens||mayHaveParams||mayBeUnsafe){
        const previewStmts=await db.statements(source.id,text,from,to).catch(error=>{if(lens)throw error;return [];});
        if(lens)checkFixedStatement(text,previewStmts,lens);
        if(previewStmts.length){
          preparsed=previewStmts;
          const sliceText=previewStmts.map(s=>s.text).join(';\n');
          // 1. Query parameters (:param / ${param})
          if(mayHaveParams){
            const params=uniqueSqlParameters(sliceText);
            if(params.length){
              const values:Record<string,string>={};
              for(const name of params){
                const val=await vscode.window.showInputBox({
                  title:`SQL Parameter · :${name}`,
                  prompt:`Value for parameter “${name}” (type NULL for SQL NULL; numbers are unquoted)`,
                  value:lastParams.get(name)??''
                });
                if(val===undefined)return; // cancelled
                lastParams.set(name,val);
                values[name]=val;
              }
              text=substituteSqlParameters(sliceText,values,source.driver);
              from=0;to=text.length;
              preparsed=undefined;
              if(lens){
                const substituted=await db.statements(source.id,text,from,to);
                if(substituted.length!==1)throw staleStatement();
                preparsed=substituted;
              }
            }
          }
          // 2. Unsafe statement guard (writable connections)
          if(mayBeUnsafe){
            const toCheck=from===0&&to===text.length?[text]:previewStmts.map(s=>s.text);
            const warnings=detectUnsafeStatements(toCheck);
            if(warnings.length){
              const detail=warnings.map(w=>`• ${w.summary}`).join('\n');
              const answer=await vscode.window.showWarningMessage(
                `Potentially destructive SQL on “${source.name}”:\n${detail}\n\nProceed with execution?`,
                {modal:true},'Run Anyway'
              );
              if(answer!=='Run Anyway')return;
            }
          }
        }
      }

      const executeOnce=()=>db.query({
        ...queryOptions,text,from,to,maxStatements:settings().get<number>('maxStatements',500),
        ...(preparsed?{statements:preparsed}:{})
      },abort.signal);

      const outcomes=await withDelayedProgress({
        title:`Querying ${formatResultSourceLabel(source,binding.schema)}`,
        cancellable:true,
        delayMs:progressDelay(),
        signal:abort.signal,
        onCancel:()=>abort.abort()
      },async ()=>{
        if(lens)editorSqlInput(lens);
        if(!abort.signal.aborted)await connect(source,db);
        if(abort.signal.aborted)return [];
        if(lens)editorSqlInput(lens);
        if(tx)validManual(txKey(source,binding),db);
        try{
          return await executeOnce();
        }catch(error){
          if(abort.signal.aborted)return [];
          const code=error instanceof Error&&'data' in error&&error.data&&typeof error.data==='object'&&'code' in error.data?error.data.code:undefined;
          if(code==='NO_SESSION'){
            connectedSessions.delete(source.id);
            if(!tx){
              await connect(source,db,true);
              if(abort.signal.aborted)return [];
              return await executeOnce().catch(err=>{if(abort.signal.aborted)return [];throw err;});
            }
          }
          throw error;
        }
      });
      if(outcomes.length){
        log.queryBatch(source.name,binding.schema,outcomes);
        let owner=document.uri.toString();
        if(document.isUntitled){
          owner=untitledResults.get(document)??randomUUID();
          untitledResults.set(document,owner);
        }
        await workbench.show(owner,basename(document.fileName)||'SQL',formatResultSourceLabel(source,binding.schema),outcomes,maxRows,source.driver,tx?undefined:{
          db,source,revision:db.revision,schema:binding.schema,
          beforeWrite:()=>{
            if(activeQuery)throw new Error('Wait for the current query to finish.');
            checkGridWrite(source.id);
          },
          refresh:async text=>{
            const [result]=await db.query({...queryOptions,text,from:0,to:text.length,maxStatements:1});
            if(result?.kind==='error')throw new Error(result.message);
            if(result?.kind!=='rows')throw new Error('The SELECT did not return rows.');
            return result.grid;
          },
          onSaved:(target,count)=>log.info(source.name,`Saved ${count} row(s) in ${target.schema}.${target.table} from SQL Results.`)
        },async()=>{
          if(document.isUntitled&&document.isClosed)throw new Error('The untitled SQL editor has been closed.');
          await vscode.window.showTextDocument(document.uri,{preview:false});
        });
      }
      else if(abort.signal.aborted){
        log.warn(source.name,'Query cancelled.');
        void vscode.window.showInformationMessage('VS Code DB: Query cancelled.');
      }
      else void vscode.window.showInformationMessage('VS Code DB: No SQL statement at the cursor.');
    } finally {activeQuery=undefined;updateBar();}
  };
  register('query',()=>runQuery());
  registerFixed('vscode-db.runStatementLens',runQuery);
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
    codeLens.refresh();
    log.info(source.name,existing?'Switched to auto-commit.':'Enabled manual commit.');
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
    log.info(source.name,commit?'Transaction committed.':'Transaction rolled back.');
    void vscode.window.showInformationMessage(commit?'VS Code DB: Transaction committed.':'VS Code DB: Transaction rolled back.');
  };
  register('commit',()=>finish(true));
  register('rollback',()=>finish(false));

  // --- SQL Completion & Formatting Providers ---
  registerSqlCompletion(context,document=>{
    const binding=sql.get(document),src=binding&&known.get(binding.sourceId);
    return src&&sidecar?.running?{engine:sidecar,source:src,schema:binding?.schema}:undefined;
  },(source,tableCount)=>{
    log.info('Completion',`Metadata for ${source.name} was truncated to safe limits (${tableCount} tables loaded); some tables, columns, or foreign keys may be omitted from SQL autocomplete.`);
  });
  context.subscriptions.push(
    vscode.languages.registerDocumentFormattingEditProvider('sql',{
      provideDocumentFormattingEdits(document,options){
        if(isObjectDocument(document))return [];
        const indent=options.insertSpaces?' '.repeat(options.tabSize):'\t';
        const original=document.getText();
        const formatted=formatSql(original,indent);
        if(formatted===original)return [];
        const full=new vscode.Range(document.positionAt(0),document.positionAt(original.length));
        return [vscode.TextEdit.replace(full,formatted)];
      }
    }),
    vscode.languages.registerDocumentRangeFormattingEditProvider('sql',{
      provideDocumentRangeFormattingEdits(document,range,options){
        if(isObjectDocument(document))return [];
        const indent=options.insertSpaces?' '.repeat(options.tabSize):'\t';
        const original=document.getText(range);
        const formatted=formatSql(original,indent);
        if(formatted===original)return [];
        return [vscode.TextEdit.replace(range,formatted)];
      }
    })
  );

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(editor=>{
      if(editor?.document.languageId==='sql'){
        const doc=editor.document;
        const owner=doc.isUntitled?untitledResults.get(doc):doc.uri.toString();
        if(owner)void workbench.follow(owner);
      }
      updateBar();
    }),
    vscode.workspace.onDidCloseTextDocument(document=>{
      statementLenses.forget(document);
      const binding=sql.get(document),src=binding&&known.get(binding.sourceId);
      if(document.isUntitled)sql.forgetTemporary(document);
      if(!binding?.console||src?.driver!=='postgres'||!sidecar?.running)return;
      manual.delete(txKey(src,binding));
      codeLens.refresh();
      void sidecar.releaseConsole(binding.console,src.id).catch(report);
    }),
    vscode.workspace.onDidChangeConfiguration(event=>{
      if(event.affectsConfiguration('vscode-db.serverPath')||event.affectsConfiguration('vscode-db.oracleTnsAdmin')){
        activeQuery?.abort();sidecar?.dispose();sidecar=undefined;connectedSessions.clear();schemaCache.invalidate();sourcesSynced=false;hydrateAttempted=false;lastSourcesSnapshot='';refresh.fire(undefined);updateBar();codeLens.refresh();
      }
      if(event.affectsConfiguration('vscode-db.showEditorCodeLens')||event.affectsConfiguration('vscode-db.showStatementCodeLens')){
        codeLens.refresh();
      }
    })
  );
  updateBar();
  if(vscode.workspace.isTrusted){
    warmupTimer=setTimeout(()=>{warmupTimer=undefined;hydrateKnownSources();},100);
  }
  return {engine,provider,sql,get resultsVisible(){return workbench.visible;},showResults:(source:string,outcomes:Outcome[])=>workbench.show('integration-fixture','SQL Results',source,outcomes)};
}
