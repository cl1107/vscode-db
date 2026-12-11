import {useEffect,useMemo,useRef,useState} from 'react';
import {formatJsonPreview} from './json-preview';

type Props={label:string;value:string|null;cut?:number;onClose:()=>void};

export function ResultValue({label,value,cut,onClose}:Props){
  const lines=useMemo(()=>value!==null&&cut===undefined?formatJsonPreview(value):undefined,[value,cut]);
  if(lines&&value!==null)return <JsonDialog label={label} value={value} lines={lines} onClose={onClose}/>;
  return <section className="cell-detail" aria-label="Result value">
    <div className="toolbar"><strong>{label}</strong><div className="spacer"/><button type="button" onClick={onClose}>Close value</button></div>
    {cut!==undefined&&<p className="notice">Captured prefix only. Original length: {cut.toLocaleString()} UTF-16 units.</p>}
    <pre>{value===null?'NULL':value}</pre>
  </section>;
}

function JsonDialog({label,value,lines,onClose}:Omit<Props,'cut'|'value'>&{value:string;lines:NonNullable<ReturnType<typeof formatJsonPreview>>}){
  const [original,setOriginal]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const element=dialog.current;
    element?.showModal();
    return ()=>element?.close();
  },[]);
  const highlight=lines.reduce((count,line)=>count+line.length,0)<=12_000;
  let content:React.ReactNode=value;
  if(!original&&highlight){
    content=lines.map((line,index)=><span className="json-line" key={index}>
      <span className="json-code">{line.map(({text,kind},token)=>
        kind?<span key={token} className={`json-${kind}`}>{text}</span>:text
      )}{index<lines.length-1?'\n':''}</span>
    </span>);
  }else if(!original){
    content=lines.map(line=>line.map(token=>token.text).join('')).join('\n');
  }
  return <dialog ref={dialog} className="json-dialog" aria-label={`JSON value for ${label}`}
    onCancel={event=>{event.preventDefault();onClose();}}>
    <div className="toolbar json-toolbar">
      <strong title={label}>{label}</strong>
      <div className="spacer"/>
      <button type="button" aria-pressed={original} onClick={()=>setOriginal(current=>!current)}>Show original</button>
      <button type="button" autoFocus onClick={onClose}>Close value</button>
    </div>
    <pre key={original?'original':'formatted'} className="json-content" tabIndex={0} aria-label={original?'Original JSON':'Formatted JSON'}>
      {content}
    </pre>
  </dialog>;
}
