const {runTests}=require('@vscode/test-electron');
const {resolve,join}=require('node:path');
const {mkdir,mkdtemp,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
(async()=>{
  if(!process.env.OPENIDEA_SERVER_BINARY)throw new Error('Set OPENIDEA_SERVER_BINARY to a verified v0.1.57 executable.');
  const dir=await mkdtemp(join(tmpdir(),'vscode-db-vscode-'));
  try {
    const workspace=join(dir,'workspace');
    await mkdir(workspace);
    await runTests({
      vscodeExecutablePath:process.env.VSCODE_EXECUTABLE,
      extensionDevelopmentPath:resolve(__dirname,'..'),
      extensionTestsPath:resolve(__dirname,'vscode-suite.cjs'),
      launchArgs:[workspace,'--disable-extensions','--skip-welcome','--skip-release-notes','--disable-workspace-trust','--user-data-dir',dir,'--extensions-dir',join(dir,'extensions')],
      extensionTestsEnv:{OPENIDEA_SERVER_BINARY:process.env.OPENIDEA_SERVER_BINARY}
    });
  }finally{await rm(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
