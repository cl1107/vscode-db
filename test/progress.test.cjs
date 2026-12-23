const assert=require('node:assert/strict');
const {test}=require('node:test');
const {buildSync}=require('esbuild');
const {resolve}=require('node:path');

function loadProgress(fakeVscode){
  const code=buildSync({
    entryPoints:[resolve(__dirname,'../src/progress.ts')],
    bundle:true,platform:'node',format:'cjs',external:['vscode'],write:false
  }).outputFiles[0].text;
  const mod={exports:{}};
  new Function('module','exports','require',code)(mod,mod.exports,name=>name==='vscode'?fakeVscode:require(name));
  return mod.exports;
}

function makeFakeVscode(){
  const shown=[];
  let activeCancel;
  let dismissed=0;
  class CancellationTokenSource{
    #listeners=[];
    #cancelled=false;
    token={
      get isCancellationRequested(){return this.#cancelled;},
      onCancellationRequested:(fn)=>{this.#listeners.push(fn);return {dispose(){}};},
      _owner:this
    };
    constructor(){
      const self=this;
      this.token={
        get isCancellationRequested(){return self.#cancelled;},
        onCancellationRequested(fn){self.#listeners.push(fn);return {dispose(){}};}
      };
    }
    cancel(){
      if(this.#cancelled)return;
      this.#cancelled=true;
      for(const fn of this.#listeners)fn();
    }
    dispose(){}
  }
  const fake={
    ProgressLocation:{Notification:15},
    CancellationTokenSource,
    window:{
      async withProgress(opts,fn){
        const reports=[];
        const cancelListeners=[];
        let cancelled=false;
        const token={
          get isCancellationRequested(){return cancelled;},
          onCancellationRequested(cb){cancelListeners.push(cb);return {dispose(){}};}
        };
        activeCancel=()=>{cancelled=true;for(const cb of cancelListeners)cb();};
        shown.push({opts,reports});
        try{
          return await fn({report:v=>reports.push(v)},token);
        }finally{
          dismissed++;
        }
      }
    }
  };
  return {fake,shown,triggerCancel:()=>activeCancel?.(),get dismissed(){return dismissed;}};
}

test('withDelayedProgress suppresses notification when task finishes before threshold',async()=>{
  const env=makeFakeVscode();
  const {withDelayedProgress}=loadProgress(env.fake);
  const value=await withDelayedProgress({title:'Querying db',delayMs:80,cancellable:true},async()=>{
    await new Promise(r=>setTimeout(r,10));
    return 42;
  });
  assert.equal(value,42);
  await new Promise(r=>setTimeout(r,100));
  assert.equal(env.shown.length,0);
});

test('withDelayedProgress shows and dismisses notification for slow tasks and propagates cancellation',async()=>{
  const env=makeFakeVscode();
  const {withDelayedProgress}=loadProgress(env.fake);
  let aborted=false;
  const result=await withDelayedProgress({
    title:'Querying slow db',delayMs:25,cancellable:true,onCancel:()=>{aborted=true;}
  },async(progress,token)=>{
    progress.report({message:'Starting'});
    await new Promise(r=>setTimeout(r,55));
    assert.equal(env.shown.length,1);
    assert.equal(env.shown[0].opts.title,'Querying slow db');
    assert.deepEqual(env.shown[0].reports,[{message:'Starting',increment:undefined}]);
    env.triggerCancel();
    assert.equal(token.isCancellationRequested,true);
    assert.equal(aborted,true);
    return 'cancelled-ok';
  });
  assert.equal(result,'cancelled-ok');
  await new Promise(r=>setTimeout(r,10));
  assert.equal(env.dismissed,1);
});

test('withDelayedProgress clears timer and propagates errors cleanly',async()=>{
  const env=makeFakeVscode();
  const {withDelayedProgress}=loadProgress(env.fake);
  await assert.rejects(
    withDelayedProgress({title:'Failing',delayMs:60},async()=>{throw new Error('boom');}),
    /boom/
  );
  await new Promise(r=>setTimeout(r,80));
  assert.equal(env.shown.length,0);
});
