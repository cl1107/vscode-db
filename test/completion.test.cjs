const assert=require('node:assert/strict');
const {test}=require('node:test');
const {buildSync}=require('esbuild');
const {createRequire}=require('node:module');
const bundle=buildSync({entryPoints:['src/completion.ts'],bundle:true,external:['vscode'],write:false,platform:'node'}).outputFiles[0].text;
const compiled={exports:{}};
const local=createRequire(__filename);
let provider;
class Range {constructor(start,end){this.start=start;this.end=end;}}
class CompletionItem {constructor(label,kind){this.label=label;this.kind=kind;}}
class CompletionList {constructor(items,isIncomplete){this.items=items;this.isIncomplete=isIncomplete;}}
const statusMessages=[];
const vscode={Range,CompletionItem,CompletionList,workspace:{isTrusted:true},window:{
 setStatusBarMessage(text,ms){statusMessages.push({text,ms});return {dispose(){}};}
},languages:{
 registerCompletionItemProvider(_selector,registered){provider=registered;return {dispose(){provider=undefined;}};}
}};
new Function('module','exports','require',bundle)(compiled,compiled.exports,id=>id==='vscode'?vscode:local(id));
const {sqlCandidates}=compiled.exports;
const model={defaultSchema:'main',tables:[
 {schema:'main',name:'orders',columns:[{name:'order_id',dataType:'integer'},{name:'total',dataType:'decimal'}]},
 {schema:'audit',name:'events',columns:[{name:'event_id',dataType:'integer'}]},
]};
function complete(input,data=model){
 const offset=input.indexOf('|');
 return sqlCandidates(input.replace('|',''),offset,data);
}
test('autocomplete resolves aliases before FROM and qualified metadata after FROM',()=>{
 assert.ok(complete('SELECT o.| FROM orders AS o').some(x=>x.kind==='column'&&x.label==='order_id'));
 assert.deepEqual(complete('SELECT * FROM audit.|').map(x=>x.label),['events']);
 assert.ok(complete('SELECT * FROM |').some(x=>x.kind==='table'&&x.label==='orders'));
 assert.ok(complete('SELECT * FROM orders WHERE |').some(x=>x.kind==='column'&&x.label==='total'));
});
test('autocomplete remains local without a database and ignores comments, values and prior statements',()=>{
 assert.ok(sqlCandidates('SEL',3).some(x=>x.kind==='keyword'&&x.label==='SELECT'));
 assert.deepEqual(complete("SELECT 'a|b' FROM orders"),[]);
 assert.deepEqual(complete('SELECT /* in | comment */ * FROM orders'),[]);
 assert.deepEqual(complete('SELECT * FROM orders o; SELECT o.|'),[]);
});

test('provider uses only bound datasource and reuses its cached model',async()=>{
 const {registerSqlCompletion}=compiled.exports;
 const context={subscriptions:[]};
 const engine={calls:[],async completionData(args){this.calls.push(args);return model;}};
 const source={id:'fixture',name:'Fixture',driver:'sqlite',file:'/tmp/example.sqlite',readOnly:true};
 const disposable=registerSqlCompletion(context,document=>document.bound?{engine,source}:undefined);
 const input='SELECT o. FROM orders AS o';
 const document={bound:false,getText:r=>r?input.slice(r.start,r.end):input,offsetAt:x=>x,positionAt:x=>Math.min(input.length,x),getWordRangeAtPosition:()=>undefined};
 assert.deepEqual((await provider.provideCompletionItems(document,9,{isCancellationRequested:false})).items,[]);
 assert.deepEqual(engine.calls,[]);
 document.bound=true;
 const labels=async()=>(await provider.provideCompletionItems(document,9,{isCancellationRequested:false})).items.map(x=>x.label);
 assert.deepEqual(await labels(),['order_id','total']);
 assert.deepEqual(await labels(),['order_id','total']);
 assert.deepEqual(engine.calls,[{id:'fixture'}]);
 engine.catalogRevision=1;
 engine.completionData=async()=>null;
 assert.deepEqual(await labels(),[]);
 assert.equal(statusMessages.length,0);
 disposable.dispose();
});

test('provider surfaces a single restrained notice when completion metadata is truncated',async()=>{
 const {registerSqlCompletion}=compiled.exports;
 statusMessages.length=0;
 const notices=[];
 const context={subscriptions:[]};
 const engine={calls:[],async completionData(args){this.calls.push(args);return {...model,truncated:true};}};
 const source={id:'big-db',name:'Large DB',driver:'oracle',host:'db',port:1521,database:'sid:ORCL',user:'u',ssl:'prefer',readOnly:true};
 const disposable=registerSqlCompletion(context,()=>({engine,source}),(s,count)=>notices.push({id:s.id,count}));
 const input='SELECT o. FROM orders AS o';
 const document={getText:r=>r?input.slice(r.start,r.end):input,offsetAt:x=>x,positionAt:x=>Math.min(input.length,x),getWordRangeAtPosition:()=>undefined};
 await provider.provideCompletionItems(document,9,{isCancellationRequested:false});
 await provider.provideCompletionItems(document,9,{isCancellationRequested:false});
 assert.deepEqual(notices,[{id:'big-db',count:2}]);
 assert.equal(statusMessages.length,1);
 assert.match(statusMessages[0].text,/Large DB.*truncated.*2 tables/i);
 disposable.dispose();
});
