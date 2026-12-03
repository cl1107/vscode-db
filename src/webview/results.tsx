import {useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import './results.css';

declare function acquireVsCodeApi():{postMessage(message:unknown):void};
const vscode=acquireVsCodeApi();
type Run={id:string;when:number;source:string;pinned:boolean};
type Detail={kind:'error';message:string}|{kind:'affected';count:number;elapsedMs:number}|{
  kind:'rows';columns:{name:string;typeName:string}[];rows:{value:string|null;expand:boolean}[][];
  hasMore:boolean;offset:number;index:number;pages:number;total:number;cutCount:number;elapsedMs:number
};
type State={kind:'state';runs:Run[];busy:boolean;runId?:string;count?:number;statement?:number;sql?:string;detail?:Detail};
type Cell={kind:'cell';label:string;value:string|null;cut?:number;runId:string;statement:number};
function Results(){
  const [state,setState]=useState<State>({kind:'state',runs:[],busy:false});
  const [cell,setCell]=useState<Cell>();
  const [error,setError]=useState('');
  useEffect(()=>{
    const receive=(event:MessageEvent<State|Cell|{kind:'error';message:string}>)=>{
      const data=event.data;
      if(!data||typeof data!=='object')return;
      if(data.kind==='state'){setState(data);setCell(undefined);setError('');}
      if(data.kind==='cell')setCell(data);
      if(data.kind==='error')setError(data.message);
    };
    window.addEventListener('message',receive);
    vscode.postMessage({kind:'ready'});
    return ()=>window.removeEventListener('message',receive);
  },[]);
  const {runs,runId,statement,detail,busy}=state;
  const selected=runs.find(x=>x.id===runId);
  const send=(kind:string,payload:Record<string,unknown>={})=>{
    setError('');setCell(undefined);
    vscode.postMessage({kind,runId,statement,...payload});
  };
  if(!detail||!selected)return <main><p>No SQL result yet.</p></main>;
  return <main>
    <header><strong>SQL results</strong><span>{selected.source}</span><button type="button" disabled={busy} aria-pressed={selected.pinned} onClick={()=>send('pin')}>{selected.pinned?'Unpin result':'Pin result'}</button></header>
    {runs.length>1&&<nav aria-label="Captured runs">{runs.map((run,i)=><button type="button" key={run.id} disabled={busy} aria-pressed={run.id===runId}
      onClick={()=>send('run',{id:run.id})}>{run.pinned?'Pinned · ':''}{i===0?'Latest · ':''}{new Date(run.when).toLocaleTimeString()} · {run.source}</button>)}</nav>}
    {(state.count??0)>1&&<nav aria-label="Statement results">{Array.from({length:state.count??0},(_,i)=><button type="button" key={i} disabled={busy}
      aria-pressed={statement===i} onClick={()=>send('statement',{statement:i})}>Statement {i+1}</button>)}</nav>}
    <details><summary>SQL statement</summary><pre>{state.sql}</pre></details>
    {error&&<p className="error" role="alert">{error}</p>}
    {detail.kind==='error'?<p className="error" role="alert">{detail.message}</p>:
      detail.kind==='affected'?<p>{detail.count} rows affected · {Math.round(detail.elapsedMs)} ms</p>:<>
      <div className="toolbar">
        <button type="button" disabled={busy||detail.index===0} onClick={()=>send('page',{direction:'previous'})}>Previous</button>
        <span>Page {detail.index+1} / {detail.pages}</span>
        <button type="button" disabled={busy||detail.index+1>=detail.pages} onClick={()=>send('page',{direction:'next'})}>Next</button>
        <div className="spacer"/>
        <button type="button" disabled={busy} onClick={()=>send('csv',{scope:'page'})}>Export page CSV</button>
        <button type="button" disabled={busy} onClick={()=>send('csv',{scope:'capture'})}>Export captured CSV</button>
      </div>
      <p className="summary">{detail.rows.length?detail.offset+1:0}–{detail.offset+detail.rows.length} / {detail.total.toLocaleString()} captured · {Math.round(detail.elapsedMs)} ms</p>
      {(detail.hasMore||detail.cutCount>0)&&<p className="notice" role="status">
        {detail.hasMore?'More rows exist beyond the capture limit. Paging never reruns the SQL. ':' '}
        {detail.cutCount>0?`${detail.cutCount.toLocaleString()} cell(s) exceeded the capture limit.`:''}
      </p>}
      {cell&&cell.runId===runId&&cell.statement===statement&&<section className="cell-detail" aria-label="Result value">
        <div className="toolbar"><strong>{cell.label}</strong><div className="spacer"/><button type="button" onClick={()=>setCell(undefined)}>Close value</button></div>
        {cell.cut!==undefined&&<p className="notice">Captured prefix only. Original length: {cell.cut.toLocaleString()} UTF-16 units.</p>}
        <pre>{cell.value===null?'NULL':cell.value}</pre>
      </section>}
      <section className="grid" aria-label="Query data" tabIndex={0}>
        <table><thead><tr><th scope="col">#</th>{detail.columns.map((col,i)=><th key={i} scope="col">{col.name}<small>{col.typeName}</small></th>)}</tr></thead>
          <tbody>{detail.rows.map((row,i)=><tr key={i}><th scope="row">{detail.offset+i+1}</th>{row.map((value,j)=><td key={j} className={value.value===null?'null':undefined}>
            {value.expand?<button className="cell" title="Open captured value" aria-label={`Open ${detail.columns[j].name} value on row ${detail.offset+i+1}`}
              onClick={()=>send('cell',{row:detail.offset+i,column:j})}>{value.value}…</button>:value.value===null?'NULL':value.value}
          </td>)}</tr>)}</tbody></table>
      </section>
    </>}
  </main>;
}
const root=document.getElementById('root');
if(root)createRoot(root).render(<Results/>);
