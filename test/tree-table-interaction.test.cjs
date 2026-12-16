const assert=require('node:assert/strict');
const {test}=require('node:test');
const {buildSync}=require('esbuild');
const {text}=buildSync({entryPoints:['src/tree-table-interaction.ts'],platform:'node',bundle:true,write:false}).outputFiles[0];
const mod={exports:{}};
new Function('module','exports',text)(mod,mod.exports);
const {TableActivation,tableKey,tableSelection}=mod.exports;
const row=(table,id='dev',schema='main')=>({kind:'table',source:{id},schema,table});

test('first click selects; a second activation within the window opens exactly once',()=>{
  let time=0;
  const activation=new TableActivation(()=>time);
  assert.equal(activation.accept('a','singleClick'),false);
  time=140;
  activation.selectionChanged('a');
  assert.equal(activation.accept('a','singleClick'),true);
  time=155;
  assert.equal(activation.accept('a','singleClick'),false);
  time=800;
  assert.equal(activation.accept('a','singleClick'),false);
});
test('changing selected item or leaving the view resets the double-click arm',()=>{
  const activation=new TableActivation(()=>0);
  assert.equal(activation.accept('a','singleClick'),false);
  activation.selectionChanged('b');
  assert.equal(activation.accept('a','singleClick'),false);
  activation.reset();
  assert.equal(activation.accept('a','singleClick'),false);
  activation.selectionChanged(undefined);
  assert.equal(activation.accept('a','singleClick'),false);
});
test('delegate directly when VS Code already enforces double-click',()=>{
  const activation=new TableActivation(()=>0);
  assert.equal(activation.accept('a','singleClick'),false);
  assert.equal(activation.accept('a','doubleClick'),true);
  assert.equal(activation.accept('a','singleClick'),false);
});
test('right-click keeps the anchored multi-selection, deduplicates, and ignores unrelated selections',()=>{
  const a=row('a'),b=row('b'),other=row('a','prod');
  assert.deepEqual(tableSelection({...a},[b,a,{...a},other]),[b,a,other]);
  assert.deepEqual(tableSelection(b,[a,other]),[b]);
  assert.deepEqual(tableSelection(a,[a,{kind:'schema'}]),[]);
  assert.deepEqual(tableSelection(undefined,[a,b]),[a,b]);
  assert.notEqual(tableKey(a),tableKey(other));
  assert.notEqual(tableKey(a),tableKey(row('a','dev','other')));
});
test('native multi-select context keeps safe batch operations and hides destructive table actions',()=>{
  const menus=require('../package.json').contributes.menus['view/item/context'];
  for(const command of ['renameTable','truncateTable','dropTable'])
    assert.match(menus.find(m=>m.command==='vscode-db.'+command).when,/!listMultiSelection/);
  assert.match(menus.find(m=>m.command==='vscode-db.copySelectedTableSelects').when,/&& listMultiSelection/);
  for(const command of ['openTable','copyName','copyReference']) assert.ok(menus.some(m=>m.command==='vscode-db.'+command));
});
