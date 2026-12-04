import {useEffect,useId,useMemo,useRef,useState,type KeyboardEvent} from 'react';
import {filterColumns,type TableColumn} from '../table-model';

type ColumnPickerProps={
  columns:readonly TableColumn[];
  value:string;
  disabled?:boolean;
  onChange:(column:string)=>void;
};

export function ColumnPicker({columns,value,disabled,onChange}:ColumnPickerProps){
  const listId=useId();
  const [open,setOpen]=useState(false);
  const [query,setQuery]=useState(value);
  const [editing,setEditing]=useState(false);
  const [activeIndex,setActiveIndex]=useState(0);
  const rootRef=useRef<HTMLDivElement>(null);
  const inputRef=useRef<HTMLInputElement>(null);
  const listRef=useRef<HTMLUListElement>(null);

  useEffect(()=>{
    if(!editing)setQuery(value);
  },[value,editing]);

  useEffect(()=>{
    if(disabled&&open){setOpen(false);setEditing(false);setQuery(value);}
  },[disabled,open,value]);

  const filtered=useMemo(
    ()=>editing?filterColumns(columns,query):[...columns],
    [columns,query,editing]
  );

  useEffect(()=>{
    if(activeIndex>=filtered.length)setActiveIndex(0);
  },[filtered.length,activeIndex]);

  useEffect(()=>{
    if(!open)return;
    const onPointerDown=(e:MouseEvent)=>{
      if(rootRef.current&&!rootRef.current.contains(e.target as Node)){
        setOpen(false);
        setEditing(false);
        setQuery(value);
      }
    };
    document.addEventListener('mousedown',onPointerDown);
    return ()=>document.removeEventListener('mousedown',onPointerDown);
  },[open,value]);

  useEffect(()=>{
    if(!open||!listRef.current)return;
    const activeEl=listRef.current.children[activeIndex];
    if(activeEl instanceof HTMLElement)activeEl.scrollIntoView({block:'nearest'});
  },[open,activeIndex]);

  const openMenu=()=>{
    if(disabled)return;
    const currentIdx=value?columns.findIndex(c=>c.name===value):-1;
    setActiveIndex(currentIdx>=0?currentIdx:0);
    setOpen(true);
  };

  const pick=(name:string)=>{
    onChange(name);
    setQuery(name);
    setEditing(false);
    setOpen(false);
  };

  const handleKeyDown=(e:KeyboardEvent<HTMLInputElement>)=>{
    if(e.key==='ArrowDown'){
      e.preventDefault();
      if(!open){openMenu();return;}
      if(filtered.length)setActiveIndex(i=>(i+1)%filtered.length);
    }else if(e.key==='ArrowUp'){
      e.preventDefault();
      if(!open){openMenu();return;}
      if(filtered.length)setActiveIndex(i=>(i-1+filtered.length)%filtered.length);
    }else if(e.key==='Enter'){
      if(open&&filtered.length>0){
        e.preventDefault();
        const chosen=filtered[Math.min(activeIndex,filtered.length-1)];
        if(chosen)pick(chosen.name);
      }
    }else if(e.key==='Escape'){
      if(open){
        e.preventDefault();
        setOpen(false);
        setEditing(false);
        setQuery(value);
      }
    }else if(e.key==='Tab'){
      setOpen(false);
      setEditing(false);
      setQuery(value);
    }
  };

  const activeOptionId=open&&filtered[activeIndex]?`${listId}-opt-${activeIndex}`:undefined;

  return <div className="col-picker" ref={rootRef}>
    <div className="col-picker-control">
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label="Filter column"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeOptionId}
        placeholder="Filter column…"
        value={query}
        disabled={disabled}
        onFocus={openMenu}
        onClick={openMenu}
        onChange={e=>{
          const next=e.target.value;
          setQuery(next);
          setEditing(true);
          setOpen(true);
          setActiveIndex(0);
          const trimmed=next.trim();
          if(!trimmed){onChange('');return;}
          const exact=columns.find(c=>c.name.toLowerCase()===trimmed.toLowerCase());
          onChange(exact?exact.name:'');
        }}
        onKeyDown={handleKeyDown}
      />
      {query&&!disabled&&<button
        type="button"
        className="col-picker-clear"
        aria-label="Clear filter column"
        tabIndex={-1}
        onMouseDown={e=>e.preventDefault()}
        onClick={()=>{
          onChange('');
          setQuery('');
          setEditing(false);
          setActiveIndex(0);
          setOpen(true);
          inputRef.current?.focus();
        }}
      >×</button>}
    </div>
    {open&&<ul id={listId} ref={listRef} className="col-picker-list" role="listbox" aria-label="Columns">
      {filtered.length?filtered.map((c,i)=><li
        key={c.name}
        id={`${listId}-opt-${i}`}
        role="option"
        aria-selected={c.name===value}
        data-active={i===activeIndex||undefined}
        onMouseDown={e=>{e.preventDefault();pick(c.name);}}
        onMouseEnter={()=>setActiveIndex(i)}
      >
        <span className="col-picker-name">{c.name}</span>
        <span className="col-picker-meta">{c.typeName}{c.primaryKey?' · PK':''}</span>
      </li>):<li className="col-picker-empty" role="presentation">No matching columns</li>}
    </ul>}
  </div>;
}
