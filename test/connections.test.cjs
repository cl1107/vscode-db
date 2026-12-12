const assert=require('node:assert/strict');
const {test}=require('node:test');
const {buildSync}=require('esbuild');

function harness(options){
  const frames=[];
  let receive,closed=false,dispose;
  const panel={webview:{cspSource:'vscode-webview:',asWebviewUri:x=>x,onDidReceiveMessage(fn){receive=fn;return{dispose(){}};},
    postMessage(message){frames.push(message);return Promise.resolve(true);}},
    dispose(){closed=true;dispose?.();},onDidDispose(fn){dispose=fn;return{dispose(){}};}
  };
  const vscode={Uri:{joinPath:(...parts)=>parts.join('/')},ViewColumn:{Active:1},window:{createWebviewPanel:()=>panel}};
  const code=buildSync({entryPoints:['src/connections.ts'],bundle:true,write:false,platform:'node',external:['vscode'],target:'node22'}).outputFiles[0].text;
  const mod={exports:{}};
  new Function('module','exports','require',code)(mod,mod.exports,name=>name==='vscode'?vscode:require(name));
  mod.exports.openConnectionEditor({extensionUri:'root',subscriptions:[]},options);
  return {frames,html:panel.webview.html,send:x=>receive(x),get closed(){return closed;}};
}
const draft={name:'Test',driver:'mysql',host:'localhost',port:'3306',database:'sample',user:'reader',password:'secret',ssl:'prefer',readOnly:true};

test('an unsuccessful test is rendered inline and corrected settings can be retried and saved without restarting',async()=>{
  let saved, number=0;
  const launched=harness({
    test:async (_source,password)=>{assert.equal(password,'secret');if(++number===1)throw new Error('Check secret');return 'MySQL 8';},
    save:async (source,password)=>{saved={source,password};}
  });
  await launched.send({action:'test',draft});
  assert.equal(launched.closed,false);
  assert.deepEqual(launched.frames.at(-1),{action:'status',ok:false,text:'Check ••••••'});
  const corrected={...draft,host:'db.example'};
  await launched.send({action:'test',draft:corrected});
  assert.equal(launched.frames.at(-1).ok,true);
  await launched.send({action:'save',draft:corrected});
  assert.equal(saved.source.host,'db.example');
  assert.equal(saved.source.readOnly,true);
  assert.equal(saved.password,'secret');
  assert.equal(launched.closed,true);
});

test('edit seeds no password, preserves the same target secret and does not reuse it on a different target',async()=>{
  const {password:_,...rest}=draft;
  const original={...rest,id:'saved',port:3306,password:'do-not-ship',name:'</script>'};
  const passwords=[];
  const launched=harness({source:original,test:async (_source,password)=>{passwords.push(password);return '';},save:async()=>{}});
  assert.ok(!launched.html.includes('do-not-ship'));
  assert.ok(launched.html.includes('\\u003c/script>'));
  await launched.send({action:'test',draft:{...draft,password:''}});
  await launched.send({action:'test',draft:{...draft,host:'new.example',password:''}});
  assert.deepEqual(passwords,[undefined,'']);
});

test('saving is independent of testing and can explicitly opt into write access or forget a password',async()=>{
  let saved;
  const launched=harness({source:{...draft,id:'saved',port:3306},
    test:async()=>assert.fail('Save must not test the connection'),
    save:async (source,password)=>{saved={source,password};}});
  await launched.send({action:'save',draft:{...draft,password:'',clearPassword:true,readOnly:false}});
  assert.equal(saved.source.id,'saved');
  assert.equal(saved.source.readOnly,false);
  assert.equal(saved.password,'');
  assert.equal(launched.closed,true);
});

test('linking a new connection requires a workspace and the checked option',async()=>{
  for(const [workspaceName,link,expected] of [['Project',true,true],['Project',false,false],[undefined,true,false]]){
    let linked;
    const editor=harness({workspaceName,save:async(source,password,ssh,associate)=>{linked=associate;}});
    await editor.send({action:'save',draft,link});
    assert.equal(linked,expected);
  }
});
