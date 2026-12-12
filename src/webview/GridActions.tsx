import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import './grid-actions.css';

type Action={label:string;run:()=>void;disabled?:boolean};

export function GridActions({label,actions,disabled=false}:{label:string;actions:Action[];disabled?:boolean}){
  const [open,setOpen]=useState(false);
  const root=useRef<HTMLDivElement>(null);
  const trigger=useRef<HTMLButtonElement>(null);
  const list=useRef<HTMLDivElement>(null);
  const expanded=open&&!disabled;

  useLayoutEffect(()=>{
    const menu=list.current;
    if(!expanded||!menu)return;
    const position=()=>{
      const anchor=root.current?.getBoundingClientRect();
      if(!anchor)return;
      const maxLeft=document.documentElement.clientWidth-menu.offsetWidth-6;
      const left=Math.max(6,Math.min(anchor.right-menu.offsetWidth,maxLeft));
      menu.style.left=`${left-anchor.left}px`;
    };
    position();
    window.addEventListener('resize',position);
    return ()=>window.removeEventListener('resize',position);
  },[expanded]);

  useEffect(()=>{
    if(!expanded)return;
    const outside=(event:PointerEvent)=>{
      if(event.target instanceof Node&&!root.current?.contains(event.target))setOpen(false);
    };
    document.addEventListener('pointerdown',outside);
    return ()=>document.removeEventListener('pointerdown',outside);
  },[expanded]);

  return <div className="grid-actions" ref={root} onBlur={event=>{
    if(!event.currentTarget.contains(event.relatedTarget))setOpen(false);
  }} onKeyDown={event=>{
    if(event.key!=='Escape'||!expanded)return;
    event.stopPropagation();
    setOpen(false);
    trigger.current?.focus();
  }}>
    <button type="button" ref={trigger} aria-expanded={expanded} disabled={disabled}
      onClick={()=>setOpen(!expanded)}>{label} <span aria-hidden="true">▾</span></button>
    {expanded&&<div className="grid-actions-list" ref={list} role="group" aria-label={label}>
      {actions.map(action=><button type="button" key={action.label} disabled={action.disabled} onClick={()=>{
        setOpen(false);
        trigger.current?.focus();
        action.run();
      }}>{action.label}</button>)}
    </div>}
  </div>;
}
