import {useEffect,useMemo,useRef,useState,type PointerEvent as ReactPointerEvent} from 'react';
import {createRoot} from 'react-dom/client';
import type {DiagramData,DiagramEdge,DiagramTable} from '../diagram-model';
import './diagram.css';

declare function acquireVsCodeApi():{postMessage(message:object):void};
const vscode=acquireVsCodeApi();
const MAX_ROWS=20;
const HEADER_HEIGHT=32;
const ROW_HEIGHT=22;

function columnAnchorY(table:DiagramTable,colName:string|undefined,collapsed:boolean):number {
  if(collapsed||!colName)return table.y+HEADER_HEIGHT/2;
  const idx=table.columns.findIndex(c=>c.name.toLowerCase()===colName.toLowerCase());
  if(idx<0||idx>=MAX_ROWS)return table.y+HEADER_HEIGHT/2;
  return table.y+HEADER_HEIGHT+idx*ROW_HEIGHT+ROW_HEIGHT/2;
}

function DiagramApp({initial}:{initial:DiagramData}) {
  const [data,setData]=useState<DiagramData>(initial);
  const [positions,setPositions]=useState<Record<string,{x:number;y:number}>>(()=>
    Object.fromEntries(initial.tables.map(t=>[t.id,{x:t.x,y:t.y}]))
  );
  const [collapsed,setCollapsed]=useState<Set<string>>(()=>new Set());
  const [selected,setSelected]=useState<string|undefined>();
  const [zoom,setZoom]=useState(1);
  const [filter,setFilter]=useState('');
  const [showInferred,setShowInferred]=useState<boolean>(()=>initial.edges.length===0&&initial.inferredEdges.length>0);
  const dragRef=useRef<{id:string;startX:number;startY:number;origX:number;origY:number}|null>(null);
  const svgRef=useRef<SVGSVGElement|null>(null);

  useEffect(()=>{
    requestAnimationFrame(()=>requestAnimationFrame(()=>vscode.postMessage({kind:'rendered'})));
    const onMessage=(event:MessageEvent)=>{
      const msg=event.data;
      if(msg&&msg.kind==='updateData'&&msg.data){
        const next=msg.data as DiagramData;
        setData(next);
        setPositions(Object.fromEntries(next.tables.map(t=>[t.id,{x:t.x,y:t.y}])));
        setCollapsed(new Set());
        setSelected(undefined);
        setShowInferred(next.edges.length===0&&next.inferredEdges.length>0);
      }
    };
    window.addEventListener('message',onMessage);
    return ()=>window.removeEventListener('message',onMessage);
  },[]);

  const tables=useMemo(()=>data.tables.map(t=>{
    const pos=positions[t.id]??{x:t.x,y:t.y};
    const isCollapsed=collapsed.has(t.id);
    return {...t,x:pos.x,y:pos.y,height:isCollapsed?HEADER_HEIGHT:t.height};
  }),[data.tables,positions,collapsed]);

  const byId=useMemo(()=>new Map(tables.map(t=>[t.id,t])),[tables]);

  const visibleEdges=useMemo<DiagramEdge[]>(()=>
    showInferred?[...data.edges,...data.inferredEdges]:data.edges
  ,[data.edges,data.inferredEdges,showInferred]);

  const bounds=useMemo(()=>{
    let maxX=900,maxY=600;
    for(const t of tables){
      maxX=Math.max(maxX,t.x+t.width+80);
      maxY=Math.max(maxY,t.y+t.height+80);
    }
    return {width:maxX,height:maxY};
  },[tables]);

  const relatedEdges=useMemo(()=>{
    if(!selected)return new Set<string>();
    return new Set(visibleEdges.filter(e=>e.fromTable===selected||e.toTable===selected).map(e=>e.id));
  },[visibleEdges,selected]);

  const relatedTables=useMemo(()=>{
    if(!selected)return new Set<string>();
    const set=new Set<string>([selected]);
    for(const e of visibleEdges){
      if(e.fromTable===selected)set.add(e.toTable);
      if(e.toTable===selected)set.add(e.fromTable);
    }
    return set;
  },[visibleEdges,selected]);

  function onCardDown(e:ReactPointerEvent,t:DiagramTable) {
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    setSelected(t.id);
    dragRef.current={id:t.id,startX:e.clientX,startY:e.clientY,origX:t.x,origY:t.y};
  }
  function onCardMove(e:ReactPointerEvent) {
    const d=dragRef.current;
    if(!d)return;
    const dx=(e.clientX-d.startX)/zoom;
    const dy=(e.clientY-d.startY)/zoom;
    setPositions(prev=>({...prev,[d.id]:{x:Math.max(8,Math.round(d.origX+dx)),y:Math.max(8,Math.round(d.origY+dy))}}));
  }
  function onCardUp() {dragRef.current=null;}

  function toggleCollapse(id:string) {
    setCollapsed(prev=>{
      const next=new Set(prev);
      if(next.has(id))next.delete(id);else next.add(id);
      return next;
    });
  }

  function exportSvg() {
    if(!svgRef.current)return;
    const clone=svgRef.current.cloneNode(true) as SVGSVGElement;
    clone.setAttribute('xmlns','http://www.w3.org/2000/svg');
    vscode.postMessage({kind:'saveSvg',svg:clone.outerHTML});
  }

  const query=filter.trim().toLowerCase();
  const anyExpanded=tables.some(t=>!collapsed.has(t.id));

  return <div className="shell">
    <header className="toolbar">
      <div className="title">
        <strong>ER Diagram · {data.title}</strong>
        <span className="muted">
          {data.tables.length} table(s), {data.edges.length} FK(s)
          {showInferred&&data.inferredEdges.length>0?` + ${data.inferredEdges.length} inferred`:''}
        </span>
      </div>
      <div className="controls">
        {data.canPickTables&&<button type="button" className="primary" onClick={()=>vscode.postMessage({kind:'pickTables'})}>Choose Tables…</button>}
        {data.inferredEdges.length>0&&<button
          type="button"
          className={showInferred?'toggle active':'toggle'}
          title="Show/hide dashed relationships inferred from column naming conventions (e.g. user_id → users.id)"
          onClick={()=>setShowInferred(v=>!v)}
        >
          {showInferred?`Inferred (${data.inferredEdges.length}) ✓`:`Inferred (${data.inferredEdges.length})`}
        </button>}
        <input type="search" value={filter} onChange={e=>setFilter(e.target.value)} placeholder="Highlight table…"/>
        <button type="button" onClick={()=>setCollapsed(anyExpanded?new Set(tables.map(t=>t.id)):new Set())}>
          {anyExpanded?'Collapse All':'Expand All'}
        </button>
        <button type="button" onClick={()=>setZoom(z=>Math.max(0.4,+(z-0.15).toFixed(2)))}>-</button>
        <span className="zoomLabel">{Math.round(zoom*100)}%</span>
        <button type="button" onClick={()=>setZoom(z=>Math.min(2,+(z+0.15).toFixed(2)))}>+</button>
        <button type="button" onClick={()=>{setZoom(1);setPositions(Object.fromEntries(data.tables.map(t=>[t.id,{x:t.x,y:t.y}])));}}>Reset</button>
        <button type="button" onClick={()=>vscode.postMessage({kind:'copyMermaid',includeInferred:showInferred})}>Copy Mermaid</button>
        <button type="button" onClick={()=>vscode.postMessage({kind:'openMermaid',includeInferred:showInferred})}>Open Mermaid</button>
        <button type="button" onClick={exportSvg}>Save SVG</button>
      </div>
    </header>
    {data.edges.length===0&&<div className="hintBar">
      {data.inferredEdges.length>0
        ? (showInferred
          ? `No physical FOREIGN KEY constraints were found among these tables — showing ${data.inferredEdges.length} inferred relationship(s) as dashed lines.`
          : `No physical FOREIGN KEY constraints were found. Click “Inferred (${data.inferredEdges.length})” above to preview inferred relationships.`)
        : (data.tables.length<=1
          ? 'Only 1 table is shown. Select multiple tables in the Connections tree (Cmd/Ctrl+Click) → Show ER Diagram, or click “Choose Tables…” above.'
          : 'No physical FOREIGN KEY constraints or matching key column names were found between the selected tables.')}
    </div>}
    <div className="canvas" onClick={()=>setSelected(undefined)}>
      <svg ref={svgRef} width={bounds.width*zoom} height={bounds.height*zoom} viewBox={`0 0 ${bounds.width} ${bounds.height}`}>
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" className="arrowHead"/>
          </marker>
          <marker id="arrowActive" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" className="arrowHeadActive"/>
          </marker>
          <marker id="arrowInferred" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" className="arrowHeadInferred"/>
          </marker>
        </defs>
        {visibleEdges.map(edge=>{
          const from=byId.get(edge.fromTable),to=byId.get(edge.toTable);
          if(!from||!to)return null;
          const isSelf=from.id===to.id;
          const y1=columnAnchorY(from,edge.fromColumns[0],collapsed.has(from.id));
          const y2=columnAnchorY(to,edge.toColumns[0],collapsed.has(to.id));
          let d:string;
          if(isSelf){
            const x=from.x+from.width;
            d=`M ${x} ${y1} C ${x+56} ${y1}, ${x+56} ${y2+18}, ${x} ${y2}`;
          }else{
            const fromRight=from.x+from.width+20<=to.x;
            const fromLeft=to.x+to.width+20<=from.x;
            const x1=fromRight?from.x+from.width:fromLeft?from.x:from.x+from.width;
            const x2=fromRight?to.x:fromLeft?to.x+to.width:to.x+to.width;
            const dx=Math.max(44,Math.abs(x2-x1)*0.45);
            const cx1=fromRight?x1+dx:fromLeft?x1-dx:x1+dx;
            const cx2=fromRight?x2-dx:fromLeft?x2+dx:x2+dx;
            d=`M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`;
          }
          const hi=relatedEdges.has(edge.id);
          const dim=Boolean(selected)&&!hi;
          const cls=`edge${edge.inferred?' inferred':''}${edge.optional&&!edge.inferred?' optional':''}${hi?' active':''}${dim?' dim':''}`;
          const marker=hi?'url(#arrowActive)':edge.inferred?'url(#arrowInferred)':'url(#arrow)';
          const prefix=edge.inferred?'[Inferred] ':'';
          return <g key={edge.id} className={cls}>
            <path d={d} fill="none" markerEnd={marker}/>
            <title>{`${prefix}${from.name}(${edge.fromColumns.join(', ')}) → ${to.name}(${edge.toColumns.join(', ')})`}</title>
          </g>;
        })}
        {tables.map(t=>{
          const isCollapsed=collapsed.has(t.id);
          const isMatch=query?t.name.toLowerCase().includes(query):false;
          const isSelected=selected===t.id;
          const isDim=Boolean(selected)&&!relatedTables.has(t.id);
          const shown=isCollapsed?[]:t.columns.slice(0,MAX_ROWS);
          const more=isCollapsed?0:t.columns.length-shown.length;
          const label=data.qualify?`${t.schema}.${t.name}`:t.name;
          return <g
            key={t.id}
            className={`card${isSelected?' selected':''}${isMatch?' match':''}${isDim?' dim':''}`}
            transform={`translate(${t.x},${t.y})`}
            onPointerDown={e=>onCardDown(e,t)}
            onPointerMove={onCardMove}
            onPointerUp={onCardUp}
            onDoubleClick={e=>{e.stopPropagation();vscode.postMessage({kind:'openTable',schema:t.schema,table:t.name});}}
          >
            <rect width={t.width} height={t.height} rx="6" className="cardBg"/>
            <rect width={t.width} height={HEADER_HEIGHT} rx="6" className="cardHead"/>
            <text
              x="10" y="21" className="collapseBtn"
              onPointerDown={e=>e.stopPropagation()}
              onClick={e=>{e.stopPropagation();toggleCollapse(t.id);}}
            >{isCollapsed?'▸':'▾'}</text>
            <text x="24" y="21" className="cardTitle">{label.length>25?label.slice(0,24)+'…':label}</text>
            {shown.map((c,i)=>{
              const badge=c.primaryKey?'PK':c.foreignKey?'FK':c.unique?'UK':c.indexed?'IX':'';
              const badgeCls=c.primaryKey?'colBadge pk':c.foreignKey?'colBadge fk':'colBadge idx';
              return <g key={c.name} transform={`translate(0,${HEADER_HEIGHT+i*ROW_HEIGHT})`}>
                <text x="10" y="16" className={badgeCls}>{badge}</text>
                <text x="34" y="16" className="colName">{c.name.length>18?c.name.slice(0,17)+'…':c.name}</text>
                <text x={t.width-10} y="16" textAnchor="end" className="colType">{c.dataType.length>14?c.dataType.slice(0,13)+'…':c.dataType}</text>
              </g>;
            })}
            {more>0&&<text x="10" y={HEADER_HEIGHT+shown.length*ROW_HEIGHT+16} className="colType">+{more} more column(s)</text>}
          </g>;
        })}
      </svg>
    </div>
  </div>;
}

const root=document.getElementById('root');
if(root){
  const start=(event:MessageEvent)=>{
    if(event.data?.kind!=='initial')return;
    window.removeEventListener('message',start);
    createRoot(root).render(<DiagramApp initial={event.data.data}/>);
  };
  window.addEventListener('message',start);
  vscode.postMessage({kind:'ready'});
}
