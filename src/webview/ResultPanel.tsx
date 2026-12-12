import {useState} from 'react';
import type {AggregationStats} from '../grid-copy';
import {ResultButton} from './ResultButton';
import {formatJsonPreview,looksLikeJson} from './json-preview';
import {ValueEditor} from './ResultEditors';

export type Panel='Record'|'Value'|'Aggregates';
const panels:Panel[]=['Record','Value','Aggregates'];
type Field={name:string;typeName:string};
type Props={
  panel:Panel;change:(panel:Panel|undefined)=>void;columns:Field[];
  row?:number;column?:number;values:(string|null)[];full?:string|null;cut?:number;
  stats?:AggregationStats;editable:(column:number)=>boolean;apply:(index:number,value:string|null)=>void;
  open:(index:number)=>void;bottom:boolean;move:()=>void;copy:(text:string,label:string)=>void;
};

type EditorProps={field:Field;value:string|null;editable:boolean;commit:(text:string|null)=>void;open:()=>void};

function RecordField({field,value,editable,commit,open}:EditorProps){
  const [text,setText]=useState(value??'');
  const multiline=/[\r\n]/.test(text);
  return <div className="record">
    <label title={field.typeName}>{field.name}<small>{field.typeName}</small></label>
    <textarea rows={multiline?3:1} aria-label={field.name} readOnly={!editable} value={text}
      placeholder={value===null?'⟨null⟩':''} spellCheck={false} wrap="off"
      onChange={e=>setText(e.target.value)}
      onBlur={()=>{if(editable&&text!==(value??''))commit(text);}}
      onKeyDown={e=>{
        if(e.nativeEvent.isComposing)return;
        if(e.key==='Escape')setText(value??'');
        if(e.key==='Enter'&&!multiline&&!e.shiftKey){e.preventDefault();e.currentTarget.blur();}
      }}/>
    <button title="Open captured value" onClick={open}>↗</button>
  </div>;
}

function formatted(value:string){
  return formatJsonPreview(value)?.map(line=>line.map(t=>t.text).join('')).join('\n')??value;
}
function ValueField({field,value,editable,commit,open}:EditorProps){
  const required=/^jsonb?$/i.test(field.typeName);
  const json=required||looksLikeJson(value);
  const [initial]=useState(()=>json?formatted(value??''):value??'');
  const [text,setText]=useState(initial);
  const [expanded,setExpanded]=useState(false);
  const dirty=text!==initial;
  let error='';
  if(json&&(dirty||value!==null)){
    try{JSON.parse(text);}catch(e){error=String(e);}
  }
  const canApply=editable&&dirty&&!error;
  return <div className="value-field">
    <textarea aria-label={'Value of '+field.name} spellCheck={false} readOnly={!editable} value={text}
      placeholder={value===null?'⟨null⟩':''} onChange={e=>setText(e.target.value)} onKeyDown={e=>{
        if((e.metaKey||e.ctrlKey)&&e.key==='Enter'){
          e.preventDefault();e.stopPropagation();
          if(canApply)commit(text);
        }
        if(e.key==='Escape')setText(initial);
      }}/>
    {error&&<p className="error">{error}</p>}
    <div className="toolbar">
      {json&&<button disabled={!!error} onClick={()=>setText(formatted(text))}>Reformat</button>}
      <button onClick={()=>editable?setExpanded(true):open()}>Open in Window</button>
      {editable&&<>
        <button disabled={!canApply} onClick={()=>commit(text)}>Apply</button>
        <button onClick={()=>commit(null)}>Set NULL</button>
      </>}
    </div>
    {expanded&&<ValueEditor label={'Value of '+field.name} json={json} required={required} value={text}
      onCancel={()=>setExpanded(false)} onApply={v=>{setExpanded(false);commit(v);}}/>}
  </div>;
}

export function ResultPanel({panel,change,columns,row,column,values,full,cut,stats,editable,apply,open,bottom,move,copy}:Props){
  const metrics=stats&&{Count:stats.count,'Non-null':stats.nonNull,Numeric:stats.numericCount,Sum:stats.sum,Mean:stats.avg,Min:stats.min,Max:stats.max};
  const props=(index:number)=>({
    field:columns[index],value:values[index],editable:editable(index),
    commit:(value:string|null)=>apply(index,value),open:()=>open(index)
  });
  return <aside aria-label="Value panel">
    <div className="toolbar">
      {panels.map(key=><button key={key} aria-pressed={panel===key} onClick={()=>change(key)}>{key}</button>)}
      <div className="spacer"/>
      <ResultButton icon={bottom?'panel':'bottom'} label={bottom?'Move to Right':'Move to Bottom'} onClick={move}/>
      <ResultButton icon="close" label="Hide" onClick={()=>change(undefined)}/>
    </div>
    {column===undefined?<p className="empty-grid">Select a cell</p>:<>
      {panel==='Record'&&columns.map((_,i)=><RecordField key={JSON.stringify([row,i,values[i]])} {...props(i)}/>)}
      {panel==='Value'&&<>
        {cut!==undefined&&<p className="notice">Captured prefix of {cut} characters</p>}
        {full!==undefined&&<ValueField key={JSON.stringify([row,column,full])} {...props(column)}
          editable={cut===undefined&&editable(column)} value={full}/>}
      </>}
      {panel==='Aggregates'&&metrics&&Object.entries(metrics).map(([key,value])=>
        <div className="record" key={key}><label>{key}</label><button disabled={value===null}
          title="Copy value" onClick={()=>copy(String(value),key)}>{value??'—'}</button></div>)}
    </>}
  </aside>;
}
