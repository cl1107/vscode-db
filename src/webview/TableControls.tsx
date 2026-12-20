import {useState} from 'react';
import {cellEditable,rowEditable,safeKeyType,isFilterOperator,type Predicate,type TableData} from '../table-model';
import {ColumnPicker} from './ColumnPicker';
import {ResultIcon} from './ResultButton';
import type {Send} from './ResultTabs';
import './table.css';

export type Snapshot={kind:'page';name:string;data:TableData;writable:boolean;revision:number;limit:number;filters:Predicate[];hasReferences:boolean;sort?:{column:string;descending:boolean}};

export function tableDetail({data,writable,revision,limit}:Snapshot){
  const {columns,rows,offset,hasMore}=data;
  const index=Math.floor(offset/limit);
  const edit=writable?{
    id:String(revision),
    columns:columns.map(c=>({...c,insertable:!c.generated&&safeKeyType(c.typeName)})),
    deletable:rows.map(row=>rowEditable(data,row)),
    cells:rows.map(row=>row.map((value,i)=>cellEditable(data,row,i)?value:false as const))
  }:undefined;
  return {
    kind:'rows' as const,columns,keys:columns.map(c=>c.primaryKey),editable:writable,refreshable:true,edit,
    rows:rows.map(row=>row.map(value=>({value,expand:value!==null&&value.length>180}))),
    offset,hasMore,index,pages:index+(hasMore?2:1),total:offset+rows.length,cutCount:0,elapsedMs:0
  };
}

export function TableControls({snapshot,blocked,send}:{snapshot:Snapshot;blocked:boolean;send:Send}){
  const {data,sort}=snapshot;
  const [open,setOpen]=useState(false);
  const [column,setColumn]=useState('');
  const [op,setOp]=useState<Predicate['op']>('equals');
  const [value,setValue]=useState('');
  const [end,setEnd]=useState('');
  return <>
    <div className="table-query">
      <button disabled={blocked} aria-expanded={open} onClick={()=>setOpen(!open)}>
        <ResultIcon icon="filter"/> WHERE
      </button>
      <label><ResultIcon icon="sort"/> ORDER BY
        <select aria-label="Order by" disabled={blocked} value={sort?.column??''}
          onChange={e=>send('sort',{column:e.target.value||null})}>
          <option value=""> </option>
          {data.columns.map(c=><option key={c.name} value={c.name}>{c.name}</option>)}
        </select>
      </label>
      {sort&&<>
        <button disabled={blocked} onClick={()=>send('sort',{column:sort.column})}>{sort.descending?'DESC':'ASC'}</button>
        <button disabled={blocked} aria-label="Clear sort" onClick={()=>send('sort',{column:null})}>×</button>
      </>}
    </div>
    {open&&<form className="toolbar result-toolbar" onSubmit={e=>{e.preventDefault();if(column)send('filter',{filters:[...snapshot.filters,{column,op,text:value,end}]});}}>
      <ColumnPicker columns={data.columns} value={column} disabled={blocked} onChange={setColumn}/>
      <select aria-label="Filter operator" value={op} onChange={e=>{if(isFilterOperator(e.target.value))setOp(e.target.value);}} disabled={blocked}>
        <option value="equals">Equals</option><option value="gte">At least (≥)</option><option value="lte">At most (≤)</option><option value="between">Between</option><option value="contains">Contains literal text</option><option value="prefix">Starts with literal text</option><option value="null">Is NULL</option><option value="notNull">Is not NULL</option>
      </select>
      {op!=='null'&&op!=='notNull'&&<input aria-label={op==='between'?'From':'Filter value'} value={value} onChange={e=>setValue(e.target.value)} disabled={blocked}/>}
      {op==='between'&&<input aria-label="To" value={end} onChange={e=>setEnd(e.target.value)} disabled={blocked}/>}
      <button disabled={blocked||!column||snapshot.filters.length>=12}>{snapshot.filters.length?'Add AND condition':'Apply filter'}</button>
      <button type="button" disabled={blocked||!snapshot.filters.length} onClick={()=>send('filter',{filters:[]})}>Clear filters</button>
    </form>}
    {snapshot.filters.length>0&&<div className="toolbar result-toolbar" role="group" aria-label="Applied filters">{snapshot.filters.map((f,i)=>{
      const description=f.op==='null'?`${f.column} is NULL`:f.op==='notNull'?`${f.column} is not NULL`:
        `${f.column} ${{equals:'=',gte:'≥',lte:'≤',between:'between',contains:'contains',prefix:'starts with'}[f.op]} ${JSON.stringify(f.text)}${f.op==='between'?' and '+JSON.stringify(f.end):''}`;
      return <button className="filter-chip" key={i} title={description} aria-label={`Remove filter: ${description}`} disabled={blocked}
        onClick={()=>send('filter',{filters:snapshot.filters.filter((_,j)=>j!==i)})}>{description} ×</button>;
    })}</div>}
  </>;
}
