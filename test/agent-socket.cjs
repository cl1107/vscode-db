const {createServer}=require('node:net');
const {mkdtemp,rmdir}=require('node:fs/promises');
const {join}=require('node:path');

// Probe separately so a regression in gateway startup never causes a skip.
async function canListen(t) {
  if(process.platform==='win32')return true;
  if(!['darwin','linux'].includes(process.platform)) {
    t.skip('Unix sockets require macOS or Linux');
    return false;
  }
  const dir=await mkdtemp('/tmp/vscode-db-probe-');
  const server=createServer();
  try {
    await new Promise((resolve,reject)=>{
      server.once('error',reject);
      server.listen(join(dir,'probe.sock'),resolve);
    });
    return true;
  } catch(error) {
    if(process.env.GITHUB_ACTIONS||!['EPERM','EACCES'].includes(error.code))throw error;
    t.skip('Sandbox does not permit Unix sockets');
    return false;
  } finally {
    if(server.listening)await new Promise(resolve=>server.close(resolve));
    await rmdir(dir);
  }
}

module.exports={canListen};
