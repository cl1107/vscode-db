const assert=require('node:assert/strict');
const {test}=require('node:test');
const {execFileSync}=require('node:child_process');
const {mkdtemp,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {buildSync}=require('esbuild');
const {Sidecar}=require('../dist/sidecar.js');
const {gridToJson,gridToMarkdown}=require('../dist/result-model.js');

function loadTs(relPath,external=[]) {
  const code=buildSync({entryPoints:[resolve(__dirname,'..',relPath)],bundle:true,platform:'node',format:'cjs',external,write:false}).outputFiles[0].text;
  const mod={exports:{}};
  new Function('module','exports','require',code)(mod,mod.exports,name=>require(name));
  return mod.exports;
}

const sqlTools=loadTs('src/sql-tools.ts');
const dialect=loadTs('src/dialect.ts');
const treeActions=loadTs('src/tree-actions.ts');
const diagramModel=loadTs('src/diagram-model.ts');
const compareModel=loadTs('src/schema-compare-model.ts');
const gridCopy=loadTs('src/grid-copy.ts');

test('SQL formatter formats clauses while preserving strings, comments, and casts',()=>{
  const raw="select id, name, amount::numeric from orders where status = 'select from' and total > 10 -- keep comment\norder by id desc;";
  const formatted=sqlTools.formatSql(raw,'  ');
  assert.ok(formatted.includes('SELECT id,\n  name,\n  amount::numeric\nFROM orders'));
  assert.ok(formatted.includes("'select from'"));
  assert.ok(formatted.includes('-- keep comment'));
  assert.ok(formatted.includes('ORDER BY id DESC;'));
});

test('unsafe statement detector flags DELETE/UPDATE without WHERE, TRUNCATE, DROP and allows guarded DML',()=>{
  assert.equal(sqlTools.detectUnsafeStatements(['DELETE FROM users WHERE id = 1']).length,0);
  assert.equal(sqlTools.detectUnsafeStatements(['UPDATE users SET active = 0 WHERE id = 1']).length,0);
  assert.equal(sqlTools.detectUnsafeStatements(['SELECT * FROM users']).length,0);

  const del=sqlTools.detectUnsafeStatements(['DELETE FROM users']);
  assert.equal(del[0].kind,'deleteNoWhere');
  const upd=sqlTools.detectUnsafeStatements(['WITH cte AS (SELECT 1) UPDATE users SET active = 0']);
  assert.equal(upd[0].kind,'updateNoWhere');
  const trunc=sqlTools.detectUnsafeStatements(['TRUNCATE TABLE logs']);
  assert.equal(trunc[0].kind,'truncate');
  const drop=sqlTools.detectUnsafeStatements(['DROP TABLE old_orders']);
  assert.equal(drop[0].kind,'drop');
});

test('SQL parameter detection and substitution ignores strings, comments, and PostgreSQL :: casts',()=>{
  const sql="SELECT * FROM orders WHERE tenant = :tenant AND id = ${orderId} AND note <> ':ignored' AND total::numeric > :minTotal -- :commented";
  assert.deepEqual(sqlTools.uniqueSqlParameters(sql),['tenant','orderId','minTotal']);
  const bound=sqlTools.substituteSqlParameters(sql,{tenant:"o'reilly",orderId:'42',minTotal:'NULL'},'postgres');
  assert.ok(bound.includes("tenant = 'o''reilly'"));
  assert.ok(bound.includes('id = 42'));
  assert.ok(bound.includes("note <> ':ignored'"));
  assert.ok(bound.includes('total::numeric > NULL'));
});

test('dialect helpers quote identifiers and build limits for all 6 supported drivers',()=>{
  assert.equal(dialect.quoteIdent('my_table','mysql'),'`my_table`');
  assert.equal(dialect.quoteIdent('my_table','clickhouse'),'`my_table`');
  assert.equal(dialect.quoteIdent('my_table','sqlServer'),'[my_table]');
  assert.equal(dialect.quoteIdent('my_table','postgres'),'"my_table"');
  assert.equal(dialect.selectLimited('oracle','"T"','*',50),'SELECT * FROM "T" WHERE ROWNUM <= 50');
  assert.equal(dialect.selectLimited('sqlServer','[T]','*',50),'SELECT TOP 50 * FROM [T]');
  assert.equal(dialect.selectLimited('clickhouse','`T`','*',50),'SELECT * FROM `T` LIMIT 50');
});

test('tree actions generate dialect-aware scripts, DDL previews, and folder mutations',()=>{
  const cols=[
    {name:'id',dataType:'INTEGER',nullable:false,default:null,primaryKey:true,comment:null},
    {name:'email',dataType:'TEXT',nullable:false,default:null,primaryKey:false,comment:null}
  ];
  assert.equal(treeActions.generateTableScript('select','oracle','HR','USERS',cols),
    'SELECT "id", "email" FROM "HR"."USERS" WHERE ROWNUM <= 200;\n');
  assert.ok(treeActions.generateTableScript('select','postgres','public','users',cols).includes('LIMIT 200;'));
  assert.ok(treeActions.generateTableScript('insert','mysql','app','users',cols).includes('INSERT INTO `app`.`users`'));
  assert.ok(treeActions.generateTableScript('update','sqlite','main','users',cols).includes('WHERE "id" = :id;'));
  assert.ok(treeActions.generateTableScript('delete','oracle','HR','USERS',cols).includes('DELETE FROM "HR"."USERS"'));
  assert.equal(treeActions.truncateTableSql('sqlite','main','users'),'DELETE FROM "main"."users";');
  assert.equal(treeActions.truncateTableSql('postgres','public','users'),'TRUNCATE TABLE "public"."users";');
  assert.equal(treeActions.dropTableSql('postgres','public','v_users','view'),'DROP VIEW "public"."v_users";');
  assert.equal(treeActions.renameTableSql('mysql','app','a','b'),'RENAME TABLE `app`.`a` TO `app`.`b`;');

  let folders=treeActions.addFolder([],'f1','Production');
  folders=treeActions.moveSourceToFolder(folders,'src-1','f1');
  assert.deepEqual(folders[0].sources,['src-1']);
  folders=treeActions.renameFolder(folders,'f1','Prod');
  assert.equal(folders[0].name,'Prod');
  folders=treeActions.pruneSourceFromFolders(folders,'src-1');
  assert.deepEqual(folders[0].sources,[]);
  folders=treeActions.deleteFolder(folders,'f1');
  assert.equal(folders.length,0);

  assert.equal(treeActions.matchesNameSearch('t_order_item',''),true);
  assert.equal(treeActions.matchesNameSearch('t_order_item','ORDER'),true);
  assert.equal(treeActions.matchesNameSearch('t_order_item','order item'),true);
  assert.equal(treeActions.matchesNameSearch('t_order_item','order customer'),false);
  const ranked=treeActions.filterNamedItems(
    [{name:'my_users'},{name:'user_log'},{name:'users'},{name:'orders'}],
    'user'
  );
  assert.deepEqual(ranked.map(x=>x.name),['user_log','users','my_users']);
});

test('SQL scripts bind quoted names and skip generated columns without losing key predicates',()=>{
  const cols=[{name:'id',primaryKey:true,generated:true},{name:'order item'},{name:'P2'},{name:'total',generated:true}];
  for(const driver of ['oracle','mysql','postgres','sqlite','sqlServer','clickhouse']){
    const script=kind=>treeActions.generateTableScript(kind,driver,'app','T',cols);
    const insert=script('insert'),update=script('update');
    assert.deepEqual(sqlTools.uniqueSqlParameters(insert),['p2_','P2']);
    assert.doesNotMatch(insert,/total|:id|:order item/);
    assert.doesNotMatch(update,/total|:order item/);
    assert.match(update,/WHERE .*id.* = :id;/);
    assert.match(script('delete'),/WHERE .*id.* = :id;/);
    assert.match(script('select'),/total/);
    if(driver==='clickhouse'){
      assert.match(update,/^ALTER TABLE .* UPDATE/);
      assert.match(script('delete'),/^ALTER TABLE .* DELETE\s+WHERE/);
    }
  }
  assert.match(treeActions.generateTableScript('delete','sqlite','main','T',[{name:'x'}]),/WHERE 1 = 0/);
  assert.equal(treeActions.generateTableScript('insert','mysql','app','T',[{name:'id',primaryKey:true,autoIncrement:true}]),'INSERT INTO `app`.`T` () VALUES ();\n');
  assert.equal(treeActions.generateTableScript('insert','postgres','public','T',[{name:'id',primaryKey:true,generated:true}]),'INSERT INTO "public"."T" DEFAULT VALUES;\n');
  assert.throws(()=>treeActions.generateTableScript('insert','oracle','APP','T',[{name:'id',primaryKey:true,generated:true}]),/writable/i);
  assert.throws(()=>treeActions.generateTableScript('update','postgres','public','T',cols.slice(0,1)),/writable/i);
});

test('ER diagram model lays out tables, filters by focus table, and exports Mermaid',()=>{
  const model={
    defaultSchema:'public',
    tables:[
      {schema:'public',name:'users',kind:'table',columns:[{name:'id',dataType:'int',nullable:false,primaryKey:true,hasDefault:true}]},
      {schema:'public',name:'orders',kind:'table',columns:[{name:'id',dataType:'int',nullable:false,primaryKey:true,hasDefault:true},{name:'user_id',dataType:'int',nullable:false,primaryKey:false,hasDefault:false}]},
      {schema:'public',name:'isolated',kind:'table',columns:[{name:'k',dataType:'text',nullable:false,primaryKey:true,hasDefault:false}]}
    ],
    foreignKeys:[{schema:'public',table:'orders',columns:['user_id'],refSchema:'public',refTable:'users',refColumns:['id']}]
  };
  const focused=diagramModel.buildDiagram(model,'public','orders');
  assert.equal(focused.tables.length,2);
  assert.equal(focused.edges.length,1);
  const mermaid=diagramModel.diagramToMermaid(focused);
  assert.ok(mermaid.startsWith('erDiagram\n'));
  assert.ok(mermaid.includes('users ||--o{ orders : "user_id"'));
});

test('ER diagram from table details supports case-insensitive FKs, indexes, and inferred virtual relations',()=>{
  const mkCol=(name,dataType,nullable=true,primaryKey=false)=>({name,dataType,nullable,default:null,primaryKey,comment:null});
  // Case 1: Physical FK with mismatched table casing (SQLite/MySQL DDL spelling)
  const physical=diagramModel.buildDiagramFromDetails([
    {schema:'main',name:'users',details:{comment:null,columns:[mkCol('id','INT',false,true),mkCol('email','TEXT',false)],indexes:[{name:'users_email_uk',unique:true,columns:['email'],key:'unique'}],foreignKeys:[]}},
    {schema:'main',name:'orders',details:{comment:null,columns:[mkCol('id','INT',false,true),mkCol('user_id','INT',false)],indexes:[],foreignKeys:[{schema:'main',table:'orders',columns:['user_id'],refSchema:'',refTable:'Users',refColumns:['id']}]}}
  ],'Selected');
  assert.equal(physical.edges.length,1);
  assert.equal(physical.edges[0].toTable,'main.users');
  assert.equal(physical.inferredEdges.length,0);
  const usersCard=physical.tables.find(t=>t.name==='users');
  assert.equal(usersCard.columns.find(c=>c.name==='email').unique,true);

  // Case 2: No physical FKs -> inferred virtual relations detected by naming convention
  const noFk=diagramModel.buildDiagramFromDetails([
    {schema:'app',name:'t_customer',details:{comment:null,columns:[mkCol('id','BIGINT',false,true),mkCol('name','VARCHAR')],indexes:[],foreignKeys:[]}},
    {schema:'app',name:'t_order',details:{comment:null,columns:[mkCol('order_no','VARCHAR',false,true),mkCol('customer_id','BIGINT',false)],indexes:[],foreignKeys:[]}},
    {schema:'app',name:'t_order_item',details:{comment:null,columns:[mkCol('id','BIGINT',false,true),mkCol('order_no','VARCHAR',false)],indexes:[],foreignKeys:[]}}
  ],'app (3 tables)');
  assert.equal(noFk.edges.length,0);
  assert.equal(noFk.inferredEdges.length,2);
  assert.ok(noFk.inferredEdges.some(e=>e.fromTable==='app.t_order'&&e.toTable==='app.t_customer'&&e.fromColumns[0]==='customer_id'));
  assert.ok(noFk.inferredEdges.some(e=>e.fromTable==='app.t_order_item'&&e.toTable==='app.t_order'&&e.fromColumns[0]==='order_no'));
  assert.ok(diagramModel.diagramToMermaid(noFk,true).includes('t_customer ||..o{ t_order : "customer_id"'));
});

test('schema compare detects added, removed, modified, and identical tables and produces migration SQL',()=>{
  const mkCol=(name,dataType,nullable=true,primaryKey=false)=>({name,dataType,nullable,default:null,primaryKey,comment:null});
  const left=[
    {name:'users',kind:'table',details:{comment:null,columns:[mkCol('id','INTEGER',false,true),mkCol('email','TEXT',false),mkCol('bio','TEXT',true)],indexes:[],foreignKeys:[]}},
    {name:'audit',kind:'table',details:{comment:null,columns:[mkCol('id','INTEGER',false,true)],indexes:[],foreignKeys:[]}}
  ];
  const right=[
    {name:'users',kind:'table',details:{comment:null,columns:[mkCol('id','INTEGER',false,true),mkCol('email','VARCHAR(100)',true)],indexes:[],foreignKeys:[]}},
    {name:'legacy',kind:'table',details:{comment:null,columns:[mkCol('id','INTEGER',false,true)],indexes:[],foreignKeys:[]}}
  ];
  const report=compareModel.compareSchemas({
    leftLabel:'dev.public',rightLabel:'prod.public',leftTables:left,rightTables:right,targetDriver:'postgres',targetSchema:'public'
  });
  assert.deepEqual(report.summary,{added:1,removed:1,modified:1,same:0});
  assert.ok(report.fullSql.includes('CREATE TABLE "public"."audit"'));
  assert.ok(report.fullSql.includes('ALTER TABLE "public"."users" ADD COLUMN "bio" TEXT;'));
  assert.ok(report.fullSql.includes('DROP TABLE "public"."legacy";'));
});

test('result JSON and Markdown formatters serialize snapshots accurately',()=>{
  const grid={
    columns:[{name:'id',typeName:'INT'},{name:'name',typeName:'TEXT'}],
    rows:[['1','Ada | Lovelace'],['2',null]],
    hasMore:false,elapsedMs:1,truncated:0,cutCells:[]
  };
  assert.deepEqual(JSON.parse(gridToJson(grid)),[{id:'1',name:'Ada | Lovelace'},{id:'2',name:null}]);
  const md=gridToMarkdown(grid);
  assert.ok(md.includes('| id | name |'));
  assert.ok(md.includes('Ada \\| Lovelace'));
  assert.ok(md.includes('*NULL*'));
});

test('grid copy supports TSV, header, CSV, One-Row, Rows as TSV/CSV, SQL INSERT/UPDATE/DELETE, JSON, Markdown, and Aggregations',()=>{
  const grid={
    columns:[
      {name:'id',typeName:'INTEGER',primaryKey:true},
      {name:'code',typeName:'VARCHAR'},
      {name:'amount',typeName:'DECIMAL'}
    ],
    rows:[
      ['1','01','10.5'],
      ['2','02',null],
      ['3','03','20']
    ]
  };
  const target={dialect:'mysql',schema:'ecif',table:'acct_group'};
  // Non-contiguous rows 0 and 2, all columns
  const sel={rows:[0,2],columns:[0,1,2]};
  assert.equal(gridCopy.formatGridCopy(grid,sel,'tsv',target),'1\t01\t10.5\n3\t03\t20');
  assert.equal(gridCopy.formatGridCopy(grid,sel,'tsvHeader',target),'id\tcode\tamount\n1\t01\t10.5\n3\t03\t20');
  assert.equal(gridCopy.formatGridCopy(grid,sel,'csv',target),'"1","01","10.5"\r\n"3","03","20"');
  assert.equal(gridCopy.formatGridCopy(grid,{rows:[0,1,2],columns:[1]},'oneRow',target),"'01', '02', '03'");
  // Rows as TSV copies full rows even if only column 1 is selected
  assert.equal(gridCopy.formatGridCopy(grid,{rows:[0,2],columns:[1]},'rowsTsv',target),'1\t01\t10.5\n3\t03\t20');
  assert.equal(gridCopy.formatGridCopy(grid,{rows:[0,2],columns:[1]},'rowsCsv',target),'"1","01","10.5"\r\n"3","03","20"');
  // SQL INSERT / UPDATE / DELETE
  assert.equal(
    gridCopy.formatGridCopy(grid,{rows:[0,1],columns:[0,1,2]},'insert',target),
    "INSERT INTO `ecif`.`acct_group` (`id`, `code`, `amount`) VALUES (1, '01', 10.5);\nINSERT INTO `ecif`.`acct_group` (`id`, `code`, `amount`) VALUES (2, '02', NULL);"
  );
  assert.equal(
    gridCopy.formatGridCopy(grid,{rows:[1],columns:[0,1,2]},'update',target),
    "UPDATE `ecif`.`acct_group` SET `code` = '02', `amount` = NULL WHERE `id` = 2;"
  );
  assert.equal(
    gridCopy.formatGridCopy(grid,{rows:[0,2],columns:[0,1,2]},'delete',target),
    'DELETE FROM `ecif`.`acct_group` WHERE `id` = 1;\nDELETE FROM `ecif`.`acct_group` WHERE `id` = 3;'
  );
  // Table inference from SQL
  assert.deepEqual(gridCopy.inferTableFromSql('/* lead */ SELECT * FROM ecif.tac_clientaddress WHERE id = 1'),{schema:'ecif',table:'tac_clientaddress'});
  assert.deepEqual(gridCopy.inferTableFromSql('SELECT * FROM "users"'),{table:'users'});
  assert.deepEqual(gridCopy.inferTableFromSql('SELECT 1'),{table:'table_name'});
  // Aggregation stats
  const stats=gridCopy.computeAggregation(grid,{rows:[0,1,2],columns:[2]});
  assert.equal(stats.count,3);
  assert.equal(stats.nonNull,2);
  assert.equal(stats.sum,30.5);
  assert.equal(stats.avg,15.25);
  assert.equal(stats.min,10.5);
  assert.equal(stats.max,20);
});

const binary=process.env.VSCODE_DB_SERVER_BINARY;
test('native .NET 11 server: explain plan, ER completion graph, schema compare, folders, and history clear',{skip:!binary},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'vscode-db-features-'));
  const dbA=join(dir,'a.sqlite');
  const dbB=join(dir,'b.sqlite');
  execFileSync('sqlite3',[dbA,`
    CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), total REAL);
    INSERT INTO customers VALUES (1, 'Alice');
    INSERT INTO orders VALUES (10, 1, 99.5);
  `]);
  execFileSync('sqlite3',[dbB,`
    CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT NOT NULL, tier TEXT);
    CREATE TABLE legacy_log(id INTEGER PRIMARY KEY);
  `]);
  const sidecar=new Sidecar({binary,storage:join(dir,'storage')});
  try{
    const srcA={id:'sqlite-a',name:'DB A',driver:'sqlite',file:dbA,readOnly:false,color:'green',comment:'Primary test DB'};
    const srcB={id:'sqlite-b',name:'DB B',driver:'sqlite',file:dbB,readOnly:true};
    await sidecar.saveSource(srcA);
    await sidecar.saveSource(srcB);
    const loaded=await sidecar.sources();
    assert.equal(loaded.find(s=>s.id==='sqlite-a')?.color,'green');
    assert.equal(loaded.find(s=>s.id==='sqlite-a')?.comment,'Primary test DB');

    // 1. Folders round-trip
    const folders=treeActions.moveSourceToFolder(treeActions.addFolder([],'f-prod','Test Group'),'sqlite-a','f-prod');
    await sidecar.saveSourceFolders(folders);
    const savedFolders=await sidecar.sourceFolders();
    assert.equal(savedFolders.length,1);
    assert.equal(savedFolders[0].name,'Test Group');
    assert.deepEqual(savedFolders[0].sources,['sqlite-a']);

    // 2. Explain Plan
    await sidecar.connect(srcA);
    const plan=await sidecar.explain({id:'sqlite-a',statement:'SELECT c.name, o.total FROM customers c JOIN orders o ON o.customer_id = c.id'});
    assert.ok(plan.length>=1,'Expected at least one plan node from SQLite EXPLAIN QUERY PLAN');

    // 3. Completion -> ER Diagram with real FK edge
    const comp=await sidecar.completion('sqlite-a');
    const diagram=diagramModel.buildDiagram(comp,'main');
    assert.equal(diagram.tables.length,2);
    assert.equal(diagram.edges.length,1);
    assert.ok(diagramModel.diagramToMermaid(diagram).includes('customers ||--o{ orders'));

    const names=['orders','customers'];
    const batch=await sidecar.diagramDetails('sqlite-a','main',names);
    const graph=details=>diagramModel.buildDiagramFromDetails(names.map((name,i)=>({schema:'main',name,details:details[i]})));
    assert.deepEqual(graph(batch),graph(await Promise.all(names.map(name=>sidecar.tableDetails('sqlite-a','main',name)))));
    await assert.rejects(sidecar.diagramDetails('sqlite-a','main',Array(51).fill('orders')),/1 to 50/);

    // 4. Real Schema Compare between two SQLite DBs
    await sidecar.connect(srcB);
    const snap=async(id)=>{
      const tables=await sidecar.tables(id,'main');
      const out=[];
      for(const t of tables)out.push({name:t.name,kind:t.kind,details:await sidecar.tableDetails(id,'main',t.name)});
      return out;
    };
    const diff=compareModel.compareSchemas({
      leftLabel:'A.main',rightLabel:'B.main',leftTables:await snap('sqlite-a'),rightTables:await snap('sqlite-b'),
      targetDriver:'sqlite',targetSchema:'main'
    });
    assert.deepEqual(diff.summary,{added:1,removed:1,modified:1,same:0});

    // 5. Query history + clear history
    await sidecar.query({id:'sqlite-a',text:'SELECT COUNT(*) FROM customers',from:0,to:30,maxRows:10});
    assert.ok((await sidecar.history('sqlite-a')).length>=1);
    await sidecar.removeHistory('sqlite-a');
    assert.equal((await sidecar.history('sqlite-a')).length,0);

    // 6. Multi-statement batch (>10 statements, like DELETE + 15 INSERTs)
    const batchSql=[
      'DELETE FROM orders WHERE id >= 100;',
      ...Array.from({length:15},(_,i)=>`INSERT INTO orders VALUES (${100+i}, 1, ${i+1});`),
      'SELECT COUNT(*) FROM orders WHERE id >= 100;'
    ].join('\n');
    const batchOutcomes=await sidecar.query({id:'sqlite-a',text:batchSql,from:0,to:batchSql.length,maxRows:50});
    assert.equal(batchOutcomes.length,17);
    assert.equal(batchOutcomes[16].kind,'rows');
    assert.equal(batchOutcomes[16].grid.rows[0][0],'15');
  }finally{
    await sidecar.stop();
    await rm(dir,{recursive:true,force:true});
  }
});

test('workspace sidecars share sources and folders but clear history independently',{skip:!binary},async()=>{
  const storage=await mkdtemp(join(tmpdir(),'vscode-db-workspaces-'));
  const global=new Sidecar({binary,storage});
  const a=new Sidecar({binary,storage,workspaceStorage:join(storage,'a')});
  const b=new Sidecar({binary,storage,workspaceStorage:join(storage,'b')});
  try{
    const file=join(storage,'db.sqlite');
    execFileSync('sqlite3',[file,'CREATE TABLE example(id INTEGER);']);
    const id='workspace-fixture';
    await global.saveSource({id,name:'Shared',driver:'sqlite',file,readOnly:true});
    const folders=treeActions.moveSourceToFolder(treeActions.addFolder([],'f','Group'),id,'f');
    await global.saveSourceFolders(folders);
    for(const [index,db] of [a,b].entries()){
      assert.equal((await db.sources())[0].id,id);
      assert.deepEqual(await db.sourceFolders(),folders);
      await db.connect((await db.sources())[0]);
      const text='SELECT '+index;
      await db.query({id,text,from:0,to:text.length,maxRows:10});
      for(let i=0;i<30&&!(await db.history(id)).length;i++)await new Promise(resolve=>setTimeout(resolve,30));
      assert.deepEqual((await db.history(id)).map(entry=>entry.text),[text]);
    }
    await a.removeHistory(id);
    assert.deepEqual(await a.history(id),[]);
    assert.equal((await b.history(id))[0].text,'SELECT 1');
    assert.deepEqual(await global.history(id),[]);
  }finally{
    await Promise.all([global.stop(),a.stop(),b.stop()]);
    await rm(storage,{recursive:true,force:true});
  }
});

test('workspace membership, default and schemas persist independently of the view filter',async()=>{
  const {WorkspaceConnections}=loadTs('src/workspace-connections.ts');
  const values=new Map();
  const storage={get:key=>values.get(key),update:async(key,value)=>values.set(key,value)};
  const workspace=new WorkspaceConnections(storage);
  assert.equal(workspace.scope,'all');
  await workspace.link(['a','b']);
  await workspace.setDefault('b');
  await workspace.rememberSchema('b','public');
  const folders=[{id:'f',name:'Shared',sources:['b','other']},{id:'g',name:'Other',sources:['other']}];
  assert.deepEqual(workspace.folders(folders,new Map([['b',true]])),[{...folders[0],sources:['b']}]);
  await workspace.setScope('all');
  assert.deepEqual(workspace.folders(folders,new Map()),folders);
  const restored=new WorkspaceConnections(storage);
  assert.equal(restored.scope,'all');
  assert.equal(restored.defaultId,'b');
  assert.equal(restored.schema('b'),'public');
  assert.equal(restored.has('a'),true);
  await restored.setScope('workspace');
  await restored.unlink(['a','b']);
  assert.equal(restored.scope,'workspace');
  assert.equal(restored.visible('b'),false);
  assert.equal(restored.schema('b'),undefined);
  assert.equal(restored.defaultId,undefined);
  const empty=new WorkspaceConnections();
  assert.equal(empty.enabled,false);
  assert.equal(empty.visible('b'),true);
});
