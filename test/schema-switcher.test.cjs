const assert=require('node:assert/strict');
const {test}=require('node:test');
const {buildSync}=require('esbuild');
const {createRequire}=require('node:module');

function loadWithVscode(entryPoint,vscodeMock) {
  const bundle=buildSync({
    entryPoints:[entryPoint],
    bundle:true,
    external:['vscode'],
    write:false,
    platform:'node',
    format:'cjs'
  }).outputFiles[0].text;
  const compiled={exports:{}};
  const local=createRequire(__filename);
  new Function('module','exports','require',bundle)(
    compiled,
    compiled.exports,
    id=>id==='vscode'?vscodeMock:local(id)
  );
  return compiled.exports;
}

function createVscodeHarness() {
  const quickPicks=[];
  class Range {
    constructor(startLine,startChar,endLine,endChar) {
      this.start={line:startLine,character:startChar};
      this.end={line:endLine,character:endChar};
    }
  }
  class CodeLens {
    constructor(range,command) {
      this.range=range;
      this.command=command;
    }
  }
  class ThemeIcon {
    constructor(id) {this.id=id;}
  }
  class EventEmitter {
    constructor() {
      this.listeners=[];
      this.event=fn=>{
        this.listeners.push(fn);
        return {dispose:()=>{this.listeners=this.listeners.filter(x=>x!==fn);}};
      };
    }
    fire(value) {for(const fn of [...this.listeners])fn(value);}
    dispose() {this.listeners=[];}
  }
  const createQuickPick=()=>{
    const accept=new EventEmitter();
    const hide=new EventEmitter();
    const triggerButton=new EventEmitter();
    const qp={
      title:'',
      placeholder:'',
      value:'',
      busy:false,
      matchOnDescription:false,
      buttons:[],
      items:[],
      activeItems:[],
      selectedItems:[],
      shown:false,
      hidden:false,
      disposed:false,
      onDidAccept:accept.event,
      onDidHide:hide.event,
      onDidTriggerButton:triggerButton.event,
      show() {this.shown=true;},
      hide() {
        if(this.hidden)return;
        this.hidden=true;
        hide.fire();
      },
      dispose() {this.disposed=true;},
      _accept(item) {
        this.selectedItems=[item];
        accept.fire();
      },
      _triggerButton(button) {
        triggerButton.fire(button);
      }
    };
    quickPicks.push(qp);
    return qp;
  };
  const vscode={
    Range,
    CodeLens,
    ThemeIcon,
    EventEmitter,
    QuickPickItemKind:{Separator:-1,Default:0},
    Uri:{
      joinPath(base,...parts) {
        const value=`${base.toString().replace(/\/$/,'')}/${parts.join('/')}`;
        return {toString:()=>value};
      }
    },
    window:{createQuickPick}
  };
  return {vscode,quickPicks};
}

const mysqlSource={id:'mysql-1',name:'app-mysql-dev',driver:'mysql',host:'127.0.0.1',port:3306,database:'app_main',user:'dev',ssl:'prefer',readOnly:true};
const mysqlNoDb={id:'mysql-2',name:'mysql-empty',driver:'mysql',host:'127.0.0.1',port:3306,database:'  ',user:'dev',ssl:'prefer',readOnly:true};
const pgSource={id:'pg-1',name:'pg-dev',driver:'postgres',host:'127.0.0.1',port:5432,database:'appdb',user:'dev',ssl:'prefer',readOnly:false};
const sqliteSource={id:'sq-1',name:'local-sqlite',driver:'sqlite',file:'/tmp/test.sqlite',readOnly:false};
const chSource={id:'ch-1',name:'ch-analytics',driver:'clickhouse',host:'127.0.0.1',port:8123,database:'analytics',user:'default',ssl:'prefer',readOnly:true};
const oracleSource={id:'ora-1',name:'ora-prod',driver:'oracle',host:'127.0.0.1',port:1521,database:'ORCL',user:'scott',ssl:'prefer',readOnly:true};

test('schema label helpers format default hints and result titles accurately per driver',()=>{
  const {vscode}=createVscodeHarness();
  const mod=loadWithVscode('src/schema-switcher.ts',vscode);

  assert.equal(mod.defaultSchemaHint(mysqlSource),'app_main');
  assert.equal(mod.defaultSchemaHint(mysqlNoDb),undefined);
  assert.equal(mod.defaultSchemaHint(chSource),'analytics');
  assert.equal(mod.defaultSchemaHint(sqliteSource),'main');
  assert.equal(mod.defaultSchemaHint(pgSource),undefined);
  assert.equal(mod.defaultSchemaHint(oracleSource),undefined);

  assert.equal(mod.schemaStatusLabel(mysqlSource,undefined),'app_main (default)');
  assert.equal(mod.schemaStatusLabel(mysqlSource,'analytics'),'analytics');
  assert.equal(mod.schemaStatusLabel(pgSource,undefined),'default');
  assert.equal(mod.schemaStatusLabel(pgSource,'public'),'public');

  assert.equal(mod.formatResultSourceLabel(mysqlSource,undefined),'app-mysql-dev · app_main');
  assert.equal(mod.formatResultSourceLabel(mysqlSource,'analytics'),'app-mysql-dev · analytics');
  assert.equal(mod.formatResultSourceLabel(pgSource,undefined),'pg-dev');
  assert.equal(mod.formatResultSourceLabel(pgSource,'audit'),'pg-dev · audit');
});

test('buildSchemaPickItems marks current schema, deduplicates names, and supports connection switch entry',()=>{
  const {vscode}=createVscodeHarness();
  const mod=loadWithVscode('src/schema-switcher.ts',vscode);

  const defaultItems=mod.buildSchemaPickItems({
    source:mysqlSource,
    schemas:['app_main','analytics','analytics','','crm'],
    currentSchema:undefined,
    includeSwitchConnection:true
  });
  assert.equal(defaultItems[0].action,'default');
  assert.equal(defaultItems[0].label,'$(check) Default schema');
  assert.equal(defaultItems[0].description,'app_main · current');
  assert.deepEqual(
    defaultItems.filter(x=>x.action==='schema').map(x=>x.schema),
    ['app_main','analytics','crm']
  );
  assert.equal(mod.findActiveSchemaItem(defaultItems,undefined),defaultItems[0]);
  assert.ok(defaultItems.some(x=>x.action==='switchConnection'&&x.description==='Currently app-mysql-dev'));

  const explicitItems=mod.buildSchemaPickItems({
    source:mysqlSource,
    schemas:['app_main','analytics'],
    currentSchema:'analytics',
    includeSwitchConnection:false
  });
  assert.equal(explicitItems[0].label,'$(home) Default schema');
  assert.equal(explicitItems[0].description,'app_main');
  const active=mod.findActiveSchemaItem(explicitItems,'analytics');
  assert.equal(active?.action,'schema');
  assert.equal(active?.label,'$(check) analytics');
  assert.equal(active?.description,'current');
  assert.equal(explicitItems.some(x=>x.action==='switchConnection'),false);
});

test('SchemaCache returns defensive copies, expires after TTL, and supports targeted or full invalidation',()=>{
  const {vscode}=createVscodeHarness();
  const mod=loadWithVscode('src/schema-switcher.ts',vscode);

  let now=1000;
  const cache=new mod.SchemaCache(5000,()=>now);
  cache.set('s1',['a','b']);
  cache.set('s2',['c']);

  const first=cache.get('s1');
  assert.deepEqual(first,['a','b']);
  first.push('mutated');
  assert.deepEqual(cache.get('s1'),['a','b']);

  now=5999;
  assert.deepEqual(cache.get('s1'),['a','b']);
  now=6001;
  assert.equal(cache.get('s1'),undefined);

  cache.set('s1',['x']);
  cache.set('s2',['y']);
  cache.invalidate('s1');
  assert.equal(cache.get('s1'),undefined);
  assert.deepEqual(cache.get('s2'),['y']);

  cache.invalidate();
  assert.equal(cache.get('s2'),undefined);
});

test('pickSchemaQuickPick loads asynchronously on cold cache, uses warm cache, refreshes on button click, and handles cancel/errors',async()=>{
  const {vscode,quickPicks}=createVscodeHarness();
  const mod=loadWithVscode('src/schema-switcher.ts',vscode);
  const cache=new mod.SchemaCache();

  // 1. Cold cache: busy while loading, then resolves chosen schema
  let fetchCount=0;
  let resolveFetch;
  const p1=mod.pickSchemaQuickPick({
    source:mysqlSource,
    currentSchema:'app_main',
    cache,
    fetchSchemas:()=>{
      fetchCount++;
      return new Promise(resolve=>{resolveFetch=resolve;});
    }
  });
  const qp1=quickPicks.at(-1);
  assert.equal(qp1.shown,true);
  assert.equal(qp1.busy,true);
  resolveFetch(['app_main','analytics','crm']);
  await new Promise(r=>setImmediate(r));
  assert.equal(qp1.busy,false);
  assert.equal(fetchCount,1);
  assert.equal(qp1.activeItems[0]?.schema,'app_main');
  const analyticsItem=qp1.items.find(x=>x.action==='schema'&&x.schema==='analytics');
  qp1._accept(analyticsItem);
  assert.deepEqual(await p1,{kind:'schema',schema:'analytics'});
  assert.equal(qp1.disposed,true);

  // 2. Warm cache: opens without fetching; refresh button reloads from backend
  const p2=mod.pickSchemaQuickPick({
    source:mysqlSource,
    currentSchema:'analytics',
    cache,
    fetchSchemas:async()=>{
      fetchCount++;
      return ['app_main','analytics','billing'];
    }
  });
  const qp2=quickPicks.at(-1);
  assert.equal(qp2.busy,false);
  assert.equal(fetchCount,1);
  assert.equal(qp2.items.some(x=>x.schema==='billing'),false);
  qp2._triggerButton(qp2.buttons[0]);
  await new Promise(r=>setImmediate(r));
  assert.equal(fetchCount,2);
  assert.equal(qp2.busy,false);
  const billing=qp2.items.find(x=>x.action==='schema'&&x.schema==='billing');
  assert.ok(billing);
  qp2._accept(billing);
  assert.deepEqual(await p2,{kind:'schema',schema:'billing'});

  // 3. Switch Connection action & Default schema action
  const p3=mod.pickSchemaQuickPick({source:mysqlSource,currentSchema:'analytics',cache,fetchSchemas:async()=>[]});
  const qp3=quickPicks.at(-1);
  qp3._accept(qp3.items.find(x=>x.action==='switchConnection'));
  assert.deepEqual(await p3,{kind:'switchConnection'});

  const p4=mod.pickSchemaQuickPick({source:mysqlSource,currentSchema:'analytics',cache,fetchSchemas:async()=>[]});
  const qp4=quickPicks.at(-1);
  qp4._accept(qp4.items.find(x=>x.action==='default'));
  assert.deepEqual(await p4,{kind:'default',schema:undefined});

  // 4. Cancel while async fetch is still pending resolves undefined without errors
  cache.invalidate();
  let resolveLate;
  const p5=mod.pickSchemaQuickPick({
    source:mysqlSource,
    cache,
    fetchSchemas:()=>new Promise(resolve=>{resolveLate=resolve;})
  });
  const qp5=quickPicks.at(-1);
  qp5.hide();
  assert.equal(await p5,undefined);
  assert.equal(qp5.disposed,true);
  resolveLate(['late_schema']);
  await new Promise(r=>setImmediate(r));
  assert.equal(cache.get(mysqlSource.id),undefined);

  // 5. Fetch error rejects cleanly and hides QuickPick
  const p6=mod.pickSchemaQuickPick({
    source:mysqlSource,
    cache,
    fetchSchemas:async()=>{throw new Error('connection refused');}
  });
  await assert.rejects(p6,/connection refused/);
  assert.equal(quickPicks.at(-1).disposed,true);
});

test('SqlHeaderCodeLensProvider renders lenses for unbound, loading, bound, disabled, and ignored documents',()=>{
  const {vscode}=createVscodeHarness();
  const mod=loadWithVscode('src/schema-switcher.ts',vscode);

  let enabled=true;
  let ignored=false;
  let state={kind:'unbound'};
  const provider=new mod.SqlHeaderCodeLensProvider({
    isEnabled:()=>enabled,
    isIgnored:()=>ignored,
    resolve:()=>state
  });
  const doc={uri:{toString:()=>'file:///test.sql'}};

  // Unbound
  let lenses=provider.provideCodeLenses(doc);
  assert.deepEqual(lenses.map(l=>l.command.command),['vscode-db.bindConnection','vscode-db.query']);

  // Loading with persisted schema
  state={kind:'loading',schema:'analytics'};
  lenses=provider.provideCodeLenses(doc);
  assert.deepEqual(lenses.map(l=>l.command.command),['vscode-db.bindConnection','vscode-db.switchSchema']);
  assert.match(lenses[1].command.title,/Schema: analytics/);

  // Bound with default schema and manual transaction
  state={kind:'bound',source:mysqlSource,schema:undefined,manualTransaction:true};
  lenses=provider.provideCodeLenses(doc);
  assert.deepEqual(lenses.map(l=>l.command.command),['vscode-db.bindConnection','vscode-db.switchSchema','vscode-db.query']);
  assert.equal(lenses[0].command.title,'$(database) app-mysql-dev · TX');
  assert.equal(lenses[1].command.title,'$(symbol-namespace) Schema: app_main (default)');

  // Bound with explicit schema
  state={kind:'bound',source:mysqlSource,schema:'analytics',manualTransaction:false};
  lenses=provider.provideCodeLenses(doc);
  assert.equal(lenses[0].command.title,'$(database) app-mysql-dev');
  assert.equal(lenses[1].command.title,'$(symbol-namespace) Schema: analytics');

  // Disabled & ignored
  enabled=false;
  assert.deepEqual(provider.provideCodeLenses(doc),[]);
  enabled=true;
  ignored=true;
  assert.deepEqual(provider.provideCodeLenses(doc),[]);

  // Refresh event fires
  let fired=0;
  const sub=provider.onDidChangeCodeLenses(()=>{fired++;});
  provider.refresh();
  assert.equal(fired,1);
  sub.dispose();
  provider.dispose();
});

test('SQL CodeLens layout is identical throughout mouse selection, including line zero',()=>{
  const {vscode}=createVscodeHarness();
  const {SqlHeaderCodeLensProvider}=loadWithVscode('src/schema-switcher.ts',vscode);
  let enabled=true;
  const provider=new SqlHeaderCodeLensProvider({
    isEnabled:()=>enabled,isIgnored:()=>false,resolve:()=>({kind:'unbound'})
  });
  const document={languageId:'sql',getText:()=> 'insert into orders values (1)'};
  const selection=new vscode.Range(0,0,0,0);
  const editor={document,selection,selections:[selection]};
  vscode.window.activeTextEditor=editor;
  const header=provider.provideCodeLenses(document);
  for(const range of [new vscode.Range(0,0,0,8),new vscode.Range(2,0,5,8),new vscode.Range(0,0,0,0)]){
    editor.selection=range;
    editor.selections=[range];
    assert.deepEqual(provider.provideCodeLenses(document),header);
  }
  assert.deepEqual(header.map(lens=>lens.command.command),['vscode-db.bindConnection','vscode-db.query']);
  enabled=false;
  assert.deepEqual(provider.provideCodeLenses(document),[]);
  provider.dispose();
});

test('fixed statement CodeLens stays put on selection and rejects stale parse results',async()=>{
  const {vscode}=createVscodeHarness();
  const {StatementCodeLenses,matchesStatement}=loadWithVscode('src/statement-lens.ts',vscode);
  const {SqlHeaderCodeLensProvider}=loadWithVscode('src/schema-switcher.ts',vscode);
  const text="-- header\nINSERT INTO a VALUES ('汉😀;');\r\nSELECT 2; SELECT 3;\nSELECT 4;";
  const lineStarts=[0,...[...text.matchAll(/\n/g)].map(m=>m.index+1)];
  const slices=[[0,text.indexOf(";'")+2],[text.indexOf('SELECT 2'),text.indexOf('; SELECT 3')],
    [text.indexOf('SELECT 3'),text.indexOf(';\nSELECT 4')],[text.indexOf('SELECT 4'),text.length-1]];
  // Use the exact UTF-16 offsets the pinned sidecar returns.
  slices[0][1]=text.indexOf(';\r');
  const spans=slices.map(([from,to])=>({from,to,text:text.slice(from,to)}));
  let versionText=text;
  const document={
    uri:{toString:()=>'file:///fixed.sql'},version:1,lineCount:lineStarts.length,
    getText:()=>versionText,
    positionAt:offset=>({line:lineStarts.findLastIndex(start=>start<=offset)}),
    offsetAt:()=>versionText.length,
    lineAt:()=>({range:{end:{}}})
  };
  const calls=[];
  const nextCall=async n=>{
    for(let i=0;calls.length<n&&i<100;i++)await new Promise(r=>setTimeout(r,5));
    assert.equal(calls.length,n);
  };
  let changes=0;
  let bound=true;
  const parser=new StatementCodeLenses({
    context:()=>bound?{key:'test',binding:'target binding',parse:sql=>new Promise(resolve=>calls.push({sql,resolve}))}:undefined,
    changed:()=>changes++,debounceMs:0
  });
  const provider=new SqlHeaderCodeLensProvider({isEnabled:()=>true,isIgnored:()=>false,
    resolve:()=>({kind:'bound',source:mysqlSource,manualTransaction:false}),statementLenses:doc=>parser.provide(doc)});
  const fixed=()=>provider.provideCodeLenses(document).filter(lens=>lens.command.command.endsWith('StatementLens'));
  const tick=()=>new Promise(r=>setTimeout(r,5));
  try{
    assert.deepEqual(fixed(),[]);
    await nextCall(1);
    calls[0].resolve(spans);await tick();
    const original=fixed();
    assert.deepEqual(original.map(l=>[l.range.start.line,l.command.command]),[
      [1,'vscode-db.runStatementLens'],[1,'vscode-db.explainStatementLens'],
      [3,'vscode-db.runStatementLens'],[3,'vscode-db.explainStatementLens']
    ]);
    const payload=original[0].command.arguments[0];
    assert.equal(matchesStatement(text,spans[0],payload),true);
    assert.equal(matchesStatement(text,{...spans[0],text:'SELECT 99'},payload),false);
    for(const selection of [new vscode.Range(1,0,1,12),new vscode.Range(1,0,3,8),new vscode.Range(3,0,3,0)]){
      vscode.window.activeTextEditor={document,selection};
      assert.deepEqual(fixed(),original);
    }
    assert.equal(calls.length,1);
    assert.equal(changes,1);
    document.version=2;
    assert.deepEqual(fixed(),original);
    await nextCall(2);
    document.version=3;
    assert.deepEqual(fixed(),original);
    await nextCall(3);
    calls[1].resolve([]);await tick();
    assert.equal(changes,1,'older parse must not clear the buttons');
    calls[2].resolve(spans);await tick();
    assert.ok(fixed().every(l=>l.command.arguments[0].version===3));
    bound=false;
    assert.deepEqual(fixed(),[]);
  }finally{parser.dispose();provider.dispose();}
});

test('SqlContexts.bindUri updates schema while preserving console id and persisting to globalState',async()=>{
  const {vscode}=createVscodeHarness();
  const {SqlContexts}=loadWithVscode('src/sql-context.ts',vscode);

  const uri={toString:()=>'file:///consoles/app.sql'};
  let stored=[['file:///consoles/app.sql',{sourceId:mysqlSource.id,schema:'app_main',console:'console-uuid-1'}]];
  const ext={
    globalStorageUri:{toString:()=>'file:///storage'},
    globalState:{
      get(_key,fallback) {return stored??fallback;},
      async update(_key,value) {stored=value;}
    }
  };
  const contexts=new SqlContexts(ext);
  let changes=0;
  contexts.onDidChange(()=>{changes++;});

  const updated=await contexts.bindUri(uri,mysqlSource,'analytics');
  assert.deepEqual(updated,{sourceId:mysqlSource.id,schema:'analytics',console:'console-uuid-1'});
  assert.deepEqual(contexts.getByUri(uri),updated);
  assert.equal(changes,1);
  assert.equal(stored[0][1].schema,'analytics');
  assert.equal(stored[0][1].console,'console-uuid-1');

  const cleared=await contexts.bindUri(uri,mysqlSource,undefined);
  assert.deepEqual(cleared,{sourceId:mysqlSource.id,schema:undefined,console:'console-uuid-1'});
  assert.equal(changes,2);
  contexts.dispose();
});

test('the same SQL URI has independent bindings in two workspaces and an empty window',async()=>{
  const {vscode}=createVscodeHarness();
  const {SqlContexts}=loadWithVscode('src/sql-context.ts',vscode);
  function state(){
    const values=new Map();
    return {get:(key,fallback)=>values.get(key)??fallback,update:async(key,value)=>values.set(key,value)};
  }
  const globalState=state();
  const a={globalState,storageUri:'a',workspaceState:state()};
  const b={globalState,storageUri:'b',workspaceState:state()};
  const uri={toString:()=>'file:///shared/report.sql'};
  await new SqlContexts({globalState}).bindUri(uri,mysqlSource,'legacy');
  assert.equal(new SqlContexts(a).getByUri(uri),undefined);
  await new SqlContexts(a).bindUri(uri,mysqlSource,'first');
  await new SqlContexts(b).bindUri(uri,mysqlSource,'second');
  assert.equal(new SqlContexts(a).getByUri(uri).schema,'first');
  assert.equal(new SqlContexts(b).getByUri(uri).schema,'second');
  assert.equal(new SqlContexts({globalState}).getByUri(uri).schema,'legacy');
});
