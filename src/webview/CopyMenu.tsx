import {useEffect,useRef,useState} from 'react';
import type {AggregationStats,CopyFormat} from '../grid-copy';
import './copy-menu.css';

export type CopyMenuProps={
  x:number;
  y:number;
  rowCount:number;
  cellCount:number;
  stats?:AggregationStats;
  defaultFormat?:CopyFormat;
  actions?:{label:string;run:()=>void}[];
  onCopy:(format:CopyFormat)=>void;
  onCopyText:(text:string,label:string)=>void;
  onClose:()=>void;
};

const isMac=typeof navigator!=='undefined'&&/Mac|iPhone|iPad/i.test(navigator.platform);
const copyShortcut=isMac?'⌘C':'Ctrl+C';

export function CopyMenu({x,y,rowCount,cellCount,stats,actions,defaultFormat,onCopy,onCopyText,onClose}:CopyMenuProps) {
  const menuRef=useRef<HTMLDivElement>(null);
  const [sub,setSub]=useState<'copyAs'|'agg'|null>(null);
  const [pos,setPos]=useState({left:x,top:y,flipSub:false});

  useEffect(()=>{
    const el=menuRef.current;
    if(!el)return;
    const rect=el.getBoundingClientRect();
    const vw=window.innerWidth,vh=window.innerHeight;
    const left=Math.max(8,Math.min(x,vw-rect.width-8));
    const top=Math.max(8,Math.min(y,vh-rect.height-8));
    const flipSub=left+rect.width+190>vw;
    setPos({left,top,flipSub});
  },[x,y]);

  useEffect(()=>{
    const onDown=(e:MouseEvent)=>{
      if(menuRef.current&&!menuRef.current.contains(e.target as Node))onClose();
    };
    const onKey=(e:KeyboardEvent)=>{if(e.key==='Escape')onClose();};
    const onScroll=(event:Event)=>{
      if(!menuRef.current?.contains(event.target as Node))onClose();
      else setSub(null);
    };
    window.addEventListener('mousedown',onDown,true);
    window.addEventListener('keydown',onKey,true);
    window.addEventListener('scroll',onScroll,true);
    window.addEventListener('blur',onClose);
    return ()=>{
      window.removeEventListener('mousedown',onDown,true);
      window.removeEventListener('keydown',onKey,true);
      window.removeEventListener('scroll',onScroll,true);
      window.removeEventListener('blur',onClose);
    };
  },[onClose]);

  useEffect(()=>{
    const item=menuRef.current?.querySelector<HTMLElement>('.db-ctx-sub');
    if(!item||!actions)return;
    const parent=item.parentElement!.getBoundingClientRect();
    item.style.left=Math.max(5,Math.min(window.innerWidth-item.offsetWidth-5,pos.flipSub?parent.left-item.offsetWidth:parent.right))+'px';
    item.style.top=Math.max(5,Math.min(window.innerHeight-item.offsetHeight-5,parent.top))+'px';
  },[actions,sub,pos]);
  const fire=(format:CopyFormat)=>{onCopy(format);onClose();};
  const fireAgg=(text:string,label:string)=>{onCopyText(text,label);onClose();};

  return <div
    ref={menuRef}
    className={actions?"db-ctx-menu result-menu":"db-ctx-menu"}
    role="menu"
    aria-label="Copy options"
    style={{left:pos.left,top:pos.top}}
    onContextMenu={e=>e.preventDefault()}
  >
    <div className="db-ctx-header">{rowCount} row(s) · {cellCount} cell(s)</div>
    <button type="button" role="menuitem" className="db-ctx-item" onMouseEnter={()=>setSub(null)} onClick={()=>fire(defaultFormat??'tsv')}>
      <span>Copy</span><span className="db-ctx-key">{copyShortcut}</span>
    </button>

    <div className="db-ctx-sub-wrap" onMouseEnter={()=>setSub('copyAs')}>
      <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={sub==='copyAs'} className={`db-ctx-item${sub==='copyAs'?' active':''}`} onClick={()=>setSub(s=>s==='copyAs'?null:'copyAs')}>
        <span>Copy as</span><span className="db-ctx-arrow">▸</span>
      </button>
      {sub==='copyAs'&&<div className={`db-ctx-menu db-ctx-sub${pos.flipSub?' flip':''}`} role="menu">
        <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fire('tsv')}><span>TSV</span></button>
        <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fire('csv')}><span>CSV</span></button>
        <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fire('oneRow')}><span>One-Row</span></button>
        <div className="db-ctx-sep"/>
        <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fire('insert')}><span>SQL INSERT</span></button>
        <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fire('update')}><span>SQL UPDATE</span></button>
        <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fire('delete')}><span>SQL DELETE</span></button>
        <div className="db-ctx-sep"/>
        <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fire('json')}><span>JSON</span></button>
        <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fire('markdown')}><span>Markdown</span></button>
      </div>}
    </div>

    <button type="button" role="menuitem" className="db-ctx-item" onMouseEnter={()=>setSub(null)} onClick={()=>fire('tsvHeader')}>
      <span>Copy with Header</span>
    </button>
    <button type="button" role="menuitem" className="db-ctx-item" onMouseEnter={()=>setSub(null)} onClick={()=>fire('rowsTsv')}>
      <span>Copy Rows as TSV</span>
    </button>
    <button type="button" role="menuitem" className="db-ctx-item" onMouseEnter={()=>setSub(null)} onClick={()=>fire('rowsCsv')}>
      <span>Copy Rows as CSV</span>
    </button>

    {actions?.map(({label,run})=><button key={label} type="button" role="menuitem" className="db-ctx-item"
      onMouseEnter={()=>setSub(null)} onClick={()=>{onClose();run();}}>{label}</button>)}
    {stats&&<>
      <div className="db-ctx-sep"/>
      <div className="db-ctx-sub-wrap" onMouseEnter={()=>setSub('agg')}>
        <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={sub==='agg'} className={`db-ctx-item${sub==='agg'?' active':''}`} onClick={()=>setSub(s=>s==='agg'?null:'agg')}>
          <span>Copy Aggregation Result</span><span className="db-ctx-arrow">▸</span>
        </button>
        {sub==='agg'&&<div className={`db-ctx-menu db-ctx-sub${pos.flipSub?' flip':''}`} role="menu">
          <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fireAgg(String(stats.count),'Count')}>
            <span>Count</span><span className="db-ctx-key">{stats.count}</span>
          </button>
          <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fireAgg(String(stats.nonNull),'Non-Null Count')}>
            <span>Non-Null</span><span className="db-ctx-key">{stats.nonNull}</span>
          </button>
          {stats.sum!==null&&<>
            <div className="db-ctx-sep"/>
            <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fireAgg(String(stats.sum),'Sum')}>
              <span>Sum</span><span className="db-ctx-key">{stats.sum}</span>
            </button>
            <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fireAgg(String(stats.avg),'Average')}>
              <span>Average</span><span className="db-ctx-key">{stats.avg}</span>
            </button>
            <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fireAgg(String(stats.min),'Min')}>
              <span>Min</span><span className="db-ctx-key">{stats.min}</span>
            </button>
            <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>fireAgg(String(stats.max),'Max')}>
              <span>Max</span><span className="db-ctx-key">{stats.max}</span>
            </button>
          </>}
          <div className="db-ctx-sep"/>
          <button type="button" role="menuitem" className="db-ctx-item" onClick={()=>{
            const lines=[`Count: ${stats.count}`,`Non-Null: ${stats.nonNull}`];
            if(stats.sum!==null)lines.push(`Sum: ${stats.sum}`,`Average: ${stats.avg}`,`Min: ${stats.min}`,`Max: ${stats.max}`);
            fireAgg(lines.join('\n'),'Aggregation Summary');
          }}>
            <span>Copy All Stats</span>
          </button>
        </div>}
      </div>
    </>}
  </div>;
}
