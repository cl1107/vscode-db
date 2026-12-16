import {useEffect,useRef,useState} from 'react';
import {formatJsonPreview} from './json-preview';

type Props={
  label:string;
  value:string|null;
  onApply:(value:string|null)=>void;
  onCancel:()=>void;
};

export function InlineEditor({label,value,onApply,onCancel,onFinish,onBlur}:Props&{onFinish:(step:number)=>void;onBlur:()=>void}){
  const input=useRef<HTMLTextAreaElement>(null);
  const previous=useRef(value??'');
  useEffect(()=>{input.current?.select();},[]);
  return <div className="edit-cell" onClick={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()}
    onContextMenu={e=>e.stopPropagation()} onBlur={e=>{
      if(!e.currentTarget.contains(e.relatedTarget))onBlur();
    }} onKeyDown={e=>{
      if((e.ctrlKey||e.metaKey)&&e.key==='Enter')return;
      e.stopPropagation();
      if(e.nativeEvent.isComposing)return;
      if(e.key==='Escape'){e.preventDefault();onCancel();}
      if(e.key==='Tab'||(e.key==='Enter'&&!e.shiftKey)){
        e.preventDefault();
        onFinish(e.key==='Tab'?(e.shiftKey?-1:1):0);
      }
    }}>
    <textarea ref={input} autoFocus className="edit-input" rows={1} wrap="off" aria-label={label}
      placeholder={value===null?'NULL':''} value={value??''}
      onChange={e=>onApply(e.currentTarget.value)}/>
    <label className="edit-null" title="Set SQL NULL" onMouseDown={e=>e.preventDefault()}>
      <input type="checkbox" aria-label="Set SQL NULL" checked={value===null} onChange={e=>{
        if(value!==null)previous.current=value;
        onApply(e.target.checked?null:previous.current);
        input.current?.focus();
      }}/><span>NULL</span>
    </label>
  </div>;
}

function formatted(value:string){
  return formatJsonPreview(value)?.map(line=>line.map(token=>token.text).join('')).join('\n')??value;
}

export function ValueEditor({label,value,onApply,onCancel,json,required}:Props&{json:boolean;required:boolean}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [asJson,setAsJson]=useState(json);
  const [text,setText]=useState(value??'');
  const [isNull,setNull]=useState(value===null);
  useEffect(()=>{
    const element=dialog.current;
    element?.showModal();
    return ()=>element?.close();
  },[]);
  let error='';
  if(asJson&&!isNull){
    try{JSON.parse(text);}catch(reason){error=String(reason);}
  }
  if(!isNull&&text.length>65536)error='The value exceeds 65,536 UTF-16 units.';
  function apply(){
    if(!error)onApply(isNull?null:text);
  }
  return <dialog ref={dialog} className="json-dialog" aria-label={label}
    onCancel={event=>{event.preventDefault();onCancel();}}
    onKeyDown={event=>{
      if(!event.nativeEvent.isComposing&&(event.metaKey||event.ctrlKey)&&event.key==='Enter'){event.preventDefault();apply();}
    }}>
    <div className="toolbar json-toolbar">
      <strong title={label}>{label}</strong>
      <button disabled={required} aria-pressed={asJson} onClick={()=>setAsJson(!asJson)}>JSON</button>
      {asJson&&<button disabled={!!error||isNull} onClick={()=>setText(formatted(text))}>Format</button>}
      <button onClick={()=>{setText(value??'');setNull(value===null);}}>Reset</button>
      <label className="edit-null"><input type="checkbox" checked={isNull} onChange={e=>setNull(e.target.checked)}/>SQL NULL</label>
      <div className="spacer"/>
      <button onClick={onCancel}>Cancel</button>
      <button className="primary" disabled={!!error} onClick={apply}>Apply</button>
    </div>
    <textarea className="json-content value-input" aria-label={asJson?'Edit JSON':'Edit value'} autoFocus
      spellCheck={false} value={text} placeholder={isNull?'NULL':''} aria-invalid={!!error}
      onChange={e=>{setText(e.target.value);setNull(false);}}/>
    {error&&<p role="alert" className="error">{error}</p>}
  </dialog>;
}
