import * as vscode from 'vscode';
import type {Source} from './sidecar';

export type SchemaPickChoice =
  | {kind:'default'; schema:undefined}
  | {kind:'schema'; schema:string}
  | {kind:'switchConnection'};

export type SchemaPickItem = vscode.QuickPickItem & (
  | {action:'default'; schema:undefined}
  | {action:'schema'; schema:string}
  | {action:'switchConnection'}
  | {action:'separator'}
);

export type SqlHeaderState =
  | {kind:'unbound'}
  | {kind:'loading'; schema?:string}
  | {kind:'bound'; source:Source; schema?:string; manualTransaction:boolean};

export interface SqlHeaderResolver {
  isEnabled():boolean;
  selectionEnabled():boolean;
  isIgnored(document:vscode.TextDocument):boolean;
  resolve(document:vscode.TextDocument):SqlHeaderState;
}

/**
 * Returns the implicit default schema name when it can be inferred safely from
 * the connection configuration (e.g. MySQL/ClickHouse database name, SQLite main).
 */
export function defaultSchemaHint(source:Source):string|undefined {
  if(source.driver==='sqlite')return 'main';
  if(source.driver==='mysql'||source.driver==='clickhouse'){
    const db=source.database.trim();
    return db||undefined;
  }
  return undefined;
}

/** Compact label for status bar and editor CodeLens. */
export function schemaStatusLabel(source:Source,schema?:string):string {
  if(schema)return schema;
  const hint=defaultSchemaHint(source);
  return hint?`${hint} (default)`:'default';
}

/** Display label shown in SQL Results header so active schema is always visible. */
export function formatResultSourceLabel(source:Source,schema?:string):string {
  const active=schema||defaultSchemaHint(source);
  return active?`${source.name} · ${active}`:source.name;
}

export function buildSchemaPickItems(input:{
  source:Source;
  schemas:readonly string[];
  currentSchema?:string;
  includeSwitchConnection?:boolean;
}):SchemaPickItem[] {
  const {source,schemas,currentSchema,includeSwitchConnection=true}=input;
  const hint=defaultSchemaHint(source);
  const usingDefault=!currentSchema;
  const defaultDesc=[hint,usingDefault?'current':undefined].filter(Boolean).join(' · ')||undefined;
  const items:SchemaPickItem[]=[
    {
      label:`${usingDefault?'$(check)':'$(home)'} Default schema`,
      description:defaultDesc,
      action:'default',
      schema:undefined
    }
  ];

  const seen=new Set<string>();
  const uniqueSchemas:string[]=[];
  for(const schema of schemas){
    if(!schema||seen.has(schema))continue;
    seen.add(schema);
    uniqueSchemas.push(schema);
  }

  if(uniqueSchemas.length){
    items.push({label:'Schemas',kind:vscode.QuickPickItemKind.Separator,action:'separator'});
    for(const schema of uniqueSchemas){
      const isCurrent=Boolean(currentSchema&&schema===currentSchema);
      items.push({
        label:`${isCurrent?'$(check)':'$(symbol-namespace)'} ${schema}`,
        description:isCurrent?'current':undefined,
        action:'schema',
        schema
      });
    }
  }

  if(includeSwitchConnection){
    items.push({label:'',kind:vscode.QuickPickItemKind.Separator,action:'separator'});
    items.push({
      label:'$(plug) Switch Connection…',
      description:`Currently ${source.name}`,
      action:'switchConnection'
    });
  }

  return items;
}

export function findActiveSchemaItem(items:readonly SchemaPickItem[],currentSchema?:string):SchemaPickItem|undefined {
  if(currentSchema){
    return items.find(item=>item.action==='schema'&&item.schema===currentSchema);
  }
  return items.find(item=>item.action==='default');
}

type CacheEntry={schemas:string[]; at:number};

export class SchemaCache {
  readonly #entries=new Map<string,CacheEntry>();
  constructor(
    private readonly ttlMs=60_000,
    private readonly now:()=>number=()=>Date.now()
  ) {}

  get(sourceId:string):string[]|undefined {
    const entry=this.#entries.get(sourceId);
    if(!entry)return undefined;
    if(this.now()-entry.at>this.ttlMs){
      this.#entries.delete(sourceId);
      return undefined;
    }
    return [...entry.schemas];
  }

  set(sourceId:string,schemas:readonly string[]):void {
    this.#entries.set(sourceId,{schemas:[...schemas],at:this.now()});
  }

  invalidate(sourceId?:string):void {
    if(sourceId===undefined)this.#entries.clear();
    else this.#entries.delete(sourceId);
  }
}

export function pickSchemaQuickPick(input:{
  source:Source;
  currentSchema?:string;
  cache:SchemaCache;
  fetchSchemas:()=>Promise<string[]>;
  includeSwitchConnection?:boolean;
}):Promise<SchemaPickChoice|undefined> {
  const {source,currentSchema,cache,fetchSchemas,includeSwitchConnection=true}=input;
  const qp=vscode.window.createQuickPick<SchemaPickItem>();
  const refreshButton:vscode.QuickInputButton={
    iconPath:new vscode.ThemeIcon('refresh'),
    tooltip:'Refresh schema list'
  };
  qp.title=`Switch Schema · ${source.name}`;
  qp.matchOnDescription=true;
  qp.buttons=[refreshButton];

  return new Promise<SchemaPickChoice|undefined>((resolve,reject)=>{
    let settled=false;
    let closed=false;
    let loadToken=0;

    const finish=(value:SchemaPickChoice|undefined)=>{
      if(settled)return;
      settled=true;
      resolve(value);
      qp.hide();
    };
    const fail=(error:unknown)=>{
      if(settled)return;
      settled=true;
      reject(error);
      qp.hide();
    };
    const applySchemas=(schemas:readonly string[])=>{
      const items=buildSchemaPickItems({source,schemas,currentSchema,includeSwitchConnection});
      qp.items=items;
      if(!qp.value){
        const active=findActiveSchemaItem(items,currentSchema);
        if(active)qp.activeItems=[active];
      }
    };
    const load=async(forceRefresh:boolean)=>{
      const token=++loadToken;
      if(forceRefresh)cache.invalidate(source.id);
      qp.busy=true;
      qp.placeholder=`Loading schemas from ${source.name}…`;
      try{
        const schemas=await fetchSchemas();
        if(closed||token!==loadToken)return;
        cache.set(source.id,schemas);
        applySchemas(schemas);
        qp.busy=false;
        qp.placeholder='Select schema or type to filter';
      }catch(error){
        if(closed||token!==loadToken)return;
        qp.busy=false;
        fail(error);
      }
    };

    const cached=cache.get(source.id);
    if(cached){
      applySchemas(cached);
      qp.placeholder='Select schema or type to filter';
    }else{
      applySchemas([]);
      void load(false);
    }

    qp.onDidTriggerButton(button=>{
      if(button===refreshButton)void load(true);
    });
    qp.onDidAccept(()=>{
      const picked=qp.selectedItems[0];
      if(!picked||picked.action==='separator')return;
      switch(picked.action){
        case 'default':
          finish({kind:'default',schema:undefined});
          return;
        case 'schema':
          finish({kind:'schema',schema:picked.schema});
          return;
        case 'switchConnection':
          finish({kind:'switchConnection'});
          return;
        default:{
          const _exhaustive:never=picked;
          return _exhaustive;
        }
      }
    });
    qp.onDidHide(()=>{
      closed=true;
      qp.dispose();
      if(!settled){
        settled=true;
        resolve(undefined);
      }
    });
    qp.show();
  });
}

export function sqlSelection(editor:vscode.TextEditor){
  const {document,selection,selections}=editor;
  if(document.languageId!=='sql'||selections.length!==1||selection.isEmpty)return;
  if(!document.getText(selection).trim())return;
  return {
    uri:document.uri.toString(),
    version:document.version,
    from:document.offsetAt(selection.start),
    to:document.offsetAt(selection.end)
  };
}

export class SqlHeaderCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  readonly #emitter=new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses=this.#emitter.event;

  constructor(private readonly resolver:SqlHeaderResolver) {}

  refresh():void {
    this.#emitter.fire();
  }

  provideCodeLenses(document:vscode.TextDocument):vscode.CodeLens[] {
    if(this.resolver.isIgnored(document))return [];
    const header=this.resolver.isEnabled()?this.#header(document):[];
    const editor=vscode.window.activeTextEditor;
    if(!this.resolver.selectionEnabled()||editor?.document!==document)return header;
    const selection=sqlSelection(editor);
    if(!selection)return header;

    const line=editor.selection.start.line;
    const range=new vscode.Range(line,0,line,0);
    const actions=[
      {action:'query',title:'$(play) Run Selection',tooltip:'Run selected SQL'},
      {action:'explainPlan',title:'$(list-tree) Explain',tooltip:'Explain the first selected statement'},
      {action:'copy',title:'$(copy) Copy',tooltip:'Copy selected SQL'}
    ];
    const lenses=actions.map(({action,title,tooltip})=>new vscode.CodeLens(range,{
      command:'vscode-db.selectionAction',title,tooltip,arguments:[action,selection]
    }));
    const visibleHeader=line===0?header.filter(lens=>lens.command?.command!=='vscode-db.query'):header;
    return [...visibleHeader,...lenses];
  }

  #header(document:vscode.TextDocument):vscode.CodeLens[] {
    const top=new vscode.Range(0,0,0,0);
    const state=this.resolver.resolve(document);
    switch(state.kind){
      case 'unbound':
        return [
          new vscode.CodeLens(top,{
            title:'$(database) Choose SQL Connection',
            tooltip:'Bind this SQL editor to a database connection',
            command:'vscode-db.bindConnection'
          }),
          new vscode.CodeLens(top,{
            title:'$(play) Run',
            tooltip:'Run selected or current SQL statement',
            command:'vscode-db.query'
          })
        ];
      case 'loading':{
        const lenses=[
          new vscode.CodeLens(top,{
            title:'$(loading~spin) Loading SQL Connection…',
            tooltip:'Change the database connection for this SQL editor',
            command:'vscode-db.bindConnection'
          })
        ];
        if(state.schema){
          lenses.push(new vscode.CodeLens(top,{
            title:`$(symbol-namespace) Schema: ${state.schema}`,
            tooltip:'Switch active schema for this SQL editor',
            command:'vscode-db.switchSchema'
          }));
        }
        return lenses;
      }
      case 'bound':
        return [
          new vscode.CodeLens(top,{
            title:`$(database) ${state.source.name}${state.manualTransaction?' · TX':''}`,
            tooltip:state.source.comment?`${state.source.comment} — click to switch connection`:'Switch database connection',
            command:'vscode-db.bindConnection'
          }),
          new vscode.CodeLens(top,{
            title:`$(symbol-namespace) Schema: ${schemaStatusLabel(state.source,state.schema)}`,
            tooltip:'Switch active schema for this SQL editor',
            command:'vscode-db.switchSchema'
          }),
          new vscode.CodeLens(top,{
            title:'$(play) Run',
            tooltip:'Run selected or current SQL statement',
            command:'vscode-db.query'
          })
        ];
      default:{
        const _exhaustive:never=state;
        return _exhaustive;
      }
    }
  }

  dispose():void {
    this.#emitter.dispose();
  }
}
