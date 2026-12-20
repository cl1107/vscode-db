const {runTests}=require('@vscode/test-electron');
const {resolve,join}=require('node:path');
const {mkdir,mkdtemp,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
(async()=>{
  const dir=await mkdtemp(join(tmpdir(),'vscode-db-vscode-'));
  try {
    const workspace=join(dir,'workspace');
    await mkdir(workspace);
    const extensionTestsEnv={};
    if(process.env.VSCODE_DB_SERVER_BINARY){
      extensionTestsEnv.VSCODE_DB_SERVER_BINARY=process.env.VSCODE_DB_SERVER_BINARY;
    }
    await runTests({
      vscodeExecutablePath:process.env.VSCODE_EXECUTABLE,
      extensionDevelopmentPath:resolve(__dirname,'..'),
      extensionTestsPath:resolve(__dirname,'vscode-suite.cjs'),
      launchArgs:[workspace,'--use-inmemory-secretstorage',...(process.platform==='darwin'?['--use-mock-keychain']:[]),
        '--disable-telemetry','--disable-updates','--disable-background-networking','--disable-extensions','--skip-welcome','--skip-release-notes','--disable-workspace-trust','--user-data-dir',dir,'--extensions-dir',join(dir,'extensions')],
      extensionTestsEnv
    });
  }finally{await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:150});}
})().catch(e=>{console.error(e);process.exitCode=1;});
