import {Fragment,useEffect,useLayoutEffect,useRef,useState,type KeyboardEvent} from 'react';
import type {AggregationStats,CopyFormat} from '../grid-copy';
import './copy-menu.css';

export type MenuAction={label:string;shortcut?:string;run:()=>void};
type Submenu={label:string;items:MenuAction[]};
export type MenuEntry=MenuAction|Submenu;
export type CopyMenuProps={
  x:number;
  y:number;
  rowCount:number;
  cellCount:number;
  columnName?:string;
  stats?:AggregationStats;
  defaultFormat?:CopyFormat;
  groups?:MenuEntry[][];
  onCopy:(format:CopyFormat)=>void;
  onCopyText:(text:string,label:string)=>void;
  onClose:()=>void;
};

const isMac=typeof navigator!=='undefined'&&/Mac|iPhone|iPad/i.test(navigator.platform);
const copyShortcut=isMac?'⌘C':'Ctrl+C';

export function CopyMenu({x,y,rowCount,cellCount,columnName,stats,groups=[],defaultFormat,onCopy,onCopyText,onClose}:CopyMenuProps){
  const menuRef=useRef<HTMLDivElement>(null);
  const [sub,setSub]=useState<string>();
  const keyboardOpen=useRef(false);
  const copy=(label:string,format:CopyFormat,shortcut?:string):MenuAction=>({label,shortcut,run:()=>onCopy(format)});
  const formats=[
    copy('TSV','tsv'),copy('CSV','csv'),copy('One-Row','oneRow'),
    copy('Entire Rows as TSV','rowsTsv'),copy('Entire Rows as CSV','rowsCsv'),
    copy('JSON','json'),copy('Markdown','markdown'),
  ];
  const sql=[copy('INSERT','insert'),copy('UPDATE','update'),copy('DELETE','delete'),copy('WHERE','where')];
  const clipboard:MenuEntry[]=[
    copy('Copy',defaultFormat??'tsv',copyShortcut),copy('Copy with Header','tsvHeader'),
    {label:'Copy as',items:formats},{label:'Copy as SQL',items:sql}
  ];
  if(columnName!==undefined){
    clipboard.push({label:'Copy Column Name',run:()=>onCopyText(columnName,'Column Name')});
  }
  if(stats&&cellCount>1){
    const values:MenuAction[]=[];
    const lines:string[]=[];
    function add(label:string,value:number|null){
      if(value===null)return;
      lines.push(`${label}: ${value}`);
      values.push({label,shortcut:String(value),run:()=>onCopyText(String(value),label)});
    }
    add('Count',stats.count);
    add('Non-Null',stats.nonNull);
    add('Sum',stats.sum);
    add('Average',stats.avg);
    add('Min',stats.min);
    add('Max',stats.max);
    values.push({label:'Copy All Stats',run:()=>onCopyText(lines.join('\n'),'Aggregation Summary')});
    clipboard.push({label:'Copy Statistics',items:values});
  }

  useLayoutEffect(()=>{
    const menu=menuRef.current!;
    const place=(el:HTMLElement,left:number,top:number)=>{
      el.style.left=Math.max(4,Math.min(left,innerWidth-el.offsetWidth-4))+'px';
      el.style.top=Math.max(4,Math.min(top,innerHeight-el.offsetHeight-4))+'px';
    };
    place(menu,x,y);
    const child=menu.querySelector<HTMLElement>('.db-ctx-sub');
    if(!child)return;
    const parent=child.parentElement!.getBoundingClientRect();
    const left=parent.right+child.offsetWidth>innerWidth-4?parent.left-child.offsetWidth:parent.right;
    place(child,left,parent.top);
    if(keyboardOpen.current)child.querySelector('button')?.focus({preventScroll:true});
    keyboardOpen.current=false;
  },[x,y,sub,groups]);

  useLayoutEffect(()=>{
    menuRef.current?.focus({preventScroll:true});
  },[]);
  useEffect(()=>{
    const outside=(event:Event)=>{
      if(!menuRef.current?.contains(event.target as Node))onClose();
      else if(event.type==='scroll'&&event.target===menuRef.current)setSub(undefined);
    };
    window.addEventListener('mousedown',outside,true);
    window.addEventListener('scroll',outside,true);
    window.addEventListener('blur',onClose);
    window.addEventListener('resize',onClose);
    return ()=>{
      window.removeEventListener('mousedown',outside,true);
      window.removeEventListener('scroll',outside,true);
      window.removeEventListener('blur',onClose);
      window.removeEventListener('resize',onClose);
    };
  },[onClose]);

  function navigate(e:KeyboardEvent<HTMLDivElement>){
    const target=e.target;
    if(!(target instanceof HTMLElement))return;
    const menu=target.closest('[role=menu]');
    if(!menu)return;
    const buttons=Array.from(menu.querySelectorAll<HTMLButtonElement>(':scope > button, :scope > .db-ctx-sub-wrap > button'));
    const index=buttons.findIndex(button=>button===target);
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='c'){
      onClose();
      onCopy(e.shiftKey?'insert':defaultFormat??'tsv');
    }else if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      if(menu===menuRef.current)setSub(undefined);
      const step=e.key==='ArrowDown'?1:-1;
      const start=index<0&&step<0?0:index;
      buttons[(start+step+buttons.length)%buttons.length]?.focus();
    }else if(e.key==='ArrowRight'&&target.dataset.sub){
      if(sub===target.dataset.sub)target.nextElementSibling?.querySelector('button')?.focus();
      else{
        keyboardOpen.current=true;
        setSub(target.dataset.sub);
      }
    }else if(e.key==='Escape'||e.key==='ArrowLeft'){
      if(sub){
        menuRef.current?.querySelector<HTMLButtonElement>('[aria-expanded=true]')?.focus();
        setSub(undefined);
      }else onClose();
    }else if(e.key==='Tab')onClose();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  function action({label,shortcut,run}:MenuAction,nested=false){
    return <button key={label} type="button" role="menuitem" className="db-ctx-item"
      onMouseEnter={()=>{if(!nested)setSub(undefined);}} onClick={()=>{onClose();run();}}>
      <span>{label}</span>{shortcut&&<span className="db-ctx-key">{shortcut}</span>}
    </button>;
  }
  function entry(item:MenuEntry){
    if('run' in item)return action(item);
    const {label,items}=item;
    const open=sub===label;
    return <div key={label} className="db-ctx-sub-wrap" onMouseEnter={()=>setSub(label)}>
      <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={open} data-sub={label}
        className="db-ctx-item" onClick={e=>{keyboardOpen.current=e.detail===0;setSub(label);}}>
        <span>{label}</span><span className="db-ctx-arrow">▸</span>
      </button>
      {open&&<div className="db-ctx-menu db-ctx-sub" role="menu" aria-label={label}>
        {items.map(item=>action(item,true))}
      </div>}
    </div>;
  }
  return <div ref={menuRef} className="db-ctx-menu" role="menu" tabIndex={-1} aria-label="Grid actions"
    onKeyDown={navigate} onContextMenu={e=>e.preventDefault()}>
    <div className="db-ctx-header">{rowCount} {rowCount===1?'row':'rows'} · {cellCount} {cellCount===1?'cell':'cells'}</div>
    {clipboard.map(entry)}
    {groups.filter(group=>group.length).map(group=><Fragment key={group[0].label}>
      <div className="db-ctx-sep"/>{group.map(entry)}
    </Fragment>)}
  </div>;
}
