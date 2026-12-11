import {useCallback,useEffect,useMemo,useState,type KeyboardEvent,type MouseEvent as ReactMouseEvent} from 'react';
import {createRoot} from 'react-dom/client';
import {computeAggregation,type CopyFormat} from '../grid-copy';
import {CopyMenu} from './CopyMenu';
import {ResultValue} from './ResultValue';
import {looksLikeJson} from './json-preview';
import './results.css';

declare function acquireVsCodeApi():{postMessage(message:unknown):void};
const vscode=acquireVsCodeApi();
type Run={id:string;when:number;source:string;pinned:boolean};
type Detail={kind:'error';message:string}|{kind:'affected';count:number;elapsedMs:number}|{
  kind:'rows';columns:{name:string;typeName:string}[];rows:{value:string|null;expand:boolean}[][];
  hasMore:boolean;offset:number;index:number;pages:number;total:number;cutCount:number;elapsedMs:number;
  editable?:boolean;edit?:EditSession
};
type BatchSummary={total:number;succeeded:number;failed:number;totalAffected:number};
type State={kind:'state';runs:Run[];busy:boolean;runId?:string;count?:number;statuses?:('rows'|'affected'|'error')[];batchSummary?:BatchSummary;statement?:number;sql?:string;detail?:Detail};
type Cell={kind:'cell';label:string;value:string|null;cut?:number;runId:string;statement:number};
type GridSelection={rows:number[];columns:number[];anchor:{row:number;column:number};focus:{row:number;column:number}};
type MenuState={x:number;y:number};
type EditSession={id:string;cells:(string|null|false)[][]};
type DraftChange={row:number;column:number;value:string|null};
type DraftEdit={id:string;changes:DraftChange[]};

function range(a:number,b:number):number[] {
  const lo=Math.min(a,b),hi=Math.max(a,b);
  const out:number[]=[];
  for(let i=lo;i<=hi;i++)out.push(i);
  return out;
}

function Results(){
  const [state,setState]=useState<State>({kind:'state',runs:[],busy:false});
  const [cell,setCell]=useState<Cell>();
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [selection,setSelection]=useState<GridSelection>();
  const [menu,setMenu]=useState<MenuState>();
  const [draftEdit,setDraftEdit]=useState<DraftEdit>();

  useEffect(()=>{
    const receive=(event:MessageEvent<State|Cell|{kind:'error'|'copied';message:string}>)=>{
      const data=event.data;
      if(!data||typeof data!=='object')return;
      if(data.kind==='state'){
        const editId=data.detail?.kind==='rows'?data.detail.edit?.id:undefined;
        setDraftEdit(previous=>{
          if(editId&&previous?.id===editId)return previous;
          return editId?{id:editId,changes:[]}:undefined;
        });
        setState(data);setCell(undefined);setError('');setSelection(undefined);setMenu(undefined);
      }
      if(data.kind==='cell')setCell(data);
      if(data.kind==='error')setError(data.message);
      if(data.kind==='copied')setNotice(data.message);
    };
    window.addEventListener('message',receive);
    vscode.postMessage({kind:'ready'});
    return ()=>window.removeEventListener('message',receive);
  },[]);

  const {runs,runId,statement,detail,busy}=state;
  const selected=runs.find(x=>x.id===runId);
  const send=useCallback((kind:string,payload:Record<string,unknown>={})=>{
    setError('');setNotice('');setCell(undefined);
    vscode.postMessage({kind,runId,statement,...payload});
  },[runId,statement]);

  const rowsDetail=detail?.kind==='rows'?detail:undefined;
  const edit=rowsDetail?.edit;
  const editing=edit!==undefined;
  const currentDraft=draftEdit?.id===edit?.id?draftEdit:undefined;
  const draftChanges=currentDraft?.changes??[];
  const stagedByCell=useMemo(()=>new Map(draftChanges.map(change=>[
    `${change.row}:${change.column}`,change.value
  ])),[draftChanges]);
  const allColIndices=useMemo(()=>rowsDetail?rowsDetail.columns.map((_,i)=>i):[],[rowsDetail]);
  const selectedRowSet=useMemo(()=>new Set(selection?.rows??[]),[selection]);
  const selectedColSet=useMemo(()=>new Set(selection?.columns??[]),[selection]);

  const copySelection=useCallback((format:CopyFormat,sel=selection)=>{
    if(editing||!rowsDetail||!sel||!sel.rows.length||!sel.columns.length)return;
    const absRows=sel.rows.map(r=>rowsDetail.offset+r);
    setError('');
    vscode.postMessage({kind:'copySelection',runId,statement,rows:absRows,columns:sel.columns,format});
  },[editing,rowsDetail,runId,selection,statement]);

  const copyText=useCallback((text:string,label:string)=>{
    if(editing)return;
    setError('');
    vscode.postMessage({kind:'copyText',runId,statement,text,label});
  },[editing,runId,statement]);

  const stageEdit=useCallback((row:number,column:number,value:string|null)=>{
    if(!edit)return;
    const original=edit.cells[row]?.[column];
    if(original===undefined||original===false)return;
    setDraftEdit(previous=>{
      if(previous?.id!==edit.id)return previous;
      const changes=previous.changes.filter(change=>change.row!==row||change.column!==column);
      if(original!==value)changes.push({row,column,value});
      return {id:previous.id,changes};
    });
  },[edit]);

  const saveEdits=useCallback(()=>{
    if(!edit||!currentDraft||!currentDraft.changes.length)return;
    send('saveEdits',{editId:edit.id,changes:currentDraft.changes});
  },[currentDraft,edit,send]);

  const discardEdits=useCallback(()=>{
    if(!edit)return;
    send('discardEdits',{editId:edit.id});
  },[edit,send]);

  const stats=useMemo(()=>{
    if(!rowsDetail||!selection||!selection.rows.length||!selection.columns.length)return undefined;
    const pageGrid={
      columns:rowsDetail.columns,
      rows:rowsDetail.rows.map(row=>row.map(c=>c.value))
    };
    try{return computeAggregation(pageGrid,{rows:selection.rows,columns:selection.columns});}
    catch{return undefined;}
  },[rowsDetail,selection]);

  function selectCell(r:number,c:number,shift:boolean) {
    setMenu(undefined);
    if(shift&&selection){
      setSelection({
        rows:range(selection.anchor.row,r),
        columns:range(selection.anchor.column,c),
        anchor:selection.anchor,
        focus:{row:r,column:c}
      });
    }else{
      setSelection({rows:[r],columns:[c],anchor:{row:r,column:c},focus:{row:r,column:c}});
    }
  }

  function selectRow(r:number,shift:boolean,toggle:boolean) {
    setMenu(undefined);
    if(!allColIndices.length)return;
    if(shift&&selection){
      setSelection({
        rows:range(selection.anchor.row,r),
        columns:allColIndices,
        anchor:selection.anchor,
        focus:{row:r,column:0}
      });
    }else if(toggle&&selection){
      const next=new Set(selection.rows);
      if(next.has(r)&&next.size>1)next.delete(r);
      else next.add(r);
      setSelection({
        rows:[...next].sort((a,b)=>a-b),
        columns:allColIndices,
        anchor:{row:r,column:0},
        focus:{row:r,column:0}
      });
    }else{
      setSelection({rows:[r],columns:allColIndices,anchor:{row:r,column:0},focus:{row:r,column:0}});
    }
  }

  function selectAllRows() {
    if(!rowsDetail||!rowsDetail.rows.length||!allColIndices.length)return;
    setMenu(undefined);
    setSelection({
      rows:range(0,rowsDetail.rows.length-1),
      columns:allColIndices,
      anchor:{row:0,column:0},
      focus:{row:0,column:0}
    });
  }

  function onContextMenuCell(e:ReactMouseEvent,r:number,c:number) {
    if(editing)return;
    e.preventDefault();
    const alreadyIn=selectedRowSet.has(r)&&selectedColSet.has(c);
    if(!alreadyIn)selectCell(r,c,false);
    setMenu({x:e.clientX,y:e.clientY});
  }

  function onContextMenuRow(e:ReactMouseEvent,r:number) {
    if(editing)return;
    e.preventDefault();
    const alreadyIn=selectedRowSet.has(r)&&selection?.columns.length===allColIndices.length;
    if(!alreadyIn)selectRow(r,false,false);
    setMenu({x:e.clientX,y:e.clientY});
  }

  function onGridKeyDown(e:KeyboardEvent<HTMLElement>) {
    if(editing||!rowsDetail||!rowsDetail.rows.length||!rowsDetail.columns.length)return;
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='c'&&selection){
      e.preventDefault();
      copySelection(e.shiftKey?'insert':'tsv');
      return;
    }
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='a'){
      e.preventDefault();
      selectAllRows();
      return;
    }
    const delta=e.key==='ArrowUp'?[-1,0]:e.key==='ArrowDown'?[1,0]:e.key==='ArrowLeft'?[0,-1]:e.key==='ArrowRight'?[0,1]:undefined;
    if(!delta)return;
    e.preventDefault();
    const cur=selection?.focus??{row:0,column:0};
    const nr=Math.max(0,Math.min(rowsDetail.rows.length-1,cur.row+delta[0]));
    const nc=Math.max(0,Math.min(rowsDetail.columns.length-1,cur.column+delta[1]));
    selectCell(nr,nc,e.shiftKey);
  }

  if(!detail||!selected)return <main><p>No SQL result yet.</p></main>;
  return <main>
    <header><strong>SQL results</strong><span>{selected.source}</span><button type="button" disabled={busy||editing} aria-pressed={selected.pinned} onClick={()=>send('pin')}>{selected.pinned?'Unpin result':'Pin result'}</button></header>
    {runs.length>1&&<nav aria-label="Captured runs">{runs.map((run,i)=><button type="button" key={run.id} disabled={busy||editing} aria-pressed={run.id===runId}
      onClick={()=>send('run',{id:run.id})}>{run.pinned?'Pinned · ':''}{i===0?'Latest · ':''}{new Date(run.when).toLocaleTimeString()} · {run.source}</button>)}</nav>}
    {(state.count??0)>1&&<>
      {state.batchSummary&&<p className={state.batchSummary.failed?'error':'summary'}>
        Batch: {state.batchSummary.total} statements · {state.batchSummary.succeeded} succeeded
        {state.batchSummary.totalAffected?` (${state.batchSummary.totalAffected.toLocaleString()} rows affected)`:''}
        {state.batchSummary.failed?` · ${state.batchSummary.failed} failed`:''}
      </p>}
      <nav aria-label="Statement results" className="stmt-nav">{Array.from({length:state.count??0},(_,i)=>{
        const st=state.statuses?.[i];
        return <button type="button" key={i} disabled={busy||editing} aria-pressed={statement===i}
          className={st==='error'?'stmt-err':undefined}
          onClick={()=>send('statement',{statement:i})}>#{i+1}{st==='error'?' ✕':''}</button>;
      })}</nav>
    </>}
    <details><summary>SQL statement</summary><pre>{state.sql}</pre></details>
    {error&&<p className="error" role="alert">{error}</p>}
    {notice&&<p className="copied" role="status">{notice}</p>}
    {detail.kind==='error'?<p className="error" role="alert">{detail.message}</p>:
      detail.kind==='affected'?<p>{detail.count} rows affected · {Math.round(detail.elapsedMs)} ms</p>:<>
      <div className="toolbar">
        <button type="button" disabled={busy||editing||detail.index===0} onClick={()=>send('page',{direction:'previous'})}>Previous</button>
        <span>Page {detail.index+1} / {detail.pages}</span>
        <button type="button" disabled={busy||editing||detail.index+1>=detail.pages} onClick={()=>send('page',{direction:'next'})}>Next</button>
        {!editing&&detail.editable&&<button type="button" disabled={busy||!detail.rows.length} onClick={()=>send('edit')}>Edit data</button>}
        {editing&&<>
          <button type="button" disabled={busy||!draftChanges.length} onClick={saveEdits}>Save changes</button>
          <button type="button" disabled={busy} onClick={discardEdits}>Discard changes</button>
        </>}
        <div className="spacer"/>
        <button type="button" disabled={busy||editing} onClick={()=>send('copy',{format:'markdown'})}>Copy Markdown</button>
        <button type="button" disabled={busy||editing} onClick={()=>send('copy',{format:'json'})}>Copy JSON</button>
        <button type="button" disabled={busy||editing||!detail.rows.length} onClick={()=>send('copy',{format:'insert'})}>Copy as INSERT SQL</button>
        <button type="button" disabled={busy||editing} onClick={()=>send('exportJson',{scope:'capture'})}>Export JSON</button>
        <button type="button" disabled={busy||editing} onClick={()=>send('csv',{scope:'page'})}>Export page CSV</button>
        <button type="button" disabled={busy||editing} onClick={()=>send('csv',{scope:'capture'})}>Export captured CSV</button>
      </div>
      <p className="summary">
        {detail.rows.length?detail.offset+1:0}–{detail.offset+detail.rows.length} / {detail.total.toLocaleString()} captured · {Math.round(detail.elapsedMs)} ms
        {selection?` · ${selection.rows.length} row(s) selected (Right-click for Copy options)`:' · Click row # or cells to select; Right-click for Copy options'}
      </p>
      {(detail.hasMore||detail.cutCount>0)&&<p className="notice" role="status">
        {detail.hasMore?'More rows exist beyond the capture limit. Paging never reruns the SQL. ':' '}
        {detail.cutCount>0?`${detail.cutCount.toLocaleString()} cell(s) exceeded the capture limit.`:''}
      </p>}
      {cell&&cell.runId===runId&&cell.statement===statement&&<ResultValue label={cell.label} value={cell.value} cut={cell.cut} onClose={()=>setCell(undefined)}/>}
      <section className="grid" aria-label="Query data" tabIndex={0} onKeyDown={onGridKeyDown}>
        <table>
          <thead>
            <tr>
              <th scope="col" className="row-hdr" title="Select all rows on page" onClick={selectAllRows}>#</th>
              {detail.columns.map((col,i)=><th key={i} scope="col">{col.name}<small>{col.typeName}</small></th>)}
            </tr>
          </thead>
          <tbody>
            {detail.rows.map((row,i)=>{
              const rowFullSelected=selectedRowSet.has(i)&&selection?.columns.length===allColIndices.length;
              return <tr key={i} data-row-selected={rowFullSelected||undefined}>
                <th
                  scope="row"
                  className="row-hdr"
                  data-selected={selectedRowSet.has(i)||undefined}
                  onClick={e=>selectRow(i,e.shiftKey,e.metaKey||e.ctrlKey)}
                  onContextMenu={e=>onContextMenuRow(e,i)}
                >{detail.offset+i+1}</th>
                {row.map((value,j)=>{
                  const isSelected=selectedRowSet.has(i)&&selectedColSet.has(j);
                  const editCell=edit?.cells[i]?.[j];
                  const isEditableCell=editing&&editCell!==undefined&&editCell!==false;
                  const originalEditValue=typeof editCell==='string'||editCell===null?editCell:null;
                  const draftKey=`${i}:${j}`;
                  const cellValue=stagedByCell.has(draftKey)?stagedByCell.get(draftKey)??null:originalEditValue;
                  return <td
                    key={j}
                    className={(isEditableCell?cellValue:value.value)===null?'null':undefined}
                    data-selected={isSelected||undefined}
                    onClick={e=>{if(!(e.target instanceof HTMLButtonElement))selectCell(i,j,e.shiftKey);}}
                    onContextMenu={e=>onContextMenuCell(e,i,j)}
                  >
                    {isEditableCell?<div className="edit-cell" onClick={e=>e.stopPropagation()} onContextMenu={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()}>
                      <textarea
                        className="edit-input"
                        rows={1}
                        value={cellValue??''}
                        disabled={busy||cellValue===null}
                        aria-label={`Edit ${detail.columns[j].name} on row ${detail.offset+i+1}`}
                        onChange={e=>stageEdit(i,j,e.currentTarget.value)}
                      />
                      <label className="edit-null">
                        <input
                          type="checkbox"
                          checked={cellValue===null}
                          disabled={busy}
                          aria-label={`Set ${detail.columns[j].name} on row ${detail.offset+i+1} to NULL`}
                          onChange={e=>stageEdit(i,j,e.currentTarget.checked?null:'')}
                        />
                        <span>NULL</span>
                      </label>
                    </div>:(value.expand||looksLikeJson(value.value))?<button className="cell" disabled={busy||editing} title="Open captured value" aria-label={`Open ${detail.columns[j].name} value on row ${detail.offset+i+1}`}
                      onClick={()=>send('cell',{row:detail.offset+i,column:j})}>{value.value}{value.expand&&'…'}</button>:value.value===null?'NULL':value.value}
                  </td>;
                })}
              </tr>;
            })}
          </tbody>
        </table>
      </section>
      {!editing&&menu&&selection&&<CopyMenu
        x={menu.x}
        y={menu.y}
        rowCount={selection.rows.length}
        cellCount={selection.rows.length*selection.columns.length}
        stats={stats}
        onCopy={fmt=>copySelection(fmt)}
        onCopyText={copyText}
        onClose={()=>setMenu(undefined)}
      />}
    </>}
  </main>;
}
const root=document.getElementById('root');
if(root)createRoot(root).render(<Results/>);
