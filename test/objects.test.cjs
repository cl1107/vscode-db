const assert=require('node:assert/strict');
const {test}=require('node:test');
const {execFileSync}=require('node:child_process');
const {mkdtemp,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {buildSync}=require('esbuild');
const {Sidecar}=require('../dist/sidecar.js');
const code=buildSync({entryPoints:[resolve(__dirname,'../src/objects.ts')],bundle:true,platform:'node',format:'cjs',external:['vscode'],write:false}).outputFiles[0].text;
const compiled={exports:{}};
let provider,visible;
const fake={
 Uri:{from:({scheme,path})=>({scheme,path,toString:()=>scheme+':'+path})},
 workspace:{registerTextDocumentContentProvider(_scheme,value){provider=value;return {dispose(){}};},onDidCloseTextDocument(){return {dispose(){}};}},
 window:{async showTextDocument(uri){visible=provider.provideTextDocumentContent(uri);}},
};
new Function('module','exports','require',code)(compiled,compiled.exports,name=>name==='vscode'?fake:require(name));
const {tableObjectNodes,schemaObjectNodes,openObjectDocument}=compiled.exports;
test('catalog groups, distinguishes index vs constraint and opens Oracle routines with exact scope',async()=>{
 const calls=[];
 const addr={id:'oracle',schema:'APP',table:'T'};
 const engine={async objectCommand(cmd,args){
   calls.push({cmd,args});
   if(cmd==='db_table_details')return {columns:[{name:'ID',primaryKey:true,nullable:false}],
     indexes:[{name:'PK_T',unique:true,key:'primary',columns:['ID']},{name:'I_T',unique:true,columns:['ID']}],
     foreignKeys:[{columns:['ID'],refSchema:'APP',refTable:'R',refColumns:['ID']}],triggers:[{name:'TR',timing:'before',events:'insert'}]};
   if(cmd==='db_schema_objects')return {routines:[{name:'PROC',kind:'procedure',arguments:'X NUMBER'}],packages:[{name:'P'}],sequences:[{name:'S',dataType:'NUMBER'}]};
   return 'CREATE OR REPLACE PACKAGE P AS END;';
 }};
 const groups=await tableObjectNodes(engine,addr);
 assert.equal(groups.find(g=>g.label==='Constraints').children.filter(child=>child.label==='PK_T').length,1);
 assert.ok(!groups.find(g=>g.label==='Constraints').children.some(child=>child.label==='I_T'));
 assert.match(groups.find(g=>g.label==='Foreign Keys').children[0].detail,/APP\.R \(ID\)/);
 const scope={id:'oracle',schema:'APP'};
 const objects=await schemaObjectNodes(engine,scope);
 assert.deepEqual(objects.map(g=>g.label),['Routines','Packages','Sequences']);
 await openObjectDocument({subscriptions:[]},engine,objects[1].children[0]);
 assert.equal(visible,'CREATE OR REPLACE PACKAGE P AS END;');
 assert.deepEqual(calls.at(-1),{cmd:'db_object_ddl',args:{...scope,kind:'package',name:'P'}});
});
test('official SQLite object metadata and native trigger definition',{skip:!process.env.VSCODE_DB_SERVER_BINARY},async()=>{
 const path=await mkdtemp(join(tmpdir(),'vscode-db-objects-'));
 const file=join(path,'fixture.sqlite');
 const engine=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(path,'engine')});
 const source={id:'object-fixture',name:'Objects Fixture',driver:'sqlite',file,readOnly:true};
 try{
  execFileSync('sqlite3',[file,`CREATE TABLE parent(id INTEGER PRIMARY KEY);
   CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id));
   CREATE INDEX idx_child ON child(parent_id);
   CREATE TRIGGER tr_child AFTER INSERT ON child BEGIN SELECT 1; END;`]);
  await engine.saveSource(source);
  await engine.connect(source);
  const addr={id:source.id,schema:'main',table:'child'};
  assert.deepEqual(await schemaObjectNodes(engine,{id:source.id,schema:'main'}),[]);
  const groups=await tableObjectNodes(engine,addr);
  assert.ok(groups.find(g=>g.label==='Indexes').children.some(x=>x.label==='idx_child'));
  assert.ok(groups.find(g=>g.label==='Constraints').children.some(x=>x.label==='PRIMARY KEY'));
  assert.match(groups.find(g=>g.label==='Foreign Keys').children[0].detail,/parent/);
  const tr=groups.find(g=>g.label==='Triggers').children.find(x=>x.label==='tr_child');
  assert.ok(tr);
  await openObjectDocument({subscriptions:[]},engine,tr);
  assert.match(visible,/CREATE TRIGGER tr_child/);
 }finally{
  engine.dispose();
  await new Promise(resolve=>setTimeout(resolve,500));
  await rm(path,{recursive:true,force:true});
 }
});
test('Oracle sequence DDL fallback quotes catalog names and does not retry on other drivers',async()=>{
 let text='';
 const d={kind:'ddl',objectKind:'sequence',name:"S'2",address:{id:'fixture',schema:'APP'}};
 const fakeEngine={
  async objectCommand(){throw new Error('upstream rejected sequence query');},
  async sources(){return [{id:'fixture',driver:'oracle'}];},
  async query(value){text=value.text;return [{kind:'rows',grid:{rows:[['CREATE SEQUENCE S']],truncated:0}}];},
 };
 const {objectDefinition}=compiled.exports;
 assert.equal(await objectDefinition(fakeEngine,d),'CREATE SEQUENCE S');
 assert.equal(text,"SELECT DBMS_METADATA.GET_DDL('SEQUENCE', 'S''2', 'APP') AS DDL FROM DUAL");
 await assert.rejects(objectDefinition({...fakeEngine,async sources(){return [{id:'fixture',driver:'mysql'}];}},d),/upstream rejected/);
});

for(const driver of ['mysql','oracle']){
 const upper=driver.toUpperCase();
 const port=process.env['VSCODE_DB_FIXTURE_'+upper+'_PORT'];
 const password=process.env['VSCODE_DB_FIXTURE_'+upper+'_PASSWORD'];
 test(`disposable ${driver==='mysql'?'MySQL':'Oracle'} object explorer: catalog folders and read-only definitions`,{
  skip:!process.env.VSCODE_DB_SERVER_BINARY||!port||!password,timeout:70_000,
 },async()=>{
  const dir=await mkdtemp(join(tmpdir(),'vscode-db-catalog-'));
  const db=new Sidecar({binary:process.env.VSCODE_DB_SERVER_BINARY,storage:join(dir,'engine')});
  const oracle=driver==='oracle',schema=oracle?'VSCODE_FIXTURE':'vscode_db_fixture';
  const source={id:'fixture-catalog',name:'CI Catalog',driver,host:'127.0.0.1',port:Number(port),database:oracle?'FREEPDB1':schema,
    user:oracle?schema:'vscode_fixture',ssl:'prefer',readOnly:false};
  const execute=async text=>{
    const [result]=await db.query({id:source.id,text,from:0,to:text.length,maxRows:1});
    assert.ok(result&&result.kind!=='error',JSON.stringify(result));
  };
  const group=(groups,label)=>groups.find(g=>g.label===label)?.children??[];
  const object=(groups,folder,name)=>group(groups,folder).find(child=>child.label.toLowerCase()===name.toLowerCase());
  const verifyDefinition=async(node,pattern)=>{
    assert.ok(node);
    await openObjectDocument({subscriptions:[]},db,node);
    assert.match(visible,pattern);
  };
  try{
    await db.saveSource(source);
    await db.connect(source,password);
    const type=oracle?'NUMBER(20)':'BIGINT';
    await execute(`CREATE TABLE VDB_CAT_PARENT (ID ${type} PRIMARY KEY)`);
    await execute(`CREATE TABLE VDB_CAT_CHILD (ID ${type} PRIMARY KEY, PARENT_ID ${type} NOT NULL, CONSTRAINT VDB_CAT_FK FOREIGN KEY (PARENT_ID) REFERENCES VDB_CAT_PARENT(ID))`);
    await execute('CREATE INDEX VDB_CAT_INDEX ON VDB_CAT_CHILD(PARENT_ID)');
    if(oracle) {
      await execute('CREATE SEQUENCE VDB_CAT_SEQUENCE START WITH 1');
      await execute('CREATE OR REPLACE PROCEDURE VDB_CAT_PROC AS BEGIN NULL; END;');
      await execute('CREATE OR REPLACE PACKAGE VDB_CAT_PACKAGE AS PROCEDURE P; END;');
      await execute('CREATE OR REPLACE TRIGGER VDB_CAT_TRIGGER BEFORE INSERT ON VDB_CAT_CHILD FOR EACH ROW BEGIN NULL; END;');
    } else {
      await execute('CREATE PROCEDURE VDB_CAT_PROC() SELECT 1');
      await execute('CREATE TRIGGER VDB_CAT_TRIGGER BEFORE INSERT ON VDB_CAT_CHILD FOR EACH ROW SET NEW.ID = NEW.ID');
    }
    const scoped={id:source.id,schema};
    const table='VDB_CAT_CHILD';
    const groups=await tableObjectNodes(db,{...scoped,table});
    assert.ok(object(groups,'Indexes','VDB_CAT_INDEX'));
    assert.ok(group(groups,'Constraints').length);
    assert.ok(group(groups,'Foreign Keys').some(x=>/vdb_cat_parent/i.test(x.detail)));
    await verifyDefinition(object(groups,'Triggers','VDB_CAT_TRIGGER'),/trigger[\s\S]+vdb_cat_trigger/i);
    const catalog=await schemaObjectNodes(db,scoped);
    await verifyDefinition(object(catalog,'Routines','VDB_CAT_PROC'),/procedure[\s\S]+vdb_cat_proc/i);
    if(oracle) {
      await verifyDefinition(object(catalog,'Sequences','VDB_CAT_SEQUENCE'),/sequence[\s\S]+vdb_cat_sequence/i);
      await verifyDefinition(object(catalog,'Packages','VDB_CAT_PACKAGE'),/package[\s\S]+vdb_cat_package/i);
    } else {
      assert.deepEqual(group(catalog,'Packages'),[]);
      assert.deepEqual(group(catalog,'Sequences'),[]);
    }
  }finally{
    await db.stop();
    await rm(dir,{recursive:true,force:true});
  }
 });
}
