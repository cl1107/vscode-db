import {useState} from 'react';
import {Popup} from './ResultTabs';
import {ResultButton} from './ResultButton';

type Value=string|null;
export type FilterMap=Map<number,Set<Value>>;
export const emptySearch={query:'',matchCase:false,words:false,regex:false,filterRows:false};
type Search=typeof emptySearch;

export function findCells(rows:{value:Value}[][],indices:number[],search:Search){
  const hits:{row:number;column:number}[]=[];
  const keys=new Set<string>();
  const matched=new Set<number>();
  if(!search.query)return {hits,keys,matched,invalid:false};
  const pattern=search.regex?search.query:search.query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const word='[\\p{L}\\p{N}_]';
  let regex:RegExp;
  try{
    const source=search.words?`(?<!${word})(?:${pattern})(?!${word})`:pattern;
    regex=new RegExp(source,search.matchCase?'u':'iu');
  }catch{return {hits,keys,matched,invalid:true};}
  for(const row of indices){
    rows[row].forEach(({value},column)=>{
      if(!regex.test(value??'NULL'))return;
      matched.add(row);
      keys.add(`${row}:${column}`);
      hits.push({row,column});
    });
  }
  return {hits,keys,matched,invalid:false};
}

export function SearchBar({search,change,count,invalid,index,move,close}:{
  search:Search;change:(value:Search)=>void;count:number;invalid:boolean;index:number;move:(step:number)=>void;close:()=>void
}){
  const toggle=(key:'matchCase'|'words'|'regex')=>change({...search,[key]:!search[key]});
  return <div className="toolbar search" role="search" onKeyDown={e=>{
    if(e.key==='Escape')close();
    if(e.key==='Enter'||e.key==='F3'){e.preventDefault();move(e.shiftKey?-1:1);}
    if(e.altKey){
      if(e.code==='KeyC')toggle('matchCase');
      if(e.code==='KeyW')toggle('words');
      if(e.code==='KeyX')toggle('regex');
    }
  }}>
    <input type="search" autoFocus aria-label="Search in results" placeholder="Search in results"
      value={search.query} aria-invalid={invalid} onChange={e=>change({...search,query:e.target.value})}/>
    <button title="Match Case" aria-pressed={search.matchCase} onClick={()=>toggle('matchCase')}>Aa</button>
    <button title="Words" aria-pressed={search.words} onClick={()=>toggle('words')}>|ab|</button>
    <button title="Regex" aria-pressed={search.regex} onClick={()=>toggle('regex')}>.*</button>
    <span aria-live="polite">{invalid?'Bad regex':search.query&&`${count?index+1:0}/${count}`}</span>
    <button title="Previous Occurrence" disabled={!count} onClick={()=>move(-1)}>↑</button>
    <button title="Next Occurrence" disabled={!count} onClick={()=>move(1)}>↓</button>
    <label><input type="checkbox" checked={search.filterRows} onChange={e=>change({...search,filterRows:e.target.checked})}/>Filter rows</label>
    <ResultButton icon="close" label="Close search" onClick={close}/>
  </div>;
}

export function ColumnFilter({column,name,values,filters,change,close,x,y}:{
  column:number;name:string;values:Value[];filters:FilterMap;change:(next:FilterMap)=>void;close:()=>void;x:number;y:number
}){
  const [query,setQuery]=useState('');
  const counts=new Map<Value,number>();
  for(const value of values)counts.set(value,(counts.get(value)??0)+1);
  const entries=[...counts].filter(([v])=>(v??'NULL').toLowerCase().includes(query.toLowerCase()));
  function apply(set:Set<Value>){
    const next=new Map(filters);
    if(set.size)next.set(column,set);
    else next.delete(column);
    change(next);
  }
  return <Popup x={x} y={y} close={close}>
    <input autoFocus type="search" placeholder={'Values of '+name} aria-label="Search values" value={query} onChange={e=>setQuery(e.target.value)}/>
    <div className="filter-list">
      {entries.map(([v,n])=><label key={JSON.stringify(v)}>
        <input type="checkbox" checked={filters.get(column)?.has(v)??false} onChange={e=>{
          const set=new Set(filters.get(column));
          if(e.target.checked)set.add(v);
          else set.delete(v);
          apply(set);
        }}/>
        <span title={v??'NULL'}>{v===null?'⟨null⟩':v||'⟨empty⟩'}</span><small>{n}</small>
      </label>)}
      {!entries.length&&<p>No matching values</p>}
    </div>
    <button disabled={!filters.has(column)} onClick={()=>apply(new Set())}>Clear Filter</button>
    <button onClick={()=>{change(new Map());close();}}>Clear All Local Filters</button>
  </Popup>;
}
