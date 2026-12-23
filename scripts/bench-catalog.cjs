// Measure client-visible RPC latency. Run each client with its own isolated profile.
const {mkdtemp,rm}=require('node:fs/promises');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const assert=require('node:assert/strict');
const {performance}=require('node:perf_hooks');

async function measure({Sidecar,binary,source,password,sshSecret,schema,table,count=5,report=()=>{}}){
  const samples={};
  async function time(key,fn){
    const start=performance.now();
    const result=await fn();
    (samples[key]??=[]).push(+(performance.now()-start).toFixed(3));
    report(samples);
    return result;
  }
  const storage=await mkdtemp(join(tmpdir(),'db-catalog-'));
  const db=new Sidecar({binary,storage});
  const {id}=source;

  try{
    await time('start',()=>db.start());
    await time('profile',()=>db.saveSource(source));
    await time('connect',()=>db.connect(source,password,sshSecret));
    samples.ready=[+(samples.start[0]+samples.profile[0]+samples.connect[0]).toFixed(3)];
    const schemas=schema?[]:(await db.schemas(id)).filter(n=>!['information_schema','mysql','performance_schema','sys'].includes(n)).sort();
    let names;
    for(const name of [...new Set([schema,...schemas].filter(Boolean))]){
      const tables=(await db.tables(id,name)).filter(t=>t.kind==='table').map(t=>t.name).sort();
      if(!names||tables.length>names.length){schema=name;names=tables.slice(0,20)}
      if(names.length===20)break;
    }
    assert.ok(names?.length);
    table??=names[0];
    const target={id,schema,table};
    assert.equal(names.length,20,'Benchmark requires 20 tables in one schema.');
    const query=async()=>{
      const text=source.driver==='oracle'?'SELECT 1 FROM DUAL':'SELECT 1';
      const rows=await db.query({id,text,from:0,to:text.length,maxRows:10});
      assert.equal(rows[0]?.grid?.rows[0]?.[0],'1');
    };
    const diagram=async names=>{
      const items=[];
      if(db.diagramDetails)items.push(...await db.diagramDetails(id,schema,names));
      else for(let i=0;i<names.length;i+=8){
        items.push(...await Promise.all(names.slice(i,i+8).map(name=>db.tableDetails(id,schema,name))));
      }
      assert.equal(items.length,names.length);
      assert.ok(items.every(item=>item.columns.length));
    };
    const ddl=async()=>assert.match(await db.tableCommand('db_ddl',target),/CREATE/i);
    for(let i=0;i<count;i++){
      assert.ok((await time('schemas',()=>db.schemas(id))).includes(schema));
      const tables=await time('tables',()=>db.tables(id,schema));
      const batch=tables.filter(t=>t.kind==='table').map(t=>t.name).sort().slice(0,20);
      assert.deepEqual(batch,names);
      names=batch;
      await time(i?'ddl':'firstDdl',ddl);
      await time('select',query);
      await time('er1',()=>diagram([table]));
      await time('er20',()=>diagram(names));
      assert.ok((await time('details',()=>db.tableDetails(id,schema,table))).columns.length);
      const page=await time('page',()=>db.tableCommand('db_table_page',{...target,request:db.nextRequestId(),offset:0,limit:50,sort:[],filter:null}));
      assert.ok(Array.isArray(page.result.rows));
      if(!i)assert.ok((await time('completion',()=>db.completion(id))).tables.length);
    }
    if(db.diagramDetails){
      const rows=await db.diagramDetails(id,schema,names);
      const fields=({columns,indexes,foreignKeys})=>({columns:columns.map(({name,dataType,primaryKey,nullable})=>({name,dataType,primaryKey,nullable})),indexes,foreignKeys});
      for(const [i,name] of names.entries())assert.deepEqual(fields(rows[i]),fields(await db.tableDetails(id,schema,name)));
    }
    return samples;
  }finally{
    await db.stop();
    await rm(storage,{recursive:true,force:true});
  }
}
module.exports={measure};

async function compare(){
  const {execFileSync}=require('node:child_process');
  const {buildSync}=require('esbuild');
  const {writeFile}=require('node:fs/promises');
  const {resolve}=require('node:path');
  const legacy='55523428a3e61c92408421e8e0b79f330dbc26b4';
  const dir=await mkdtemp(join(tmpdir(),'db-compare-'));
  try{
    const remote=process.argv.includes('--mysql');
    const file=join(dir,'fixture.sqlite');
    const create=Array.from({length:20},(_,i)=>
      `CREATE TABLE t${i}(id INTEGER PRIMARY KEY, label TEXT NOT NULL, parent INTEGER REFERENCES t0(id));
       CREATE INDEX ix${i} ON t${i}(parent);`).join('\n');
    if(!remote)execFileSync('sqlite3',[file,create+`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<5000)
      INSERT INTO t0 SELECT x, 'item-'||x, 1 FROM n;`]);
    const saved=process.argv.includes('--baseline');
    const baseline=saved?require(`../docs/benchmarks/${remote?'mysql':'sqlite'}.json`):undefined;
    const clients={current:[require('../dist/sidecar.js'),process.env.VSCODE_DB_SERVER_BINARY]};
    if(!saved){
      const archive=execFileSync('git',['archive',legacy,'src']);
      execFileSync('tar',['-xf','-','-C',dir],{input:archive});
      buildSync({entryPoints:[join(dir,'src/sidecar.ts')],outfile:join(dir,'legacy.cjs'),bundle:true,
        platform:'node',nodePaths:[resolve('node_modules')]});
      clients.old=[require(join(dir,'legacy.cjs')),process.env.OPENIDEA_SERVER];
    }
    // Keep credentials out of command arguments, child process environments and reports.
    const input=remote?JSON.parse(require('node:fs').readFileSync(0,'utf8')):{};
    if(remote)assert.equal(input.source?.driver,'mysql');
    const source=input.source??{id:'bench',driver:'sqlite',name:'bench',file,readOnly:false};
    const results={old:baseline?.results.old??{},current:{}};
    const pilot={};
    const run=async label=>{
      const [client,binary]=clients[label];
      assert.ok(binary,`Missing ${label} server executable path.`);
      return measure({Sidecar:client.Sidecar,binary,source,schema:remote?input.schema:'main',
        password:input.password,sshSecret:input.sshSecret,count:5});
    };
    for(const label of ['old','current'])if(clients[label])pilot[label]=await run(label);
    for(const label of ['old','current','current','old','old','current']){
      if(!clients[label])continue;
      const data=await run(label);
      for(const [key,values] of Object.entries(data))(results[label][key]??=[]).push(...values);
    }
    const avg=a=>a.reduce((s,x)=>s+x,0)/a.length;
    const rows=Object.entries(results.old).map(([operation,a])=>{
      const b=results.current[operation];
      assert.equal(a.length,b.length);
      return {operation,n:a.length,oldMs:+avg(a).toFixed(3),newMs:+avg(b).toFixed(3),slower:avg(b)>avg(a)};
    });
    console.table(rows);
    const output=process.argv.slice(2).find(arg=>!arg.startsWith('--'));
    if(output)await writeFile(output,JSON.stringify({driver:source.driver,platform:process.platform,arch:process.arch,
      legacy,old:baseline?.old??clients.old[0].VERSION,current:clients.current[0].VERSION,rows,results,pilot},null,2)+'\n');
    if(rows.some(row=>row.slower))process.exitCode=1;
  }finally{await rm(dir,{recursive:true,force:true});}
}
if(require.main===module)compare().catch(e=>{console.error(process.argv.includes('--mysql')?'MySQL benchmark failed ('+(e.code??e.name)+')':e);process.exitCode=2;});
