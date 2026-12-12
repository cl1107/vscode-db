import {useEffect,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {ResultButton,ResultIcon} from './ResultButton';

export type ResultTab={id:string;statement:number;name?:string;sql:string;pinned:boolean};
export type OutputLine={when:number;sql:string;source:string;result:string;failed:boolean};
export type Send=(kind:string,payload?:Record<string,unknown>)=>void;
type DocumentItem={label:string;runId:string;source:string;editId?:string};

export function Popup({x,y,close,children}:{x:number;y:number;close:()=>void;children:ReactNode}){
  const ref=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const el=ref.current!;
    const position=()=>{
      el.style.left=Math.max(4,Math.min(x,innerWidth-el.offsetWidth-5))+'px';
      el.style.top=Math.max(4,Math.min(y,innerHeight-el.offsetHeight-5))+'px';
    };
    position();
    const outside=(e:PointerEvent)=>{if(!el.contains(e.target as Node))close();};
    const escape=(e:KeyboardEvent)=>{if(e.key==='Escape')close();};
    window.addEventListener('pointerdown',outside,true);
    window.addEventListener('keydown',escape);
    window.addEventListener('resize',position);
    return ()=>{
      window.removeEventListener('pointerdown',outside,true);
      window.removeEventListener('keydown',escape);
      window.removeEventListener('resize',position);
    };
  },[x,y,close]);
  return <div ref={ref} className="result-popup" onContextMenu={e=>e.preventDefault()}>{children}</div>;
}

type Props={
  documents:DocumentItem[];tabs:ResultTab[];runId:string;statement:number;canOpen:boolean;
  busy:boolean;dirty:boolean;output:boolean;setOutput:(show:boolean)=>void;send:Send
};

export function ResultTabs({documents,tabs,runId,statement,canOpen,busy,dirty,output,setOutput,send}:Props){
  const [menu,setMenu]=useState<{x:number;y:number;tab:ResultTab}>();
  const [rename,setRename]=useState<ResultTab>();
  const [clients,setClients]=useState<{x:number;y:number}>();
  const [query,setQuery]=useState('');
  const strip=useRef<HTMLDivElement>(null);
  const selected=documents.find(doc=>doc.runId===runId);
  const current=tabs.findIndex(t=>t.id===runId&&t.statement===statement);
  const label=(doc:DocumentItem)=>[doc.label,doc.source].filter(Boolean).join(' · ');
  const title=(tab:ResultTab)=>tab.name??'Result '+(tabs.indexOf(tab)+1);
  function action(tab:ResultTab,action:string,name?:string){
    setMenu(undefined);
    send('tab',{action,id:tab.id,index:tab.statement,name});
  }
  function select(index:number){
    if(index<0){setOutput(true);return;}
    if(index!==current){
      if(dirty||busy)return;
      send('run',{id:tabs[index].id,statement:tabs[index].statement});
    }
    setOutput(false);
  }
  useEffect(()=>{
    strip.current?.querySelector('[aria-selected=true]')?.scrollIntoView({inline:'nearest',block:'nearest'});
    setMenu(undefined);setRename(undefined);
  },[runId,statement,output]);
  return <header className="output-strip">
    {selected&&<button className="client" aria-label="SQL client" title={label(selected)} onClick={e=>{
      const box=e.currentTarget.getBoundingClientRect();
      setClients({x:box.left,y:box.bottom});setQuery('');
    }}><span>{label(selected)}</span>⌄</button>}
    {clients&&<Popup {...clients} close={()=>setClients(undefined)}>
      <input type="search" autoFocus placeholder="Search SQL clients" aria-label="Search SQL clients" value={query} onChange={e=>setQuery(e.target.value)}/>
      {documents.filter(doc=>label(doc).toLowerCase().includes(query.toLowerCase())).map(doc=>
        <button key={doc.runId} aria-pressed={doc.runId===runId} onClick={()=>{send('document',{id:doc.runId});setClients(undefined);}}>{label(doc)}</button>)}
      <hr/><button disabled={dirty||busy} onClick={()=>{setClients(undefined);send('close');}}>Close document results</button>
    </Popup>}
    <ResultButton icon="edit" label="Open Client in Editor" disabled={!canOpen} onClick={()=>send('openEditor')}/>
    <div ref={strip} role="tablist" aria-label="Results" onKeyDown={e=>{
      if(rename)return;
      const index=output?-1:current;
      if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
        e.preventDefault();
        const next=(index+1+(e.key==='ArrowLeft'?-1:1)+tabs.length+1)%(tabs.length+1);
        select(next-1);
        strip.current?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus();
      }
      if(e.key==='Enter')document.querySelector<HTMLElement>('.grid,[role=log]')?.focus();
    }}>
      <button role="tab" aria-selected={output} onClick={()=>select(-1)}><ResultIcon icon="terminal"/>Output</button>
      {tabs.map((tab,index)=>{
        const active=!output&&index===current;
        const key=tab.id+':'+tab.statement;
        return <div className="result-tab" key={key} data-current={active} onContextMenu={e=>{
          e.preventDefault();setMenu({x:e.clientX,y:e.clientY,tab});
        }} onAuxClick={e=>{if(e.button===1)action(tab,'close');}}>
          {rename===tab?<input aria-label="Rename result" autoFocus defaultValue={title(tab)} maxLength={100}
            onFocus={e=>e.target.select()} onBlur={()=>setRename(undefined)} onKeyDown={e=>{
              if(e.key==='Escape')setRename(undefined);
              if(e.key==='Enter'){action(tab,'rename',e.currentTarget.value);setRename(undefined);}
            }}/>:
          <button role="tab" aria-selected={active} title={tab.sql} disabled={index!==current&&(dirty||busy)}
            onClick={()=>select(index)} onDoubleClick={()=>setRename(tab)}>
            <ResultIcon icon={tab.pinned?'pin':'table'}/>{title(tab)}{index===current&&dirty?' •':''}
          </button>}
          <ResultButton icon="close" label={'Close '+title(tab)} disabled={busy||(dirty&&index===current)} onClick={()=>action(tab,'close')}/>
        </div>;
      })}
    </div>
    {menu&&<Popup x={menu.x} y={menu.y} close={()=>setMenu(undefined)}>
      <button onClick={()=>action(menu.tab,'pin')}>{menu.tab.pinned?'Unpin':'Pin Tab'}</button>
      <button onClick={()=>{setRename(menu.tab);setMenu(undefined);}}>Rename</button>
      <hr/>
      <button onClick={()=>action(menu.tab,'close')}>Close</button>
      <button onClick={()=>action(menu.tab,'others')}>Close Others</button>
      <button onClick={()=>action(menu.tab,'all')}>Close All</button>
    </Popup>}
  </header>;
}

export function Output({lines,send}:{lines:OutputLine[];send:Send}){
  const log=useRef<HTMLDivElement>(null);
  useEffect(()=>{if(log.current)log.current.scrollTop=log.current.scrollHeight;},[lines]);
  return <>
    <div className="toolbar result-toolbar"><ResultButton icon="trash" label="Clear All" disabled={!lines.length} onClick={()=>send('clearOutput')}/></div>
    <div className="output-log" role="log" tabIndex={0} ref={log}>
      {lines.map((line,index)=><section key={index}>
        <span>{new Date(line.when).toLocaleTimeString()} · {line.source}</span>
        <pre>{line.sql}</pre>
        <p className={line.failed?'error':'summary'}>{line.result}</p>
      </section>)}
    </div>
  </>;
}
