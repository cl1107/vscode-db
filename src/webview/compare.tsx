import {useMemo,useState} from 'react';
import {createRoot} from 'react-dom/client';
import type {DiffStatus,SchemaDiffReport} from '../schema-compare-model';
import './compare.css';

declare function acquireVsCodeApi():{postMessage(message:object):void};
const vscode=acquireVsCodeApi();

const badgeLabel:Record<DiffStatus,string>={added:'Only in Source',removed:'Only in Target',modified:'Modified',same:'Identical'};

function CompareApp({report}:{report:SchemaDiffReport}) {
  const [hideSame,setHideSame]=useState(true);
  const [selected,setSelected]=useState<string|undefined>(()=>report.tables.find(t=>t.status!=='same')?.name??report.tables[0]?.name);

  const visible=useMemo(()=>hideSame?report.tables.filter(t=>t.status!=='same'):report.tables,[report.tables,hideSame]);
  const active=useMemo(()=>report.tables.find(t=>t.name===selected)??visible[0],[report.tables,selected,visible]);

  return <main>
    <header className="bar">
      <div>
        <h1>Schema Compare</h1>
        <p className="muted">{report.leftLabel} → {report.rightLabel}</p>
      </div>
      <div className="actions">
        <span className="pill added">+{report.summary.added} added</span>
        <span className="pill removed">-{report.summary.removed} removed</span>
        <span className="pill modified">~{report.summary.modified} modified</span>
        <span className="pill same">={report.summary.same} same</span>
        <label className="toggle"><input type="checkbox" checked={hideSame} onChange={e=>setHideSame(e.target.checked)}/> Hide identical</label>
        <button type="button" onClick={()=>vscode.postMessage({kind:'copySql',sql:report.fullSql})}>Copy All SQL</button>
        <button type="button" onClick={()=>vscode.postMessage({kind:'openSql',sql:report.fullSql})}>Open SQL Preview</button>
      </div>
    </header>
    <div className="split">
      <aside className="list">
        {!visible.length?<p className="muted pad">No differences found.</p>:
        <ul>
          {visible.map(t=><li key={t.name} className={active?.name===t.name?'selected':''} onClick={()=>setSelected(t.name)}>
            <span className={`dot ${t.status}`}/>
            <span className="name">{t.name}</span>
            <span className={`tag ${t.status}`}>{badgeLabel[t.status]}</span>
          </li>)}
        </ul>}
      </aside>
      <section className="detail">
        {!active?<p className="muted">Select a table to inspect differences.</p>:<>
          <div className="detailHead">
            <h2>{active.name} <span className={`tag ${active.status}`}>{badgeLabel[active.status]}</span></h2>
            {active.migrationSql.length>0&&<button type="button" onClick={()=>vscode.postMessage({kind:'copySql',sql:active.migrationSql.join('\n')})}>Copy Table SQL</button>}
          </div>
          <h3>Columns ({active.columns.length})</h3>
          <table>
            <thead><tr><th>Column</th><th>Status</th><th>Source</th><th>Target</th><th>Details</th></tr></thead>
            <tbody>
              {active.columns.map(c=><tr key={c.name} className={`row-${c.status}`}>
                <td>{c.name}</td>
                <td><span className={`tag ${c.status}`}>{c.status}</span></td>
                <td className="mono">{c.left?`${c.left.dataType}${c.left.nullable?'':' NOT NULL'}${c.left.primaryKey?' PK':''}`:'—'}</td>
                <td className="mono">{c.right?`${c.right.dataType}${c.right.nullable?'':' NOT NULL'}${c.right.primaryKey?' PK':''}`:'—'}</td>
                <td>{c.changes.join('; ')||'—'}</td>
              </tr>)}
            </tbody>
          </table>
          {active.indexes.length>0&&<>
            <h3>Indexes ({active.indexes.length})</h3>
            <table>
              <thead><tr><th>Index</th><th>Status</th><th>Details</th></tr></thead>
              <tbody>
                {active.indexes.map(i=><tr key={i.name} className={`row-${i.status}`}>
                  <td>{i.name}</td>
                  <td><span className={`tag ${i.status}`}>{i.status}</span></td>
                  <td>{i.changes.join('; ')||((i.left??i.right)?.columns.join(', ')??'—')}</td>
                </tr>)}
              </tbody>
            </table>
          </>}
          {active.foreignKeys.length>0&&<>
            <h3>Foreign Keys ({active.foreignKeys.length})</h3>
            <ul className="fkList">{active.foreignKeys.map(f=><li key={f.signature}><span className={`tag ${f.status}`}>{f.status}</span> <code>{f.signature}</code></li>)}</ul>
          </>}
          {active.migrationSql.length>0&&<>
            <h3>Migration SQL Preview (read-only)</h3>
            <pre className="sql">{active.migrationSql.join('\n')}</pre>
          </>}
        </>}
      </section>
    </div>
  </main>;
}

const root=document.getElementById('root'),initial=document.getElementById('initial');
if(root&&initial?.textContent)createRoot(root).render(<CompareApp report={JSON.parse(initial.textContent)}/>);
