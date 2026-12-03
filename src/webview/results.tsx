import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import type {Outcome} from '../sidecar';
import './results.css';

function Results({source,outcomes}:{source:string;outcomes:Outcome[]}) {
  const [position,select]=useState(0);
  const result=outcomes[position];
  if(!result)return null;
  return <main>
    <header><strong>SQL results</strong><span>{source}</span></header>
    {outcomes.length>1&&<nav aria-label="Statement results">{outcomes.map((_,i)=><button type="button" key={i} aria-pressed={position===i} onClick={()=>select(i)}>Statement {i+1}</button>)}</nav>}
    <details><summary>SQL statement</summary><pre>{result.sql}</pre></details>
    {result.kind==='error'?<p className="error" role="alert">{result.message}</p>:result.kind==='affected'?
      <p className="summary">{result.count} rows affected · {Math.round(result.elapsedMs)} ms</p>:<>
      <p className="summary">{result.grid.rows.length} rows · {Math.round(result.grid.elapsedMs)} ms
      {result.grid.hasMore&&' · preview limit reached'}{result.grid.truncated>0&&` · ${result.grid.truncated} clipped cells`}</p>
      <section className="grid" aria-label="Query data" tabIndex={0}>
        <table><thead><tr><th scope="col">#</th>{result.grid.columns.map((col,i)=><th key={i} scope="col">{col.name}<small>{col.typeName}</small></th>)}</tr></thead>
          <tbody>{result.grid.rows.map((row,i)=><tr key={i}><th scope="row">{i+1}</th>{row.map((cell,j)=><td key={j} className={cell===null?'null':undefined}>{cell===null?'NULL':cell}</td>)}</tr>)}</tbody></table>
      </section>
    </>}
  </main>;
}
const root=document.getElementById('root');
const payload=document.getElementById('payload');
// This inert payload is produced by the same extension after validating RPC results.
if(root&&payload?.textContent)createRoot(root).render(<Results {...JSON.parse(payload.textContent)}/>);
