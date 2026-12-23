import {useCallback,useEffect,useMemo,useRef,useState,type KeyboardEvent,type MouseEvent as ReactMouseEvent} from 'react';
import {createRoot} from 'react-dom/client';
import {computeAggregation,type CopyFormat} from '../grid-copy';
import {CopyMenu,type MenuAction,type MenuEntry} from './CopyMenu';
import {ResultTabs,Output,type ResultTab,type OutputLine} from './ResultTabs';
import {SearchBar,ColumnFilter,emptySearch,findCells,type FilterMap} from './ResultSearch';
import {ResultPanel,type Panel} from './ResultPanel';
import {FormatSelect,ResultExport} from './ResultExport';
import type {Extractor} from '../result-extract';
import './grid-actions.css';
import {ResultValue} from './ResultValue';
import {looksLikeJson} from './json-preview';
import {InlineEditor,ValueEditor} from './ResultEditors';
import {ResultButton,ResultIcon} from './ResultButton';
import {ResultChart} from './ResultChart';
import {TableControls,tableDetail,type Snapshot} from './TableControls';
import {GridActions} from './GridActions';
import './results.css';

declare function acquireVsCodeApi():{postMessage(message:unknown):void};
const vscode=acquireVsCodeApi();
type Run={id:string;when:number;source:string;pinned:boolean};
type Detail={kind:'error';message:string}|{kind:'affected';count:number;elapsedMs:number}|{
  kind:'rows';columns:{name:string;typeName:string}[];rows:{value:string|null;expand:boolean}[][];
  hasMore:boolean;offset:number;index:number;pages:number;total:number;cutCount:number;elapsedMs:number;
  keys?:boolean[];editable?:boolean;refreshable?:boolean;edit?:EditSession
};
type State={
  kind:'state';pageSize?:number;documents:{label:string;runId:string;source:string;editId?:string}[];
  runs:Run[];busy:boolean;runId?:string;statement?:number;detail?:Detail;
  tabs?:ResultTab[];output?:OutputLine[];canOpen?:boolean
};
type Metadata={kind:'metadata';updatesOnly?:boolean;runId:string;statement:number;keys?:boolean[];reason?:string};
type Cell={kind:'cell';label:string;value:string|null;cut?:number;runId:string;statement:number};
type Inspection=Omit<Cell,'kind'>&{kind:'inspect';row:number;column:number};
type GridSelection={rows:number[];columns:number[];anchor:{row:number;column:number};focus:{row:number;column:number}};
type MenuState={x:number;y:number;rowHeader:boolean};
type EditSession={id:string;reasons?:(string|null)[];cells:(string|null|false)[][];columns:{typeName:string;primaryKey:boolean;insertable:boolean;resultKey?:'key'|'original';generated?:boolean}[];deletable:boolean[]};
type Action={kind:'cell';row:number;column:number;expanded?:boolean;commit?:string|null}|{kind:'add'}|{kind:'delete';rows:number[]};
type Active={row:number;column:number;initial?:string|null;dialog:boolean};
type DraftChange={row:number;column:number;value:string|null};
type DraftEdit={changes:DraftChange[];deleted:number[];added:number[]};
const emptyDraft:DraftEdit={changes:[],deleted:[],added:[]};
const ROW_HEIGHT=24;
const VIRTUAL_THRESHOLD=60;
const VIRTUAL_OVERSCAN=12;
const numericTypePattern=/^(?:u?int|tinyint|smallint|bigint|float|double|real|decimal|numeric|number|serial)/i;

function range(a:number,b:number):number[] {
  const lo=Math.min(a,b),hi=Math.max(a,b);
  const out:number[]=[];
  for(let i=lo;i<=hi;i++)out.push(i);
  return out;
}

function Results({tableMode}:{tableMode:boolean}){
  const [table,setTable]=useState<Snapshot>();
  const [state,setState]=useState<State>({kind:'state',documents:[],runs:[],busy:false});
  const [metadata,setMetadata]=useState<Metadata>();
  const [inspection,setInspection]=useState<Inspection>();
  const [cell,setCell]=useState<Cell>();
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [selection,setSelection]=useState<GridSelection>();
  const [menu,setMenu]=useState<MenuState>();
  const [drafts,setDrafts]=useState(new Map<string,DraftEdit>());
  const grid=useRef<HTMLElement>(null);

  useEffect(()=>{
    const receive=(event:MessageEvent<Snapshot|{kind:'loading'|'cancelled'|'unchanged'}|State|Cell|Inspection|Metadata|{kind:'error'|'copied';message:string}>)=>{
      const data=event.data;
      if(!data||typeof data!=='object')return;
      if(data.kind==='page'){
        setTable(data);
        setState({kind:'state',documents:[],runs:[],busy:false,runId:data.name,statement:0,
          pageSize:data.limit,detail:tableDetail(data)});
        setDrafts(new Map());
        setError('');setNotice('');setCell(undefined);
      }
      if(tableMode&&(data.kind==='loading'||data.kind==='cancelled'||data.kind==='unchanged'||data.kind==='error')){
        setState(previous=>({...previous,busy:data.kind==='loading'}));
        if(data.kind==='unchanged')setDrafts(new Map());
      }
      if(data.kind==='state'){
        setDrafts(previous=>{
          const next=new Map<string,DraftEdit>();
          for(const {editId} of data.documents){
            if(editId)next.set(editId,previous.get(editId)??emptyDraft);
          }
          return next;
        });
        setNotice('');
        setSelection(undefined);
        setActive(undefined);
        setInspection(undefined);
        setState(data);setCell(undefined);setError('');setMenu(undefined);
      }
      if(data.kind==='metadata')setMetadata(data);
      if(data.kind==='inspect')setInspection(data);
      if(data.kind==='cell')setCell(data);
      if(data.kind==='error'){
        const action=pending.current;
        if(action?.kind==='cell')vscode.postMessage({kind:'cell',runId:action.runId,statement:action.statement,
          row:action.offset+action.row,column:action.column});
        pending.current=undefined;
        setError(data.message);
      }
      if(data.kind==='copied')setNotice(data.message);
    };
    window.addEventListener('message',receive);
    vscode.postMessage({kind:'ready'});
    return ()=>window.removeEventListener('message',receive);
  },[]);

  useEffect(()=>{
    if(!notice)return;
    const timer=window.setTimeout(()=>setNotice(''),3000);
    return ()=>window.clearTimeout(timer);
  },[notice]);

  const {runs,runId,statement,detail,busy}=state;
  const selected=runs.find(x=>x.id===runId);
  const send=useCallback((kind:string,payload:Record<string,unknown>={})=>{
    setError('');setNotice('');setCell(undefined);
    if(table){
      const revision=table.revision;
      if(kind==='csvAll'||kind==='reference')setState(previous=>({...previous,busy:true}));
      if(kind==='refresh')vscode.postMessage({kind:'page',direction:'refresh',revision});
      else if(kind==='page'&&payload.size)vscode.postMessage({kind:'limit',value:payload.size,revision});
      else vscode.postMessage({kind,revision,...payload});
      return;
    }
    vscode.postMessage({kind,runId,statement,...payload});
  },[runId,statement,table]);

  const rowsDetail=detail?.kind==='rows'?detail:undefined;
  const edit=rowsDetail?.edit;
  const matching=metadata?.runId===runId&&metadata?.statement===statement?metadata:undefined;
  const keys=rowsDetail?.keys??matching?.keys;
  useEffect(()=>{
    if(rowsDetail?.refreshable&&!rowsDetail.keys&&!busy){
      vscode.postMessage({kind:'metadata',runId,statement});
    }
  },[runId,statement,rowsDetail?.refreshable,busy,!!rowsDetail?.keys]);
  const currentDraft=edit?drafts.get(edit.id):undefined;
  const draft=currentDraft??emptyDraft;
  const draftChanges=draft.changes;
  const pageLength=rowsDetail?.rows.length??0;
  const deletedRowSet=useMemo(()=>new Set(draft.deleted),[draft.deleted]);
  const changedRows=useMemo(()=>new Set([...draftChanges.map(change=>change.row),...draft.deleted,...draft.added]),[draftChanges,draft.deleted,draft.added]);
  const editing=changedRows.size>0;
  const stagedByCell=useMemo(()=>new Map(draftChanges.map(change=>[
    `${change.row}:${change.column}`,change.value
  ])),[draftChanges]);
  const allColIndices=useMemo(()=>rowsDetail?rowsDetail.columns.map((_,i)=>i):[],[rowsDetail]);
  const numericCols=useMemo(()=>rowsDetail?rowsDetail.columns.map(c=>numericTypePattern.test(c.typeName)):[],[rowsDetail]);
  const selectedRowSet=useMemo(()=>new Set(selection?.rows),[selection?.rows]);
  const selectedColSet=useMemo(()=>new Set(selection?.columns),[selection?.columns]);
  const colRefs=useRef<(HTMLTableColElement|null)[]>([]);
  const [viewport,setViewport]=useState({top:0,height:600});
  const scrollRaf=useRef(0);
  const [active,setActive]=useState<Active>();
  const [chart,setChart]=useState(false);
  const [panel,setPanel]=useState<Panel>();
  const [bottom,setBottom]=useState(false);
  const [format,setFormat]=useState<Extractor>('csv');
  const clipboardFormat=!table&&(format==='csv'||format==='oneRow')?format:'tsv';
  const [exporting,setExporting]=useState(false);
  const [showOutput,setShowOutput]=useState(false);
  const [search,setSearch]=useState(emptySearch);
  const [matchIndex,setMatchIndex]=useState(0);
  const [filters,setFilters]=useState<FilterMap>(new Map());
  const [filter,setFilter]=useState<{column:number;x:number;y:number}>();
  const [widths,setWidths]=useState<number[]>([]);
  const columnWidths=useMemo(()=>rowsDetail?.columns.map((field,i)=>{
    const header=Math.max(90,field.name.length*8+74);
    if(!table)return Math.min(270,header);
    const length=Math.max(0,...table.data.rows.map(row=>row[i]?.length??0));
    return Math.min(340,Math.max(header+8,length*9+34));
  })??[],[rowsDetail,table]);
  const [searchOpen,setSearchOpen]=useState(false);
  const [sort,setSort]=useState<{column:number;direction:number}>();
  const pending=useRef<(Action&{runId?:string;statement?:number;offset:number})|undefined>(undefined);
  const candidates=useMemo(()=>{
    const rows=rowsDetail?.rows??[];
    const conditions=[...filters];
    const indices=rows.flatMap((row,i)=>conditions.every(([j,values])=>values.has(row[j]?.value))?[i]:[]);
    if(sort&&rowsDetail?.columns[sort.column]){
      const {column,direction}=sort;
      const collator=new Intl.Collator(undefined,{numeric:true});
      indices.sort((a,b)=>{
        const x=rows[a][column].value,y=rows[b][column].value;
        if(x===y)return 0;
        if(x===null)return -direction;
        if(y===null)return direction;
        if(x.trim()&&y.trim()&&Number.isFinite(Number(x))&&Number.isFinite(Number(y))&&Number(x)!==Number(y)){
          return direction*(Number(x)-Number(y));
        }
        return direction*collator.compare(x,y);
      });
    }
    return indices;
  },[rowsDetail,filters,sort]);
  const matches=useMemo(()=>findCells(rowsDetail?.rows??[],candidates,search),[rowsDetail,candidates,search]);
  const visible=useMemo(()=>{
    const filtered=search.filterRows&&search.query&&!matches.invalid;
    const rows=filtered?candidates.filter(i=>matches.matched.has(i)):candidates;
    return [...rows,...draft.added];
  },[candidates,search,matches,draft.added]);
  const visibleIndexMap=useMemo(()=>new Map(visible.map((rowId,idx)=>[rowId,idx])),[visible]);

  useEffect(()=>{
    const el=grid.current;
    if(!el)return;
    const updateHeight=()=>setViewport(prev=>prev.height===el.clientHeight?prev:{top:el.scrollTop,height:el.clientHeight||600});
    updateHeight();
    if(typeof ResizeObserver==='undefined')return;
    const observer=new ResizeObserver(updateHeight);
    observer.observe(el);
    return ()=>observer.disconnect();
  },[runId,chart,panel,bottom]);

  useEffect(()=>()=>{if(scrollRaf.current)cancelAnimationFrame(scrollRaf.current);},[]);

  const onGridScroll=useCallback(()=>{
    if(scrollRaf.current)return;
    scrollRaf.current=requestAnimationFrame(()=>{
      scrollRaf.current=0;
      const el=grid.current;
      if(!el)return;
      const top=el.scrollTop,height=el.clientHeight||600;
      setViewport(prev=>Math.abs(prev.top-top)<ROW_HEIGHT&&prev.height===height?prev:{top,height});
    });
  },[]);

  const scrollCellIntoView=useCallback((row:number,column:number)=>{
    const el=grid.current;
    if(!el)return;
    const target=el.querySelector(`[data-row="${row}"][data-column="${column}"]`);
    if(target){
      target.scrollIntoView({block:'nearest',inline:'nearest'});
      return;
    }
    const idx=visibleIndexMap.get(row);
    if(idx===undefined)return;
    const y=idx*ROW_HEIGHT;
    const viewHeight=Math.max(ROW_HEIGHT,el.clientHeight-ROW_HEIGHT);
    if(y<el.scrollTop)el.scrollTop=y;
    else if(y+ROW_HEIGHT>el.scrollTop+viewHeight)el.scrollTop=y-viewHeight+ROW_HEIGHT;
    setViewport({top:el.scrollTop,height:el.clientHeight||600});
  },[visibleIndexMap]);

  function changeSearch(next:typeof search){
    setSelection(undefined);
    setMatchIndex(0);
    setSearch(next);
  }
  function closeSearch(){
    setSearchOpen(false);
    changeSearch(emptySearch);
    grid.current?.focus();
  }
  function moveMatch(step:number){
    const count=matches.hits.length;
    if(count)setMatchIndex((matchIndex+step+count)%count);
  }
  const currentMatch=matches.hits[matchIndex];
  useEffect(()=>{
    if(!currentMatch||!searchOpen)return;
    const {row,column}=currentMatch;
    selectCell(row,column,false);
    scrollCellIntoView(row,column);
  },[currentMatch,searchOpen,scrollCellIntoView]);

  useEffect(()=>{
    setShowOutput(false);setWidths([]);setExporting(false);setViewport(prev=>({...prev,top:0}));
  },[runId,statement]);
  useEffect(()=>{
    setSelection(undefined);setMenu(undefined);setActive(undefined);setFilter(undefined);
    setFilters(new Map());setSort(undefined);setChart(false);setSearchOpen(false);changeSearch(emptySearch);
    pending.current=undefined;
  },[runId,statement,rowsDetail?.offset,state.pageSize,table]);

  function resizeColumn(column:number,start:number,width:number){
    let latest=width;
    const colEl=colRefs.current[column];
    const move=(event:PointerEvent)=>{
      latest=Math.max(78,width+event.clientX-start);
      if(colEl)colEl.style.width=`${latest}px`;
    };
    const stop=()=>{
      window.removeEventListener('pointermove',move);
      window.removeEventListener('pointerup',stop);
      window.removeEventListener('pointercancel',stop);
      setWidths(current=>{
        if(current[column]===latest)return current;
        const next=current.slice();
        next[column]=latest;
        return next;
      });
    };
    window.addEventListener('pointermove',move);
    window.addEventListener('pointerup',stop);
    window.addEventListener('pointercancel',stop);
  }

  useEffect(()=>{
    if(edit&&!table)vscode.postMessage({kind:'dirty',runId,statement,editId:edit.id,dirty:editing});
  },[edit?.id,editing,runId,statement]);

  function valueAt(row:number,column:number){
    const staged=stagedByCell.get(`${row}:${column}`);
    if(staged!==undefined)return staged;
    const full=edit?.cells[row]?.[column];
    if(full!==undefined&&full!==false)return full;
    return rowsDetail?.rows[row]?.[column]?.value??null;
  }

  const focus=selection?.focus;
  const inspectRow=focus&&rowsDetail?focus.row+rowsDetail.offset:undefined;
  const inspectColumn=focus?.column;
  const needsValue=!table&&panel&&focus&&rowsDetail?.rows[focus.row]?.[focus.column]?.expand&&
    !stagedByCell.has(`${focus.row}:${focus.column}`);
  useEffect(()=>{
    if(needsValue&&!busy)vscode.postMessage({kind:'inspect',runId,statement,row:inspectRow,column:inspectColumn});
  },[runId,statement,needsValue,busy,inspectRow,inspectColumn]);
  const fullValue=inspection&&inspection.runId===runId&&inspection.statement===statement&&
    inspection.row===inspectRow&&inspection.column===inspectColumn?inspection:undefined;

  function updateDraft(next:DraftEdit){
    if(edit)setDrafts(current=>new Map(current).set(edit.id,next));
  }

  function stageEdit(row:number,column:number,value:string|null|undefined){
    if(!edit)return;
    const changes=draftChanges.filter(change=>change.row!==row||change.column!==column);
    if(value!==undefined&&edit.cells[row]?.[column]!==value)changes.push({row,column,value});
    updateDraft({...draft,changes});
  }

  function revertRows(rows:number[]){
    const keep=(row:number)=>!rows.includes(row);
    updateDraft({changes:draftChanges.filter(c=>keep(c.row)),deleted:draft.deleted.filter(keep),added:draft.added.filter(keep)});
    setSelection(undefined);
  }

  function openValue(row:number,column:number){
    if(!rowsDetail||runId===undefined||statement===undefined)return;
    if(table||stagedByCell.has(`${row}:${column}`)||row>=pageLength){
      setCell({kind:'cell',runId,statement,label:rowsDetail.columns[column].name,value:valueAt(row,column)});
    }else send('cell',{row:rowsDetail.offset+row,column});
  }

  function perform(action:Action){
    if(!rowsDetail||busy)return;
    if(!rowsDetail.editable||(matching?.reason&&!edit)){
      if(action.kind==='cell')openValue(action.row,action.column);
      return;
    }
    if(!edit){
      pending.current={...action,runId,statement,offset:rowsDetail.offset};
      send('edit');
      return;
    }
    setError('');setCell(undefined);setNotice('');
    if(action.kind==='add'){
      const row=Array.from({length:10},(_,i)=>pageLength+i).find(i=>!draft.added.includes(i));
      if(row===undefined)return;
      const column=edit.columns.findIndex(c=>c.insertable);
      if(column<0){setError('No insertable columns.');return;}
      updateDraft({...draft,added:[...draft.added,row]});
      selectCell(row,column,false);
      setActive({row,column,dialog:/^jsonb?$/i.test(edit.columns[column].typeName)});
      return;
    }
    if(action.kind==='delete'){
      const rows=action.rows;
      if(rows.some(row=>row<pageLength&&!edit.deletable[row])){
        setError('Delete requires complete rows and a supported primary or unique key.');
        return;
      }
      updateDraft({...draft,added:draft.added.filter(row=>!rows.includes(row)),
        changes:draftChanges.filter(c=>c.row<pageLength||!rows.includes(c.row)),
        deleted:[...new Set([...draft.deleted,...rows.filter(row=>row<pageLength)])]});
      setSelection(undefined);
      return;
    }
    const {row,column}=action;
    if(draft.deleted.includes(row))return;
    const field=edit.columns[column];
    if(!field)return;
    if(row<pageLength?edit.cells[row]?.[column]===false:!field.insertable){
      openValue(row,column);
      setError(edit.reasons?.[row]??(field.generated?'Generated columns are read-only.':
        field.primaryKey||field.resultKey==='key'?'Columns used to identify a row are read-only.':'This column type does not support editing.'));
      return;
    }
    if(action.commit!==undefined){
      stageEdit(row,column,action.commit);
      selectCell(row,column,false);
      return;
    }
    const initial=stagedByCell.get(`${row}:${column}`);
    const value=valueAt(row,column);
    const multiline=value!==null&&(value.length>180||/[\r\n]/.test(value));
    const dialog=!!action.expanded||/^jsonb?$/i.test(field.typeName)||looksLikeJson(value)||multiline;
    selectCell(row,column,false);
    setActive({row,column,initial,dialog});
  }

  useEffect(()=>{
    if(!edit||!pending.current||busy)return;
    const action=pending.current;
    pending.current=undefined;
    perform(action);
  },[edit?.id,busy]);

  function finish(step=0){
    setActive(undefined);
    grid.current?.focus({preventScroll:true});
    if(!step||!active||!edit)return;
    const {row,column}=active;
    const index=visible.indexOf(row)*allColIndices.length+column;
    for(let i=index+step;i>=0&&i<visible.length*allColIndices.length;i+=step){
      const r=visible[Math.floor(i/allColIndices.length)],c=i%allColIndices.length;
      if(draft.deleted.includes(r))continue;
      if(r<pageLength?edit.cells[r][c]!==false:edit.columns[c].insertable){
        perform({kind:'cell',row:r,column:c});
        return;
      }
    }
  }

  function saveEdits(){
    if(!edit||busy||!editing)return;
    if(draft.added.some(row=>!draftChanges.some(c=>c.row===row))){
      setError('Fill at least one value for each new row.');
      return;
    }
    setActive(undefined);
    if(table){
      const changes=draftChanges.filter(c=>c.row<pageLength&&!draft.deleted.includes(c.row));
      const inserts=draft.added.map(row=>draftChanges.filter(c=>c.row===row));
      if(inserts.some(entries=>entries.some(c=>c.value===null))){
        setError('New rows require a value or DEFAULT. Use Set DEFAULT to omit a column.');
        return;
      }
      setState(previous=>({...previous,busy:true}));
      send('save',{changes,deleted:draft.deleted,inserts});
      return;
    }
    send('saveEdits',{editId:edit.id,changes:draftChanges.filter(c=>!draft.deleted.includes(c.row)),deleted:draft.deleted,added:draft.added});
  }

  function copySelection(format:CopyFormat){
    if(!rowsDetail||!selection)return;
    if(selection.rows.some(row=>changedRows.has(row))){
      setError('Save or revert the selected rows before copying captured data.');
      return;
    }
    send('copySelection',{rows:visible.filter(i=>selectedRowSet.has(i)).map(r=>table?r:rowsDetail.offset+r),columns:selection.columns,format});
  }

  function copyText(text:string,label:string){
    send('copyText',{text,label});
  }

  const stats=useMemo(()=>{
    if(!rowsDetail||!selection||(!menu&&panel!=='Aggregates'))return;
    return computeAggregation({columns:rowsDetail.columns,rows:selection.rows.map(r=>allColIndices.map(c=>valueAt(r,c)))},
      {rows:selection.rows.map((_,i)=>i),columns:selection.columns});
  },[rowsDetail,selection,stagedByCell,menu,panel]);

  function rowRange(from:number,to:number){
    return range(visibleIndexMap.get(from)??-1,visibleIndexMap.get(to)??-1).map(i=>visible[i]);
  }

  function selectCell(r:number,c:number,shift:boolean) {
    setMenu(undefined);
    if(shift&&selection){
      setSelection({
        rows:rowRange(selection.anchor.row,r),
        columns:range(selection.anchor.column,c),
        anchor:selection.anchor,
        focus:{row:r,column:c}
      });
    }else{
      setSelection({rows:[r],columns:[c],anchor:{row:r,column:c},focus:{row:r,column:c}});
    }
  }

  function selectRow(r:number,shift:boolean,toggle:boolean) {
    setMenu(undefined);
    if(!allColIndices.length)return;
    if(shift&&selection){
      setSelection({
        rows:rowRange(selection.anchor.row,r),
        columns:allColIndices,
        anchor:selection.anchor,
        focus:{row:r,column:0}
      });
    }else if(toggle&&selection){
      const next=new Set(selection.rows);
      if(next.has(r)&&next.size>1)next.delete(r);
      else next.add(r);
      setSelection({
        rows:[...next].sort((a,b)=>a-b),
        columns:allColIndices,
        anchor:{row:r,column:0},
        focus:{row:r,column:0}
      });
    }else{
      setSelection({rows:[r],columns:allColIndices,anchor:{row:r,column:0},focus:{row:r,column:0}});
    }
  }

  function selectAllRows() {
    if(!rowsDetail||!visible.length||!allColIndices.length)return;
    setMenu(undefined);
    setSelection({
      rows:visible,
      columns:allColIndices,
      anchor:{row:visible[0],column:0},
      focus:{row:visible[0],column:0}
    });
  }

  function onContextMenuCell(e:ReactMouseEvent,r:number,c:number) {
    e.preventDefault();
    const alreadyIn=selectedRowSet.has(r)&&selectedColSet.has(c);
    if(!alreadyIn)selectCell(r,c,false);
    else if(selection)setSelection({...selection,focus:{row:r,column:c}});
    setMenu({x:e.clientX,y:e.clientY,rowHeader:false});
  }

  function onContextMenuRow(e:ReactMouseEvent,r:number) {
    e.preventDefault();
    const alreadyIn=selectedRowSet.has(r)&&selection?.columns.length===allColIndices.length;
    if(!alreadyIn)selectRow(r,false,false);
    else if(selection)setSelection({...selection,focus:{row:r,column:0}});
    setMenu({x:e.clientX,y:e.clientY,rowHeader:true});
  }

  function onGridKeyDown(e:KeyboardEvent<HTMLElement>) {
    if(e.target instanceof HTMLButtonElement||!rowsDetail||!visible.length||!rowsDetail.columns.length)return;
    if(selection&&(e.key==='ContextMenu'||(e.shiftKey&&e.key==='F10'))){
      e.preventDefault();
      const {row,column}=selection.focus;
      const cell=grid.current?.querySelector(`[data-row="${row}"][data-column="${column}"]`);
      const rect=cell?.getBoundingClientRect();
      if(rect)setMenu({x:rect.left,y:rect.bottom,rowHeader:false});
      return;
    }
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='c'&&selection){
      e.preventDefault();
      copySelection(e.shiftKey?'insert':clipboardFormat);
      return;
    }
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='a'){
      e.preventDefault();
      selectAllRows();
      return;
    }
    if(rowsDetail.editable&&selection&&e.key==='Delete'&&e.shiftKey){
      e.preventDefault();
      perform({kind:'delete',rows:selection.rows});
      return;
    }
    if((e.ctrlKey||e.metaKey)&&e.key==='Enter')return;
    if(selection&&(e.key==='Enter'||e.key==='F2')){
      e.preventDefault();
      perform({kind:'cell',...selection.focus,expanded:e.shiftKey});
      return;
    }
    if(selection&&e.key==='Tab'&&!e.ctrlKey&&!e.metaKey&&!e.altKey){
      const index=(visibleIndexMap.get(selection.focus.row)??-1)*allColIndices.length+selection.focus.column+(e.shiftKey?-1:1);
      if(index<0||index>=visible.length*allColIndices.length)return;
      e.preventDefault();
      const row=visible[Math.floor(index/allColIndices.length)],column=index%allColIndices.length;
      selectCell(row,column,false);
      scrollCellIntoView(row,column);
      return;
    }
    const arrows:Record<string,number[]>={ArrowUp:[-1,0],ArrowDown:[1,0],ArrowLeft:[0,-1],ArrowRight:[0,1]};
    const delta=arrows[e.key];
    if(!delta)return;
    e.preventDefault();
    const cur=selection?.focus??{row:visible[0],column:0};
    const curIdx=visibleIndexMap.get(cur.row)??0;
    const nr=visible[Math.max(0,Math.min(visible.length-1,curIdx+delta[0]))];
    const nc=Math.max(0,Math.min(rowsDetail.columns.length-1,cur.column+delta[1]));
    selectCell(nr,nc,e.shiftKey);
    scrollCellIntoView(nr,nc);
  }

  const globalKeyHandler=useRef<(e:globalThis.KeyboardEvent)=>void>(undefined);
  globalKeyHandler.current=(e:globalThis.KeyboardEvent)=>{
    if(document.querySelector('dialog[open]')||showOutput||exporting||filter||(!table&&!state.tabs?.some(t=>t.id===runId&&t.statement===statement)))return;
    if(e.isComposing||!rowsDetail||active?.dialog||cell||!(e.ctrlKey||e.metaKey))return;
    if(e.key==='Enter'&&editing){e.preventDefault();saveEdits();}
    if(e.key.toLowerCase()==='f'){
      e.preventDefault();setChart(false);setSearchOpen(true);
      document.querySelector<HTMLInputElement>('.search input')?.select();
    }
  };
  useEffect(()=>{
    const listener=(e:globalThis.KeyboardEvent)=>globalKeyHandler.current?.(e);
    window.addEventListener('keydown',listener);
    return ()=>window.removeEventListener('keydown',listener);
  },[]);

  const jsonColumn=active&&/^jsonb?$/i.test(edit?.columns[active.column].typeName??'');
  const inspectValue=()=> {
    if(!focus)return;
    if(needsValue)return fullValue?.value;
    return valueAt(focus.row,focus.column);
  };
  function panelEditable(column:number){
    if(!rowsDetail?.editable||busy||!focus||draft.deleted.includes(focus.row))return false;
    if(edit){
      if(focus.row>=pageLength)return edit.columns[column].insertable;
      return edit.cells[focus.row][column]!==false;
    }
    if(keys?.[column]!==false||matching?.reason)return false;
    return !rowsDetail.rows[focus.row][column].expand||(panel==='Value'&&fullValue?.cut===undefined&&!!fullValue);
  }
  function applyFilters(next:FilterMap){
    setSelection(undefined);
    setMatchIndex(0);
    setFilters(next);
  }
  const contextGroups:MenuEntry[][]=[];
  if(menu&&selection&&focus&&rowsDetail){
    const {row,column}=focus;
    const inspect:MenuAction[]=[{label:'Record View',run:()=>setPanel('Record')}];
    if(!menu.rowHeader)inspect.push({label:'Value Editor',run:()=>setPanel('Value')});
    inspect.push({label:'Aggregates',run:()=>setPanel('Aggregates')});
    const browse:MenuAction[]=[];
    if(!menu.rowHeader){
      const cell=rowsDetail.rows[row]?.[column];
      if(cell&&!cell.expand&&!stagedByCell.has(`${row}:${column}`)){
        browse.push({label:'Filter by This Value',run:()=>{
          applyFilters(new Map(filters).set(column,new Set([cell.value])));
        }});
      }
      browse.push({label:'Column Filter…',run:()=>setFilter({column,x:menu.x,y:menu.y})});
    }
    if(table?.hasReferences&&!editing&&!busy&&selection.rows.length===1){
      browse.push({label:'Open referenced rows',run:()=>send('reference',{row})});
    }
    if(filters.size)browse.push({label:'Clear All Local Filters',run:()=>applyFilters(new Map())});
    contextGroups.push([...browse,{label:'View',items:inspect}]);
    if(rowsDetail.editable&&!busy&&(!matching?.reason||edit)){
      const cells:MenuAction[]=[];
      const rows:MenuAction[]=[];
      const writable=edit?panelEditable(column):!keys?.[column];
      if(!menu.rowHeader&&writable&&!draft.deleted.includes(row)){
        cells.push({label:'Edit Cell',shortcut:'F2',run:()=>perform({kind:'cell',row,column})});
        const isDefault=row>=pageLength&&!stagedByCell.has(`${row}:${column}`);
        if(!edit?.columns[column].primaryKey&&(isDefault||valueAt(row,column)!==null)){
          cells.push({label:'Set NULL',run:()=>perform({kind:'cell',row,column,commit:null})});
        }
        if(stagedByCell.has(`${row}:${column}`)){
          const label=row>=pageLength?'Set DEFAULT':'Revert Cell';
          cells.push({label,run:()=>stageEdit(row,column,undefined)});
        }
      }
      if(draft.added.length<10)rows.push({label:'Add Row',run:()=>perform({kind:'add'})});
      if(selection.rows.some(r=>draft.deleted.includes(r))){
        rows.push({label:'Restore Rows',run:()=>updateDraft({...draft,deleted:draft.deleted.filter(i=>!selectedRowSet.has(i))})});
      }
      if(selection.rows.some(r=>changedRows.has(r))){
        rows.push({label:'Revert Selected',run:()=>revertRows(selection.rows)});
      }
      if(selection.rows.some(r=>!draft.deleted.includes(r))&&selection.rows.every(r=>!edit||r>=pageLength||edit.deletable[r])){
        rows.push({label:selection.rows.length===1?'Delete Row':'Delete Rows',shortcut:'Shift+Del',
          run:()=>perform({kind:'delete',rows:selection.rows})});
      }
      contextGroups.push(cells,rows);
    }
  }
  const tabs=state.tabs??[];
  const output=showOutput||!table&&!tabs.some(tab=>tab.id===runId&&tab.statement===statement);
  if(tableMode&&!table)return <main>{error?<><p role="alert">{error}</p>
    <button onClick={()=>vscode.postMessage({kind:'ready'})}>Retry</button></>:<p>Loading table…</p>}</main>;
  if(!detail||(!selected&&!table)||runId===undefined||statement===undefined)return <main><p>No SQL result yet.</p></main>;
  return <main>
    {!table&&<ResultTabs documents={state.documents} tabs={tabs} runId={runId} statement={statement} canOpen={!!state.canOpen}
      busy={busy} dirty={editing} output={output} setOutput={setShowOutput} send={send}/>}
    {error&&<p className="error" role="alert">{error}</p>}
    {notice&&<p className="copied" role="status">{notice}</p>}
    {output||detail.kind!=='rows'?<Output lines={state.output??[]} send={send}/>:<>
      <div className="toolbar result-toolbar" role="toolbar" aria-label="Result actions">
        {!table&&<>
        <ResultButton icon="table" label="Table" aria-pressed={!chart} onClick={()=>setChart(false)}/>
        <ResultButton icon="chart" label="Chart" aria-pressed={chart} onClick={()=>setChart(true)}/>
        <span className="separator"/>
        </>}
        <ResultButton icon="refresh" label={table?"Refresh":"Rerun Query"} disabled={busy||editing||!detail.refreshable} onClick={()=>send('refresh')}/>
        {selected&&<ResultButton icon="pin" label={selected.pinned?'Unpin Tab':'Pin Tab'} disabled={busy} aria-pressed={selected.pinned} onClick={()=>send('pin')}/>}
        {!chart&&<ResultButton icon="search" label="Search" aria-pressed={searchOpen} onClick={()=>searchOpen?closeSearch():setSearchOpen(true)}/>}
        {table&&<button disabled={busy} onClick={()=>send('ddl')}>DDL</button>}
        {detail.editable&&(!matching?.reason||edit)&&<>
          <ResultButton icon="add" label="Add Row" disabled={busy||matching?.updatesOnly||draft.added.length>=10} onClick={()=>{setChart(false);perform({kind:'add'});}}/>
          <ResultButton icon="revert" label="Revert" disabled={busy||!editing} onClick={()=>{
            if(table){updateDraft(emptyDraft);setActive(undefined);setSelection(undefined);}
            else send('discardEdits',{editId:edit?.id});
          }}/>
          <ResultButton icon="submit" label="Submit" title={`Submit changes to ${changedRows.size} row(s) · Ctrl/Cmd+Enter`}
            disabled={busy||!editing} onClick={saveEdits}/>
        </>}
        {busy&&<span role="status" className="spinner"/>}
        <div className="spacer"/>
        {table?<GridActions label="CSV" disabled={busy||editing} actions={[
          {label:'Current page as CSV',run:()=>send('csv')},
          {label:'All filtered rows as CSV',run:()=>send('csvAll')}
        ]}/>:<>
        <FormatSelect format={format} change={setFormat}/>
        <ResultButton icon="export" label="Export Data" disabled={busy||editing} onClick={()=>setExporting(true)}/>
        </>}
        {!chart&&<ResultButton icon="panel" label="Show Record / Value / Aggregates" aria-pressed={!!panel}
          onClick={()=>setPanel(panel?undefined:'Record')}/>}
      </div>
      {table&&<TableControls snapshot={table} blocked={busy||editing} send={send}/>}
      {exporting&&<ResultExport format={format} change={setFormat} send={send} close={()=>setExporting(false)}
        rows={visible.map(i=>detail.offset+i)} selection={visible.filter(i=>selectedRowSet.has(i)).map(r=>detail.offset+r)}/>}
      {searchOpen&&!chart&&<SearchBar search={search} change={changeSearch} count={matches.hits.length}
        invalid={matches.invalid} index={matchIndex} move={moveMatch} close={closeSearch}/>}
      {filter&&detail.columns[filter.column]&&<ColumnFilter {...filter} name={detail.columns[filter.column].name}
        values={detail.rows.map(row=>row[filter.column].value)} filters={filters}
        change={applyFilters} close={()=>setFilter(undefined)}/>}
      {matching?.reason&&!edit&&detail.editable&&<p className="notice">Read-only: {matching.reason}</p>}
      {!table&&(detail.hasMore||detail.cutCount>0)&&<p className="notice" role="status">
        {detail.hasMore?'More rows exist beyond the capture limit. Paging never reruns the SQL. ':' '}
        {detail.cutCount>0?`${detail.cutCount.toLocaleString()} cell(s) exceeded the capture limit.`:''}
      </p>}
      {cell&&cell.runId===runId&&cell.statement===statement&&<ResultValue label={cell.label} value={cell.value} cut={cell.cut} onClose={()=>setCell(undefined)}/>}
      {active?.dialog&&<ValueEditor label={`${detail.columns[active.column].name} · Row ${detail.offset+active.row+1}`}
        value={valueAt(active.row,active.column)}
        required={!!jsonColumn}
        json={!!jsonColumn||looksLikeJson(valueAt(active.row,active.column))}
        onCancel={()=>finish()} onApply={value=>{stageEdit(active.row,active.column,value);finish();}}/>}
      {chart?<ResultChart columns={detail.columns} rows={visible.filter(i=>!deletedRowSet.has(i)).map(i=>allColIndices.map(j=>valueAt(i,j)))}/>:
      <div className="result-body" data-bottom={bottom}>
        <section key={runId} ref={grid} className="grid" aria-label="Query data" aria-busy={busy} tabIndex={0} onKeyDown={onGridKeyDown} onScroll={visible.length>VIRTUAL_THRESHOLD?onGridScroll:undefined}>
          <table>
            <colgroup>
              <col style={{width:Math.max(40,String(detail.total).length*9+16)}}/>
              {columnWidths.map((width,i)=><col key={i} ref={el=>{colRefs.current[i]=el;}} style={{width:widths[i]??width}}/>)}
            </colgroup>
            <thead><tr>
              <th scope="col" className="row-hdr" title="Select all visible rows" aria-label="Select all visible rows" onClick={selectAllRows}></th>
              {detail.columns.map((col,i)=>{
                const sorted=table?table.sort?.column===col.name:sort?.column===i;
                const ascending=table?!table.sort?.descending:sort?.direction===1;
                const direction=ascending?'ascending':'descending';
                const arrow=ascending?'↑':'↓';
                return <th key={i} scope="col" title={col.typeName}
                aria-sort={sorted?direction:'none'}>
                <div className="column-head">
                  <span className="column-icon"><ResultIcon icon="column"/>{keys?.[i]&&<svg className="key" aria-label="Primary key" width="9" height="12" viewBox="0 0 9 12" stroke="currentColor" fill="none" strokeWidth="1.4"><circle cx="4" cy="3" r="2.3"/><path d="M4 5v6m0-2h2"/></svg>}</span>
                  <button className="column-name" title={col.name+' · '+col.typeName} onClick={()=>{
                    if(visible.length)setSelection({rows:visible,columns:[i],anchor:{row:visible[0],column:i},focus:{row:visible[0],column:i}});
                    grid.current?.focus({preventScroll:true});
                  }}>{col.name}</button>
                  <ResultButton icon="filter" label={`Filter ${col.name}`} aria-pressed={filters.has(i)} onClick={e=>{
                    const box=e.currentTarget.getBoundingClientRect();
                    setFilter({column:i,x:box.left,y:box.bottom});
                  }}/>
                  <button className="icon-button" title={'Sort '+col.name} aria-label={'Sort '+col.name} disabled={!!table&&(busy||editing)} onClick={()=>{
                    if(table){send('sort',{column:col.name});return;}
                    setSelection(undefined);setMatchIndex(0);
                    if(!sorted)setSort({column:i,direction:1});
                    else if(sort?.direction===1)setSort({column:i,direction:-1});
                    else setSort(undefined);
                  }}>{sorted?arrow:<ResultIcon icon="sort"/>}</button>
                  <span className="resize" onPointerDown={e=>{
                    e.preventDefault();
                    resizeColumn(i,e.clientX,e.currentTarget.closest('th')!.offsetWidth);
                  }} onDoubleClick={()=>{
                    const length=Math.max(col.name.length,...detail.rows.map(r=>r[i].value?.length??4));
                    setWidths(prev=>{const next=prev.slice();next[i]=Math.min(640,Math.max(100,length*9+65));return next;});
                  }}/>
                </div>
              </th>;})}
            </tr></thead>
            <tbody>
              {(()=>{
                const virtualize=visible.length>VIRTUAL_THRESHOLD;
                const startIdx=virtualize?Math.max(0,Math.floor(viewport.top/ROW_HEIGHT)-VIRTUAL_OVERSCAN):0;
                const endIdx=virtualize?Math.min(visible.length,Math.ceil((viewport.top+viewport.height)/ROW_HEIGHT)+VIRTUAL_OVERSCAN):visible.length;
                const topPad=startIdx*ROW_HEIGHT;
                const bottomPad=(visible.length-endIdx)*ROW_HEIGHT;
                const rendered=virtualize?visible.slice(startIdx,endIdx):visible;
                return <>
                  {topPad>0&&<tr aria-hidden="true"><td colSpan={detail.columns.length+1} style={{height:topPad,padding:0,border:0}}/></tr>}
                  {rendered.map(i=>{
                    const added=i>=pageLength;
                    const deleted=deletedRowSet.has(i);
                    const rowSelected=selectedRowSet.has(i);
                    const fullRowSelected=rowSelected&&selection?.columns.length===allColIndices.length;
                    return <tr key={i} data-row-selected={fullRowSelected||undefined}
                      data-deleted={deleted||undefined} data-added={added||undefined}>
                      <th scope="row" className="row-hdr" data-selected={rowSelected||undefined}
                        onClick={e=>{grid.current?.focus({preventScroll:true});selectRow(i,e.shiftKey,e.metaKey||e.ctrlKey);}}
                        onContextMenu={e=>onContextMenuRow(e,i)}>{added?'+':detail.offset+i+1}</th>
                      {detail.columns.map((field,j)=>{
                        const cellKey=`${i}:${j}`;
                        const changed=stagedByCell.has(cellKey);
                        const value=valueAt(i,j);
                        const preview=changed||added?value:detail.rows[i][j].value;
                        const expand=changed?!!value&&value.length>180:detail.rows[i]?.[j].expand;
                        const label=`${field.name} on row ${detail.offset+i+1}`;
                        const inline=active&&!active.dialog&&active.row===i&&active.column===j;
                        const display=preview===null?'NULL':preview.slice(0,180).replace(/[\r\n]+/g,' ');
                        const numeric=numericCols[j];
                        return <td key={j} data-numeric={numeric||undefined} data-row={i} data-column={j} data-modified={changed||undefined}
                          data-match={matches.keys.has(cellKey)||undefined}
                          onMouseEnter={e=>{if(e.buttons===1&&selection&&!active)selectCell(i,j,true);}}
                          onMouseDown={e=>{
                            if(e.button===0&&e.target===e.currentTarget&&!active)selectCell(i,j,e.shiftKey);
                          }}
                          className={value===null?'null':undefined} data-selected={rowSelected&&selectedColSet.has(j)||undefined}
                          onClick={e=>{
                            grid.current?.focus({preventScroll:true});
                            if(e.detail===0||focus?.row!==i||focus.column!==j)selectCell(i,j,e.shiftKey);
                          }}
                          onDoubleClick={()=>perform({kind:'cell',row:i,column:j})}
                          onContextMenu={e=>onContextMenuCell(e,i,j)}>
                          {inline?<InlineEditor label={`Edit ${label}`} value={value} onApply={text=>stageEdit(i,j,text)}
                            onCancel={()=>{stageEdit(i,j,active.initial);finish();}} onFinish={finish} onBlur={()=>setActive(undefined)}/>:
                            <>
                              {(expand||looksLikeJson(preview))&&<button className="cell" title="Open captured value"
                                aria-label={`Open ${label}`} onDoubleClick={e=>e.stopPropagation()}
                                onClick={e=>{e.stopPropagation();openValue(i,j);}}>↗</button>}
                              {added&&!changed?'DEFAULT':display}{expand&&'…'}
                            </>}
                        </td>;
                      })}
                    </tr>;
                  })}
                  {bottomPad>0&&<tr aria-hidden="true"><td colSpan={detail.columns.length+1} style={{height:bottomPad,padding:0,border:0}}/></tr>}
                </>;
              })()}
            </tbody>
          </table>
          {!visible.length&&<p className="empty-grid">{filters.size||search.query?'No matching rows.':'No rows returned.'}</p>}
        </section>
        {panel&&<ResultPanel panel={panel} change={setPanel} columns={detail.columns} column={focus?.column}
          values={focus?allColIndices.map(c=>valueAt(focus.row,c)):[]} stats={stats} copy={copyText}
          row={focus?.row} full={inspectValue()} cut={fullValue?.cut} bottom={bottom} move={()=>setBottom(!bottom)}
          open={column=>{if(focus)openValue(focus.row,column);}}
          editable={panelEditable}
          apply={(column,commit)=>{if(focus)perform({kind:'cell',row:focus.row,column,commit});}}/>}
      </div>}
      {!chart&&<footer className="toolbar" aria-label="Result pages" title={table?table.name:`${detail.total} captured rows · ${Math.round(detail.elapsedMs)} ms`}>
        {filters.size>0&&<>
          <span role="status">{candidates.length} of {pageLength} on page</span>
          <ResultButton icon="close" label="Clear All Local Filters" onClick={()=>applyFilters(new Map())}/>
          <span className="separator"/>
        </>}
        {detail.pages>1&&<>
          {!table&&<button aria-label="First page" disabled={busy||editing||detail.index===0} onClick={()=>send('page',{direction:'first'})}>«</button>}
          <button aria-label="Previous" disabled={busy||editing||detail.index===0} onClick={()=>send('page',{direction:'previous'})}>‹</button>
          <span>{detail.offset+1}–{detail.offset+detail.rows.length}{!table&&<> of {detail.total}{detail.hasMore&&'+'}</>}</span>
          <button aria-label="Next" disabled={busy||editing||detail.index+1>=detail.pages} onClick={()=>send('page',{direction:'next'})}>›</button>
          {!table&&<button aria-label="Last page" disabled={busy||editing||detail.index+1>=detail.pages} onClick={()=>send('page',{direction:'last'})}>»</button>}
        </>}
        <select aria-label="Page size" disabled={busy||editing} value={detail.pages===1?'count':state.pageSize}
          onChange={e=>send('page',{size:Number(e.target.value)})}>
          {detail.pages===1&&<option hidden value="count">{detail.total}{detail.hasMore&&'+'} rows</option>}
          {(table?[25,50,100]:[...new Set([25,50,100,200,500,state.pageSize??100])].sort((a,b)=>a-b)).map(size=><option key={size} value={size}>{size}</option>)}
        </select>
      </footer>}
      {menu&&selection&&<CopyMenu x={menu.x} y={menu.y} rowCount={selection.rows.length}
        cellCount={selection.rows.length*selection.columns.length} stats={stats} onCopy={copySelection}
        columnName={menu.rowHeader?undefined:detail.columns[selection.focus.column].name}
        defaultFormat={clipboardFormat} groups={contextGroups}
        onCopyText={copyText} onClose={()=>{setMenu(undefined);grid.current?.focus({preventScroll:true});}}/>}
    </>}
  </main>;
}
const root=document.getElementById('root');
if(root)createRoot(root).render(<Results tableMode={root.hasAttribute('data-table')}/>);
