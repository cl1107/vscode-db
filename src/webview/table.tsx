import {useEffect,useRef,useState,type KeyboardEvent} from 'react';
import {createRoot} from 'react-dom/client';
import {bounds,cellEditable,rowEditable,safeKeyType,isFilterOperator,type Coord,type Selection,type CellChange,type Predicate,type TableData} from '../table-model';
import './table.css';
declare function acquireVsCodeApi():{postMessage(message:unknown):void};
const vscode=acquireVsCodeApi();
type Snapshot={kind:'page';name:string;data:TableData;writable:boolean;revision:number;limit:number;filters:Predicate[];sort?:{column:string;descending:boolean}};
function App(){
  const [snapshot,setSnapshot]=useState<Snapshot>();
  const [busy,setBusy]=useState(true);
  const [error,setError]=useState('');
  const [changes,setChanges]=useState(new Map<string,CellChange>());
  const [deleted,setDeleted]=useState(new Set<number>());
  const [inserts,setInserts]=useState<Record<number,string>[]>([]);
  const discard=()=>{setChanges(new Map());setDeleted(new Set());setInserts([]);};
  const [column,setColumn]=useState('');
  const [op,setOp]=useState<Predicate['op']>('equals');
  const [value,setValue]=useState('');
  const [end,setEnd]=useState('');
  const [notice,setNotice]=useState('');
  const [selection,setSelection]=useState<Selection>();
  const grid=useRef<HTMLElement>(null);
  useEffect(()=>{
    function receive(event:MessageEvent<Snapshot|{kind:'loading'|'error'|'cancelled'|'unchanged'|'copied';message?:string}>){
      const msg=event.data;
      if(msg.kind==='page'){
        setSnapshot(msg);setSelection(undefined);discard();setError('');setBusy(false);
      } else if(msg.kind==='loading'){setBusy(true);setError('');}
      else if(msg.kind==='error'){setBusy(false);setError(msg.message??'Operation failed.');}
      else if(msg.kind==='copied'){setNotice(msg.message??'Copied.');}
      else if(msg.kind==='cancelled'){setBusy(false);}
      else if(msg.kind==='unchanged'){setBusy(false);discard();}
    }
    window.addEventListener('message',receive);
    vscode.postMessage({kind:'ready'});
    return ()=>window.removeEventListener('message',receive);
  },[]);
  if(!snapshot)return <main>{error?<><p role="alert">{error}</p><button onClick={()=>vscode.postMessage({kind:'ready'})}>Retry</button></>:<p role="status">Loading table…</p>}</main>;
  const {data,writable,limit,name,revision,sort}=snapshot;
  const dirty=changes.size>0||deleted.size>0||inserts.length>0;
  const edit=(row:number,pos:number,value:string|null)=>{
    setChanges(prev=>{
      const next=new Map(prev),key=`${row}:${pos}`;
      if(value===data.rows[row][pos])next.delete(key);
      else next.set(key,{row,column:pos,value});
      return next;
    });
  };
  const send=(kind:string,extra:Record<string,unknown>={},awaitResponse=true)=>{
    if(awaitResponse)setBusy(true);
    setError('');setNotice('');
    vscode.postMessage({kind,revision,...extra});
  };
  function select(point:Coord,extend:boolean,focus=false){
    setSelection(current=>({anchor:extend&&current?current.anchor:point,focus:point}));
    if(focus)grid.current?.querySelector<HTMLElement>(`[data-row="${point.row}"][data-column="${point.column}"]`)?.focus();
  }
  const box=selection&&bounds(selection);
  function selectKey(e:KeyboardEvent<HTMLElement>){
    if(e.target instanceof HTMLInputElement||e.target instanceof HTMLButtonElement||busy||!data.rows.length||!data.columns.length)return;
    const current=selection?.focus??{row:0,column:0};
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='c'&&selection){
      e.preventDefault();send('copy',{...selection,format:e.shiftKey?'insert':'tsv'},false);return;
    }
    const offset=e.key==='ArrowUp'?[-1,0]:e.key==='ArrowDown'?[1,0]:e.key==='ArrowLeft'?[0,-1]:e.key==='ArrowRight'?[0,1]:undefined;
    if(!offset)return;
    e.preventDefault();
    const point=selection?{row:Math.max(0,Math.min(data.rows.length-1,current.row+offset[0])),column:Math.max(0,Math.min(data.columns.length-1,current.column+offset[1]))}:current;
    select(point,e.shiftKey,true);
  }
  const undoRow=(row:number)=>setChanges(prev=>new Map([...prev].filter(([,change])=>change.row!==row)));
  const blocked=busy||dirty;
  return <main>
    <header><div><h1>{name}</h1><small>{writable?'Editable cells require a primary key':'Read-only table'} · {data.rows.length?data.offset+1:0}–{data.offset+data.rows.length}</small></div><div className="group">
      <button disabled={busy} onClick={()=>send('ddl',{},false)}>View DDL</button>
      <button disabled={blocked} onClick={()=>send('csv',{},false)}>Export current page</button>
      <button disabled={blocked} onClick={()=>send('csvAll')}>Export all filtered rows</button>
    </div></header>
    <form className="group" onSubmit={e=>{e.preventDefault();if(column)send('filter',{filters:[...snapshot.filters,{column,op,text:value,end}]});}}>
      <select aria-label="Filter column" value={column} onChange={e=>setColumn(e.target.value)} disabled={blocked}>
        <option value="">Filter column…</option>{data.columns.map((c,i)=><option key={i}>{c.name}</option>)}
      </select>
      <select aria-label="Filter operator" value={op} onChange={e=>{if(isFilterOperator(e.target.value))setOp(e.target.value);}} disabled={blocked}>
        <option value="equals">Equals</option><option value="gte">At least (≥)</option><option value="lte">At most (≤)</option><option value="between">Between</option><option value="contains">Contains literal text</option><option value="prefix">Starts with literal text</option><option value="null">Is NULL</option><option value="notNull">Is not NULL</option>
      </select>
      <input aria-label={op==='between'?'From':'Filter value'} value={value} onChange={e=>setValue(e.target.value)} disabled={blocked||op==='null'||op==='notNull'}/>
      {op==='between'&&<input aria-label="To" value={end} onChange={e=>setEnd(e.target.value)} disabled={blocked}/>}
      <button disabled={blocked||!column||snapshot.filters.length>=12}>{snapshot.filters.length?'Add AND condition':'Apply filter'}</button>
      <button type="button" disabled={blocked||!snapshot.filters.length} onClick={()=>send('filter',{filters:[]})}>Clear filters</button>
    </form>
    {snapshot.filters.length>0&&<div className="group" aria-label="Applied filters">{snapshot.filters.map((f,i)=><button key={i} title="Remove condition" disabled={blocked} onClick={()=>send('filter',{filters:snapshot.filters.filter((_,j)=>j!==i)})}>{i?'AND ':''}{f.column} {f.op} {f.op==='null'||f.op==='notNull'?'':f.text}{f.op==='between'?' … '+f.end:''} ×</button>)}</div>}
    <div className="group">
      <button disabled={blocked||data.offset===0} onClick={()=>send('page',{direction:'previous'})}>Previous</button>
      <button disabled={blocked||!data.hasMore} onClick={()=>send('page',{direction:'next'})}>Next</button>
      <select aria-label="Rows per page" disabled={blocked} value={limit} onChange={e=>send('limit',{value:Number(e.target.value)})}>
        {[25,50,100].map(n=><option key={n} value={n}>{n} rows / page</option>)}
      </select>
      <button disabled={blocked} onClick={()=>send('page',{direction:'refresh'})}>Refresh</button>
      {writable&&<button disabled={busy||inserts.length>=10} onClick={()=>setInserts(prev=>[...prev,{}])}>Stage new row</button>}
      {dirty&&<><button disabled={busy} className="primary" onClick={()=>send('save',{changes:[...changes.values()],deleted:[...deleted],inserts:inserts.map(row=>Object.entries(row).map(([column,value])=>({column:Number(column),value})))})}>Save changes</button>
      <button disabled={busy} onClick={discard}>Discard changes</button></>}
      {selection&&<><button disabled={busy} onClick={()=>send('copy',{...selection,format:'tsv'},false)}>Copy TSV</button><button disabled={busy} onClick={()=>send('copy',{...selection,format:'insert'},false)}>Copy as INSERT</button></>}
      {busy&&<small role="status">Working…</small>}
    </div>
    {error&&<p className="error" role="alert">{error}</p>}
    {notice&&<small role="status">{notice}</small>}
    <small id="selection-help">Click or use arrow keys to select. Shift extends the range. Copy uses saved values from this page, not unsaved edits.</small>
    <section ref={grid} className="table-scroll" aria-label="Table data" aria-describedby="selection-help" onKeyDown={selectKey}>
      <table><thead><tr><th scope="col">#</th>{data.columns.map((c,i)=><th scope="col" key={i}><button disabled={blocked} onClick={()=>send('sort',{column:c.name})}>{c.name}{sort?.column===c.name?(sort.descending?' ↓':' ↑'):''}</button><small>{c.typeName}{c.primaryKey?' · PK':''}</small></th>)}</tr></thead>
      <tbody>{data.rows.map((row,r)=><tr key={r} className={deleted.has(r)?'deleted':undefined}><th scope="row">{data.offset+r+1}
      {writable&&rowEditable(data,row)&&<button disabled={busy} aria-label={`Toggle deletion for row ${data.offset+r+1}`} onClick={()=>setDeleted(prev=>{const next=new Set(prev);if(next.has(r))next.delete(r);else next.add(r);return next;})}>{deleted.has(r)?'Undo':'Delete'}</button>}
      {row.some((_,c)=>changes.has(`${r}:${c}`))&&<button disabled={busy} onClick={()=>undoRow(r)}>Undo row</button>}</th>{row.map((original,c)=>{
        const change=changes.get(`${r}:${c}`);
        const cell=change?change.value:original;
        const label=`Row ${data.offset+r+1}, ${data.columns[c].name}`;
        const inRange=Boolean(box&&r>=box.top&&r<=box.bottom&&c>=box.left&&c<=box.right);
        const active=(selection?.focus.row??0)===r&&(selection?.focus.column??0)===c;
        return <td key={c} data-row={r} data-column={c} data-selected={inRange} tabIndex={active?0:-1}
          aria-label={inRange?label+', selected':label}
          onClick={e=>{if(!(e.target instanceof HTMLInputElement)&&!(e.target instanceof HTMLButtonElement))select({row:r,column:c},e.shiftKey,true);}}
          onFocus={e=>{if(e.target===e.currentTarget&&!selection)select({row:r,column:c},false);}}
          className={change?'changed':undefined}>{writable&&cellEditable(data,row,c)?
          <div className="edit-cell">
            <input aria-label={label} type="text" value={cell??''} placeholder={cell===null?'NULL':''} disabled={busy||deleted.has(r)} onChange={e=>edit(r,c,e.target.value)}/>
            {change&&<button aria-label={`Undo ${label}`} disabled={busy} onClick={()=>edit(r,c,original)}>Undo</button>}
            <button aria-label={`Set ${label} to NULL`} disabled={busy||deleted.has(r)||cell===null} onClick={()=>edit(r,c,null)}>NULL</button>
          </div>:cell===null?<i>NULL</i>:cell}
        </td>;
      })}</tr>)}{inserts.map((entry,index)=><tr key={`new-${index}`} className="changed"><th scope="row">New <button disabled={busy} onClick={()=>setInserts(rows=>rows.filter((_,i)=>i!==index))}>Remove</button></th>{data.columns.map((c,i)=><td key={i}>
        {safeKeyType(c.typeName)?<div className="edit-cell"><input aria-label={`New row ${index+1}, ${c.name}`} placeholder="Default" value={entry[i]??''} disabled={busy} onChange={e=>{const value=e.target.value;setInserts(rows=>rows.map((row,r)=>r===index?{...row,[i]:value}:row));}}/>
        {Object.hasOwn(entry,i)&&<button disabled={busy} onClick={()=>setInserts(rows=>rows.map((row,r)=>{if(r!==index)return row;const next={...row};delete next[i];return next;}))}>Default</button>}</div>:<i>Default</i>}
      </td>)}</tr>)}</tbody></table>
      {!data.rows.length&&<p>No matching rows.</p>}
    </section>
  </main>;
}
const root=document.getElementById('root');if(root)createRoot(root).render(<App/>);
