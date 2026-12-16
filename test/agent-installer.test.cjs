const {strict: assert}=require('node:assert');
const {test}=require('node:test');
const {mkdtemp,writeFile,readFile,symlink,stat,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {buildSync}=require('esbuild');

const {text}=buildSync({
  entryPoints:['src/agent/install-cli.ts'],platform:'node',bundle:true,external:['vscode'],write:false,
}).outputFiles[0];
const testModule={exports:{}};
new Function('require','exports','module',text)(
  name=>name==='vscode'?{}:require(name),testModule.exports,testModule,
);
const {installCliBundle}=testModule.exports;
const header='#!/usr/bin/env node\n/* vscode-db managed CLI */\n';

test('CLI install is executable, refresh requires prior install, and conflicts are preserved', {
  skip:process.platform!=='linux'&&process.platform!=='darwin',
},async()=>{
  const directory=await mkdtemp(join(tmpdir(),'vscdb-install-'));
  try {
    const source=join(directory,'source.js'), target=join(directory,'bin','vscode-db');
    await writeFile(source,header+'console.log(1)\n');
    await installCliBundle(source,target,true);
    await assert.rejects(stat(target),{code:'ENOENT'});
    await installCliBundle(source,target,false);
    assert.equal((await stat(target)).mode&0o777,0o700);
    const first=await readFile(target,'utf8');
    assert.equal(first,header+'console.log(1)\n');
    await writeFile(source,header+'console.log(2)\n');
    await installCliBundle(source,target,true);
    assert.equal(await readFile(target,'utf8'),header+'console.log(2)\n');
    await writeFile(target,'other program');
    await assert.rejects(installCliBundle(source,target,false),/not a managed/);
    assert.equal(await readFile(target,'utf8'),'other program');
    await rm(target);
    await symlink(source,target);
    await assert.rejects(installCliBundle(source,target,false));
    assert.equal(await readFile(source,'utf8'),header+'console.log(2)\n');
  } finally { await rm(directory,{recursive:true,force:true}); }
});
