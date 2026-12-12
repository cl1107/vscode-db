import {useEffect,useMemo,useRef,useState,type KeyboardEvent,type MouseEvent as ReactMouseEvent} from 'react';
import {createRoot} from 'react-dom/client';
import {cellEditable,rowEditable,safeKeyType,isFilterOperator,type Coord,type CellChange,type Predicate,type TableData} from '../table-model';
import {computeAggregation,type CopyFormat} from '../grid-copy';
import {CopyMenu} from './CopyMenu';
import {ColumnPicker} from './ColumnPicker';
import {GridActions} from './GridActions';
import './table.css';
declare function acquireVsCodeApi():{postMessage(message:unknown):void};
const vscode=acquireVsCodeApi();
type Snapshot={kind:'page';name:string;data:TableData;writable:boolean;revision:number;limit:number;filters:Predicate[];hasReferences:boolean;sort?:{column:string;descending:boolean}};
type GridSelection={rows:number[];columns:number[];anchor:Coord;focus:Coord};

function range(a:number,b:number):number[] {
  const lo=Math.min(a,b),hi=Math.max(a,b);
  const out:number[]=[];
  for(let i=lo;i<=hi;i++)out.push(i);
  return out;
}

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
  const [selection,setSelection]=useState<GridSelection>();
  const [menu,setMenu]=useState<{x:number;y:number}>();
  const grid=useRef<HTMLElement>(null);
  useEffect(()=>{
    function receive(event:MessageEvent<Snapshot|{kind:'loading'|'error'|'cancelled'|'unchanged'|'copied';message?:string}>){
      const msg=event.data;
      if(msg.kind==='page'){
        setSnapshot(msg);setSelection(undefined);setMenu(undefined);discard();setError('');setBusy(false);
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

  const allColIndices=useMemo(()=>snapshot?snapshot.data.columns.map((_,i)=>i):[],[snapshot]);
  const selectedRowSet=useMemo(()=>new Set(selection?.rows??[]),[selection]);
  const selectedColSet=useMemo(()=>new Set(selection?.columns??[]),[selection]);
  const stats=useMemo(()=>{
    if(!snapshot||!selection||!selection.rows.length||!selection.columns.length)return undefined;
    try{return computeAggregation(snapshot.data,{rows:selection.rows,columns:selection.columns});}
    catch{return undefined;}
  },[snapshot,selection]);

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
  const copySelection=(format:CopyFormat,sel=selection)=>{
    if(!sel||!sel.rows.length||!sel.columns.length)return;
    send('copySelection',{rows:sel.rows,columns:sel.columns,format},false);
  };
  const copyText=(text:string,label:string)=>send('copyText',{text,label},false);

  function select(point:Coord,extend:boolean,focus=false){
    setMenu(undefined);
    setSelection(current=>{
      const anchor=extend&&current?current.anchor:point;
      return {rows:range(anchor.row,point.row),columns:range(anchor.column,point.column),anchor,focus:point};
    });
    if(focus)grid.current?.querySelector<HTMLElement>(`[data-row="${point.row}"][data-column="${point.column}"]`)?.focus();
  }
  function selectRow(r:number,shift:boolean,toggle:boolean){
    setMenu(undefined);
    if(!allColIndices.length)return;
    if(shift&&selection){
      setSelection({rows:range(selection.anchor.row,r),columns:allColIndices,anchor:selection.anchor,focus:{row:r,column:0}});
    }else if(toggle&&selection){
      const next=new Set(selection.rows);
      if(next.has(r)&&next.size>1)next.delete(r);
      else next.add(r);
      setSelection({rows:[...next].sort((a,b)=>a-b),columns:allColIndices,anchor:{row:r,column:0},focus:{row:r,column:0}});
    }else{
      setSelection({rows:[r],columns:allColIndices,anchor:{row:r,column:0},focus:{row:r,column:0}});
    }
  }
  function selectAllRows(){
    if(!data.rows.length||!allColIndices.length)return;
    setMenu(undefined);
    setSelection({rows:range(0,data.rows.length-1),columns:allColIndices,anchor:{row:0,column:0},focus:{row:0,column:0}});
  }
  function onContextMenuCell(e:ReactMouseEvent,r:number,c:number){
    e.preventDefault();
    if(!(selectedRowSet.has(r)&&selectedColSet.has(c)))select({row:r,column:c},false);
    setMenu({x:e.clientX,y:e.clientY});
  }
  function onContextMenuRow(e:ReactMouseEvent,r:number){
    e.preventDefault();
    if(!(selectedRowSet.has(r)&&selection?.columns.length===allColIndices.length))selectRow(r,false,false);
    setMenu({x:e.clientX,y:e.clientY});
  }
  function selectKey(e:KeyboardEvent<HTMLElement>){
    if(e.target instanceof HTMLInputElement||e.target instanceof HTMLButtonElement||busy||!data.rows.length||!data.columns.length)return;
    const current=selection?.focus??{row:0,column:0};
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='c'&&selection){
      e.preventDefault();copySelection(e.shiftKey?'insert':'tsv');return;
    }
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='a'){
      e.preventDefault();selectAllRows();return;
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
    <header><div><h1>{name}</h1><small>{writable?'Editable cells require a primary key':'Read-only table'}</small></div><div className="group">
      <button disabled={busy} onClick={()=>send('ddl',{},false)}>View DDL</button>
      <GridActions label="Export" disabled={blocked} actions={[
        {label:'Current page as CSV',run:()=>send('csv',{},false)},
        {label:'All filtered rows as CSV',run:()=>send('csvAll')},
      ]}/>
    </div></header>
    <form className="group" onSubmit={e=>{e.preventDefault();if(column)send('filter',{filters:[...snapshot.filters,{column,op,text:value,end}]});}}>
      <ColumnPicker columns={data.columns} value={column} disabled={blocked} onChange={setColumn}/>
      <select aria-label="Filter operator" value={op} onChange={e=>{if(isFilterOperator(e.target.value))setOp(e.target.value);}} disabled={blocked}>
        <option value="equals">Equals</option><option value="gte">At least (≥)</option><option value="lte">At most (≤)</option><option value="between">Between</option><option value="contains">Contains literal text</option><option value="prefix">Starts with literal text</option><option value="null">Is NULL</option><option value="notNull">Is not NULL</option>
      </select>
      {op!=='null'&&op!=='notNull'&&<input aria-label={op==='between'?'From':'Filter value'} value={value} onChange={e=>setValue(e.target.value)} disabled={blocked}/>}
      {op==='between'&&<input aria-label="To" value={end} onChange={e=>setEnd(e.target.value)} disabled={blocked}/>}
      <button disabled={blocked||!column||snapshot.filters.length>=12}>{snapshot.filters.length?'Add AND condition':'Apply filter'}</button>
      <button type="button" disabled={blocked||!snapshot.filters.length} onClick={()=>send('filter',{filters:[]})}>Clear filters</button>
    </form>
    {snapshot.filters.length>0&&<div className="group" role="group" aria-label="Applied filters">{snapshot.filters.map((f,i)=>{
      const description=f.op==='null'?`${f.column} is NULL`:f.op==='notNull'?`${f.column} is not NULL`:
        `${f.column} ${{equals:'=',gte:'≥',lte:'≤',between:'between',contains:'contains',prefix:'starts with'}[f.op]} ${JSON.stringify(f.text)}${f.op==='between'?' and '+JSON.stringify(f.end):''}`;
      return <button className="filter-chip" key={i} title={description} aria-label={`Remove filter: ${description}`} disabled={blocked}
        onClick={()=>send('filter',{filters:snapshot.filters.filter((_,j)=>j!==i)})}>{description} ×</button>;
    })}</div>}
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
      {selection&&<><button disabled={busy} onClick={()=>copySelection('tsv')}>Copy TSV</button><button disabled={busy} onClick={()=>copySelection('insert')}>Copy as INSERT</button></>}
      {snapshot.hasReferences&&selection?.rows.length===1&&
        <button disabled={blocked} onClick={()=>send('reference',{row:selection.rows[0]})}>Open referenced rows</button>}
      {busy&&<small role="status">Working…</small>}
    </div>
    {error&&<p className="error" role="alert">{error}</p>}
    {notice&&<small role="status">{notice}</small>}
    <small className="summary">
      {data.rows.length?`Rows ${data.offset+1}–${data.offset+data.rows.length}`:'0 rows'}
      {selection&&` · ${selection.rows.length} selected`}
      {dirty&&` · ${changes.size+deleted.size+inserts.length} pending edits`}
    </small>
    <section ref={grid} className="table-scroll" aria-label="Table data" aria-busy={busy} tabIndex={-1} onKeyDown={selectKey}>
      <table><thead><tr><th scope="col" className="row-hdr" title="Select all rows on page" onClick={selectAllRows}>#</th>{data.columns.map((c,i)=><th scope="col" key={i}
        aria-sort={sort?.column===c.name?(sort.descending?'descending':'ascending'):undefined}><button disabled={blocked} onClick={()=>send('sort',{column:c.name})}>{c.name}{sort?.column===c.name?(sort.descending?' ↓':' ↑'):''}</button><small>{c.typeName}{c.primaryKey?' · PK':''}</small></th>)}</tr></thead>
      <tbody>{data.rows.map((row,r)=>{
        const rowFullSelected=selectedRowSet.has(r)&&selection?.columns.length===allColIndices.length;
        return <tr key={r} className={deleted.has(r)?'deleted':undefined} data-row-selected={rowFullSelected||undefined}>
          <th scope="row" className="row-hdr" data-selected={selectedRowSet.has(r)||undefined}
            onClick={e=>{
              if(e.target instanceof HTMLButtonElement)return;
              grid.current?.focus({preventScroll:true});
              selectRow(r,e.shiftKey,e.metaKey||e.ctrlKey);
            }}
            onContextMenu={e=>onContextMenuRow(e,r)}>{data.offset+r+1}
          {writable&&rowEditable(data,row)&&<button disabled={busy} aria-label={`Toggle deletion for row ${data.offset+r+1}`} onClick={()=>setDeleted(prev=>{const next=new Set(prev);if(next.has(r))next.delete(r);else next.add(r);return next;})}>{deleted.has(r)?'Undo':'Delete'}</button>}
          {row.some((_,c)=>changes.has(`${r}:${c}`))&&<button disabled={busy} onClick={()=>undoRow(r)}>Undo row</button>}</th>
          {row.map((original,c)=>{
            const change=changes.get(`${r}:${c}`);
            const cell=change?change.value:original;
            const label=`Row ${data.offset+r+1}, ${data.columns[c].name}`;
            const inRange=selectedRowSet.has(r)&&selectedColSet.has(c);
            const active=(selection?.focus.row??0)===r&&(selection?.focus.column??0)===c;
            return <td key={c} data-row={r} data-column={c} data-selected={inRange} tabIndex={active?0:-1}
              aria-label={inRange?label+', selected':label}
              onClick={e=>{if(!(e.target instanceof HTMLInputElement)&&!(e.target instanceof HTMLButtonElement))select({row:r,column:c},e.shiftKey,true);}}
              onContextMenu={e=>onContextMenuCell(e,r,c)}
              onFocus={e=>{if(e.target===e.currentTarget&&!selection)select({row:r,column:c},false);}}
              className={change?'changed':undefined}>{writable&&cellEditable(data,row,c)?
              <div className="edit-cell">
                <input aria-label={label} type="text" value={cell??''} placeholder={cell===null?'NULL':''} disabled={busy||deleted.has(r)} onChange={e=>edit(r,c,e.target.value)}/>
                {change&&<button aria-label={`Undo ${label}`} disabled={busy} onClick={()=>edit(r,c,original)}>Undo</button>}
                <button aria-label={`Set ${label} to NULL`} disabled={busy||deleted.has(r)||cell===null} onClick={()=>edit(r,c,null)}>NULL</button>
              </div>:cell===null?<i>NULL</i>:cell}
            </td>;
          })}
        </tr>;
      })}{inserts.map((entry,index)=><tr key={`new-${index}`} className="changed"><th scope="row">New <button disabled={busy} onClick={()=>setInserts(rows=>rows.filter((_,i)=>i!==index))}>Remove</button></th>{data.columns.map((c,i)=><td key={i}>
        {safeKeyType(c.typeName)?<div className="edit-cell"><input aria-label={`New row ${index+1}, ${c.name}`} placeholder="Default" value={entry[i]??''} disabled={busy} onChange={e=>{const value=e.target.value;setInserts(rows=>rows.map((row,r)=>r===index?{...row,[i]:value}:row));}}/>
        {Object.hasOwn(entry,i)&&<button aria-label={`Reset ${c.name} to default`} disabled={busy} onClick={()=>setInserts(rows=>rows.map((row,r)=>{if(r!==index)return row;const next={...row};delete next[i];return next;}))}>Default</button>}</div>:<i>Default</i>}
      </td>)}</tr>)}</tbody></table>
      {!data.rows.length&&<p>No matching rows.</p>}
    </section>
    {menu&&selection&&<CopyMenu
      x={menu.x}
      y={menu.y}
      rowCount={selection.rows.length}
      cellCount={selection.rows.length*selection.columns.length}
      stats={stats}
      onCopy={fmt=>copySelection(fmt)}
      onCopyText={copyText}
      onClose={()=>{setMenu(undefined);grid.current?.focus({preventScroll:true});}}
    />}
  </main>;
}
const root=document.getElementById('root');if(root)createRoot(root).render(<App/>);
