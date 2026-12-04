import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import type {PlanTreeRow} from '../explain';
import './explain.css';

declare function acquireVsCodeApi():{postMessage(message:object):void};
const vscode=acquireVsCodeApi();

type Payload={source:string;sql:string;rows:PlanTreeRow[]};

function ExplainApp({data}:{data:Payload}) {
  const [selected,setSelected]=useState<number>(0);
  const active=data.rows[selected]?.node;
  return <main>
    <header className="bar">
      <div>
        <h1>Explain Plan · {data.source}</h1>
        <p className="muted">{data.rows.length} plan step(s)</p>
      </div>
      <div className="actions">
        <button type="button" onClick={()=>vscode.postMessage({kind:'copyText'})}>Copy Text</button>
        <button type="button" onClick={()=>vscode.postMessage({kind:'copyJson'})}>Copy JSON</button>
      </div>
    </header>
    <details className="sqlBox">
      <summary>Statement</summary>
      <pre>{data.sql}</pre>
    </details>
    {!data.rows.length?<p className="empty">No execution plan nodes were returned by the database.</p>:
    <div className="split">
      <section className="tree" aria-label="Execution plan tree">
        <table>
          <thead><tr><th>Operation</th><th>Details</th></tr></thead>
          <tbody>
            {data.rows.map((row,i)=><tr key={row.index} className={i===selected?'selected':''} onClick={()=>setSelected(i)}>
              <td>
                <span className="indent" style={{paddingLeft:row.depth*18}}>
                  {row.depth>0&&<span className="branch">└─ </span>}
                  <span className="op">{row.node.operation}</span>
                </span>
              </td>
              <td className="params">{row.node.params}</td>
            </tr>)}
          </tbody>
        </table>
      </section>
      <aside className="props" aria-label="Plan node properties">
        <h2>Step Properties</h2>
        {active?(
          <>
            <p className="propOp">{active.operation}</p>
            {active.params&&<p className="muted">{active.params}</p>}
            {active.properties.length?
              <dl>{active.properties.map((p,i)=><div key={i} className="kv"><dt>{p.name}</dt><dd>{p.value}</dd></div>)}</dl>:
              <p className="muted">No additional properties reported for this step.</p>}
          </>
        ):<p className="muted">Select a step to inspect its properties.</p>}
      </aside>
    </div>}
  </main>;
}

const root=document.getElementById('root'),initial=document.getElementById('initial');
if(root&&initial?.textContent)createRoot(root).render(<ExplainApp data={JSON.parse(initial.textContent)}/>);
