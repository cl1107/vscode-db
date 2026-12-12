import {useEffect,useRef,useState} from 'react';
import {extractors,isExtractor,type Extractor} from '../result-extract';
import type {Send} from './ResultTabs';

let nextRequest=0;
type Props={format:Extractor;change:(format:Extractor)=>void};
export function FormatSelect({format,change}:Props){
  return <select aria-label="Data extractor" value={format} onChange={e=>{
    if(isExtractor(e.target.value))change(e.target.value);
  }}>
    {Object.entries(extractors).map(([key,[label]])=><option key={key} value={key}>{label}</option>)}
  </select>;
}

export function ResultExport({format,change,rows,selection,send,close}:Props&{
  rows:number[];selection:number[];send:Send;close:()=>void
}){
  const [scope,setScope]=useState('page');
  const [header,setHeader]=useState(true);
  const [rowHeader,setRowHeader]=useState(false);
  const [transpose,setTranspose]=useState(false);
  const [preview,setPreview]=useState<{text:string;count:number;error?:string}>();
  const dialog=useRef<HTMLDialogElement>(null);
  const chosen=scope==='selection'?selection:rows;
  useEffect(()=>{
    const el=dialog.current!;
    el.showModal();
    return ()=>el.close();
  },[]);
  useEffect(()=>{
    const request=++nextRequest;
    const receive=({data}:MessageEvent)=>{
      if(data?.kind==='preview'&&data.request===request)setPreview(data);
    };
    window.addEventListener('message',receive);
    setPreview(undefined);
    send('extract',{action:'preview',scope,format,header,rowHeader,transpose,rows:chosen,request});
    return ()=>window.removeEventListener('message',receive);
  },[format,scope,header,rowHeader,transpose,send,chosen.join(',')]);
  function run(action:string){
    send('extract',{action,scope,format,header,rowHeader,transpose,rows:chosen});
    close();
  }
  return <dialog ref={dialog} className="json-dialog export" aria-label="Export Data" onCancel={close}>
    <div className="toolbar json-toolbar">
      <strong>Export Data</strong><FormatSelect format={format} change={change}/>
      <select aria-label="Export scope" value={scope} onChange={e=>setScope(e.target.value)}>
        <option value="page">Visible rows</option>
        <option value="selection" disabled={!selection.length}>Selected rows</option>
        <option value="capture">Captured rows</option>
      </select>
      {['csv','tsv','markdown'].includes(format)&&<>
        <label><input type="checkbox" checked={header} onChange={e=>setHeader(e.target.checked)}/>Column names</label>
        <label><input type="checkbox" checked={rowHeader} onChange={e=>setRowHeader(e.target.checked)}/>Row numbers</label>
        <label><input type="checkbox" checked={transpose} onChange={e=>setTranspose(e.target.checked)}/>Transpose</label>
      </>}
    </div>
    <pre className="json-content">{preview?.error??preview?.text}</pre>
    <div className="toolbar json-toolbar">
      <span>{preview&&!preview.error&&`${preview.count} rows · Preview up to 10 rows`}</span><div className="spacer"/>
      <button onClick={close}>Cancel</button>
      <button disabled={!preview||!!preview.error} onClick={()=>run('copy')}>Copy to Clipboard</button>
      <button disabled={!preview||!!preview.error} className="primary" onClick={()=>run('file')}>Export to File</button>
    </div>
  </dialog>;
}
