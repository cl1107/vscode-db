import * as vscode from 'vscode';
import {randomBytes} from 'node:crypto';
import {open,rename,rm,mkdtemp} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {homedir} from 'node:os';
import {decodeTableDetails,type ForeignKey,type Sidecar,type Source} from './sidecar';
import {rowEdits,dataFilter,decodePage,pageCsv,pageCsvBytes,formatSelection,isFilterOperator,referencedRows,safeKeyType,type Coord,type CellChange,type Predicate,type TableData,type TableColumn} from './table-model';
import {formatGridCopy,isCopyFormat,type CopyFormat} from './grid-copy';

type TableOptions={context:vscode.ExtensionContext;db:Sidecar;source:Source;schema:string;table:string;tableKind?:string;beforeWrite?:()=>void;
  related?:{filters:Predicate[];columns:TableColumn[]}};
type Sort={column:string;descending:boolean};
function rec(x:unknown):x is Record<string,unknown>{return Boolean(x&&typeof x==='object'&&!Array.isArray(x));}
const report=(e:unknown)=>e instanceof Error?e.message:String(e);
export async function showTableDdl({db,source,schema,table}:TableOptions, pin=false) {
  const ddl=await db.tableCommand('db_ddl',{id:source.id,schema,table});
  if(typeof ddl!=='string'||!ddl.trim())throw new Error('DDL is unavailable for this object.');
  const document=await vscode.workspace.openTextDocument({language:'sql',content:ddl});
  if(pin)await vscode.window.showTextDocument(document,{preview:false});
  else await vscode.window.showTextDocument(document);
}
export async function openTable(options:TableOptions){
  const {context,db,source,schema,table}=options;
  const target={id:source.id,schema,table};
  const dist=vscode.Uri.joinPath(context.extensionUri,'dist');
  const panel=vscode.window.createWebviewPanel('vscode-db.table',options.related?`${table} · Referenced rows`:table,vscode.ViewColumn.Active,{enableScripts:true,retainContextWhenHidden:true,localResourceRoots:[dist]});
  const web=panel.webview;
  const nonce=randomBytes(24).toString('base64');
  const resource=(name:string)=>web.asWebviewUri(vscode.Uri.joinPath(dist,name));
  let page:TableData|undefined,seq=0,pageRevision=0,disposed=false,busy=false;
  let filter=options.related?.filters??[],sort:Sort|undefined,limit=50,request:number|undefined;
  let foreignKeys:ForeignKey[]=[];
  const writable=!source.readOnly&&(!options.tableKind||options.tableKind==='table');
  const send=(message:unknown)=>disposed?Promise.resolve(false):web.postMessage(message);
  function sortOrder(columns:TableData['columns']){
    const order=sort?[sort]:[];
    for(const key of columns.filter(c=>c.primaryKey&&c.name!==sort?.column))order.push({column:key.name,descending:false});
    return order;
  }
  async function load(offset:number) {
    const previous=request;
    if(previous!==undefined)void db.tableCommand('cancel_request',{id:previous}).catch(()=>{});
    const id=db.nextRequestId();
    const generation=++seq;
    request=id;
    void send({kind:'loading'});
    try {
      const columns=page?.columns??options.related?.columns??[];
      const order=sortOrder(columns);
      const pageFilter=dataFilter(filter,columns,source.driver);
      let raw=await db.tableCommand('db_table_page',{...target,request:id,offset,limit,sort:order,filter:pageFilter});
      let data=decodePage(raw);
      if(generation!==seq||disposed)return;
      // Discover PK order on first load before showing a pageable snapshot.
      if(!page&&!order.length&&data.columns.some(c=>c.primaryKey)){
        const keys=data.columns.filter(c=>c.primaryKey).map(c=>({column:c.name,descending:false}));
        raw=await db.tableCommand('db_table_page',{...target,request:id,offset,limit,sort:keys,filter:pageFilter});
        data=decodePage(raw);
      }
      if(generation!==seq||disposed)return;
      if(!rec(raw))throw new Error('Invalid table response.');
      foreignKeys=decodeTableDetails(raw.details).foreignKeys;
      page=data;pageRevision=generation;
      const hasReferences=foreignKeys.some(key=>key.schema===schema&&key.table===table&&(source.driver!=='sqlite'||key.columns.length===1));
      await send({kind:'page',data,writable,name:`${schema}.${table}`,revision:generation,limit,sort,filters:filter,hasReferences});
      return true;
    }catch(error){if(generation===seq)void send({kind:'error',message:report(error)});}
    finally{if(request===id)request=undefined;}
  }
  async function exportAll(snapshot:TableData) {
    const filename=table.replace(/[^\p{L}\p{N}_ .-]/gu,'_')+'.csv';
    const destination=await vscode.window.showSaveDialog({title:'Export all filtered table rows',filters:{CSV:['csv']},defaultUri:vscode.Uri.file(join(homedir(),filename))});
    if(!destination||disposed)return;
    if(destination.scheme!=='file')throw new Error('Full export requires a local filesystem destination.');
    const order=sortOrder(snapshot.columns);
    if(!snapshot.columns.some(c=>c.primaryKey)){
      const confirm=await vscode.window.showWarningMessage('This table has no primary key. Concurrent changes can duplicate or skip rows during export.',{modal:true},'Export anyway');
      if(confirm!=='Export anyway'||disposed)return;
    }
    const predicate=dataFilter(filter,snapshot.columns,source.driver);
    const dir=await mkdtemp(join(dirname(destination.fsPath),'.vscode-db-export-'));
    const temp=join(dir,'data.csv');
    try{
      let count=0;
      const completed=await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:`Exporting ${schema}.${table}`,cancellable:true},async(progress,token)=>{
        const handle=await open(temp,'wx',0o600);
        let id:number|undefined;
        const cancel=token.onCancellationRequested(()=>{
          if(id!==undefined)void db.tableCommand('cancel_request',{id}).catch(()=>{});
        });
        try{
          while(!token.isCancellationRequested&&!disposed){
            id=db.nextRequestId();
            const chunk=decodePage(await db.tableCommand('db_table_page',{...target,request:id,offset:count,limit:100,sort:order,filter:predicate}));
            id=undefined;
            if(token.isCancellationRequested||disposed)return false;
            if(JSON.stringify(chunk.columns)!==JSON.stringify(snapshot.columns))throw new Error('Table columns changed during export.');
            await handle.writeFile(pageCsvBytes(chunk,count===0));
            count+=chunk.rows.length;
            progress.report({message:`${count.toLocaleString()} rows`});
            if(!chunk.hasMore)return true;
            if(!chunk.rows.length)throw new Error('Database server returned an empty intermediate page.');
          }
          return false;
        }catch(error){
          if(token.isCancellationRequested||disposed)return false;
          throw error;
        }finally{cancel.dispose();await handle.close();}
      });
      if(completed&&!disposed){
        await rename(temp,destination.fsPath);
        void vscode.window.showInformationMessage(`VS Code DB: Exported ${count.toLocaleString()} rows.`);
      }
    }finally{await rm(dir,{recursive:true,force:true});}
  }
  const receiver=web.onDidReceiveMessage(async(raw:unknown)=>{
    if(!rec(raw)||disposed)return;
    try{
      if(raw.kind==='ready'){await load(0);return;}
      if(!page||busy||request!==undefined||raw.revision!==pageRevision)return;
      if(raw.kind==='page'){
        const direction=raw.direction;
        if(direction==='next'&&!page.hasMore)return;
        if(direction==='previous'&&!page.offset)return;
        if(direction==='refresh')await load(page.offset);
        else if(direction==='next'||direction==='previous')await load(Math.max(0,page.offset+(direction==='next'?limit:-limit)));
      }else if(raw.kind==='limit'&&(raw.value===25||raw.value===50||raw.value===100)){
        const previous=limit;
        limit=raw.value;
        if(!await load(0))limit=previous;
      }else if(raw.kind==='sort'&&(raw.column===null||typeof raw.column==='string'&&page.columns.some(c=>c.name===raw.column))){
        const previous=sort;
        sort=raw.column===null?undefined:{column:raw.column,descending:sort?.column===raw.column&&!sort.descending};
        if(!await load(0))sort=previous;
      }else if(raw.kind==='reference'&&typeof raw.row==='number'&&Number.isSafeInteger(raw.row)){
        const choices=referencedRows(target,foreignKeys,page,raw.row,source.driver);
        if(!choices.length)throw new Error('This row has no supported non-NULL foreign key values.');
        busy=true;
        try{
          const picked=choices.length===1?choices[0]:(await vscode.window.showQuickPick(choices.map(choice=>({
            label:choice.schema?`${choice.schema}.${choice.table}`:choice.table,
            description:choice.filters.map(filter=>`${filter.column} = ${filter.text}`).join(' · '),
            choice,
          })),{title:'Open referenced rows'}))?.choice;
          if(!picked||disposed){await send({kind:'cancelled'});return;}
          const latest=(await db.sources()).find(item=>item.id===source.id);
          if(JSON.stringify(latest)!==JSON.stringify(source))throw new Error('This connection has changed. Reopen the table to follow its references.');
          const details=await db.tableDetails(source.id,picked.schema,picked.table);
          const columns=details.columns.map(column=>({name:column.name,typeName:column.dataType,primaryKey:column.primaryKey}));
          if(picked.filters.some(filter=>!columns.some(column=>column.name===filter.column&&safeKeyType(column.typeName)))){
            throw new Error('The referenced columns use unsupported types or are unavailable.');
          }
          dataFilter(picked.filters,columns,source.driver);
          if(!disposed)await openTable({...options,schema:picked.schema,table:picked.table,tableKind:'table',related:{filters:picked.filters,columns}});
          await send({kind:'cancelled'});
        }finally{busy=false;}
      }else if(raw.kind==='filter'){
        if(!Array.isArray(raw.filters)||raw.filters.length>12)throw new Error('Invalid filters.');
        const candidate:Predicate[]=raw.filters.map((value:unknown)=>{
          if(!rec(value)||typeof value.column!=='string'||!isFilterOperator(value.op)||typeof value.text!=='string'||(value.end!==undefined&&typeof value.end!=='string'))throw new Error('Invalid filter condition.');
          return {column:value.column,op:value.op,text:value.text,end:value.end};
        });
        dataFilter(candidate,page.columns,source.driver);
        const previous=filter;
        filter=candidate;
        if(!await load(0))filter=previous;
      }else if(raw.kind==='copy'){
        const point=(value:unknown):Coord=>{
          if(!rec(value)||typeof value.row!=='number'||typeof value.column!=='number')throw new Error('Invalid table selection.');
          return {row:value.row,column:value.column};
        };
        if(raw.format!=='tsv'&&raw.format!=='insert')return;
        const text=formatSelection(page,{anchor:point(raw.anchor),focus:point(raw.focus)},raw.format,{dialect:source.driver,schema,table});
        if(text.length>8_000_000)throw new Error('Select fewer cells to copy.');
        await vscode.env.clipboard.writeText(text);
        await send({kind:'copied',message:raw.format==='insert'?'INSERT statements copied. Nothing was executed.':'Selected cells copied as TSV.'});
      }else if(raw.kind==='copySelection'&&isCopyFormat(raw.format)&&Array.isArray(raw.rows)&&Array.isArray(raw.columns)){
        const rows=raw.rows.filter((x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x));
        const columns=raw.columns.filter((x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x));
        const text=formatGridCopy(page,{rows,columns},raw.format as CopyFormat,{dialect:source.driver,schema,table});
        if(text.length>8_000_000)throw new Error('Select fewer cells to copy.');
        await vscode.env.clipboard.writeText(text);
        const sqlMsg=raw.format==='insert'||raw.format==='update'||raw.format==='delete'
          ?`Copied SQL ${raw.format.toUpperCase()} (${rows.length} row(s)). Nothing was executed.`
          :`Copied ${rows.length} row(s) as ${raw.format.toUpperCase()}.`;
        await send({kind:'copied',message:sqlMsg});
      }else if(raw.kind==='copyText'&&typeof raw.text==='string'){
        await vscode.env.clipboard.writeText(raw.text);
        const label=typeof raw.label==='string'?raw.label:'Value';
        await send({kind:'copied',message:`Copied ${label}: ${raw.text.slice(0,80)}`});
      }else if(raw.kind==='ddl'){
        await showTableDdl(options);
      }else if(raw.kind==='csvAll'){
        busy=true;
        try{await exportAll(page);}finally{busy=false;await send({kind:'cancelled'});}
      }else if(raw.kind==='csv'){
        const snapshot=page;
        const file=await vscode.window.showSaveDialog({title:'Export current table page',filters:{CSV:['csv']},defaultUri:vscode.Uri.file(join(homedir(),table.replace(/[^\p{L}\p{N}_ .-]/gu,'_')+'.csv'))});
        if(file)await vscode.workspace.fs.writeFile(file,Buffer.from(pageCsv(snapshot),'utf8'));
      }else if(raw.kind==='save'&&writable&&Array.isArray(raw.changes)){
        if(raw.changes.length>1000)throw new Error('Too many cell changes.');
        const changes:CellChange[]=raw.changes.map((change:unknown)=>{
          if(!rec(change)||typeof change.row!=='number'||!Number.isSafeInteger(change.row)||typeof change.column!=='number'||!Number.isSafeInteger(change.column)||(change.value!==null&&typeof change.value!=='string'))throw new Error('Invalid table edits.');
          return {row:change.row,column:change.column,value:change.value};
        });
        const deleted:unknown[]=Array.isArray(raw.deleted)?raw.deleted:[];
        const rawInserts:unknown[]=Array.isArray(raw.inserts)?raw.inserts:[];
        if(deleted.length>100||rawInserts.length>10)throw new Error('Too many row changes.');
        const deletions=deleted.map(row=>{
          if(typeof row!=='number'||!Number.isSafeInteger(row))throw new Error('Invalid deleted row.');
          return row;
        });
        const inserts=rawInserts.map(entries=>{
          if(!Array.isArray(entries)||entries.length>page!.columns.length)throw new Error('Invalid inserted row.');
          return entries.map((entry:unknown)=>{
            if(!rec(entry)||typeof entry.column!=='number'||!Number.isSafeInteger(entry.column)||typeof entry.value!=='string')throw new Error('Invalid inserted row value.');
            return {column:entry.column,value:entry.value};
          });
        });
        const edits=rowEdits(page,changes,deletions,inserts);
        if(!edits.length){await send({kind:'unchanged'});return;}
        options.beforeWrite?.();
        busy=true;
        try{
          const answer=await vscode.window.showWarningMessage(`Save changes to ${edits.length} row(s) of ${schema}.${table} on ${source.name}? Inserts: ${inserts.length}; deletes: ${deletions.length}.`,{modal:true},'Save changes');
          if(disposed||answer!=='Save changes'){await send({kind:'cancelled'});return;}
          const latest=(await db.sources()).find(s=>s.id===source.id);
          if(!latest||latest.readOnly||JSON.stringify(latest)!==JSON.stringify(source))throw new Error('This connection has changed. Reopen the table before saving.');
          const expected=page;
          const current=decodePage(await db.tableCommand('db_table_page',{
            ...target,request:db.nextRequestId(),offset:expected.offset,limit,sort:sortOrder(expected.columns),
            filter:dataFilter(filter,expected.columns,source.driver)
          }));
          const changed=new Set([...changes.map(c=>c.row),...deletions]);
          if(JSON.stringify(current.columns)!==JSON.stringify(expected.columns)||
            [...changed].some(row=>JSON.stringify(current.rows[row])!==JSON.stringify(expected.rows[row]))) {
            throw new Error('Table data changed after loading. Discard staged changes and refresh before editing again.');
          }
          if(disposed)return;
          options.beforeWrite?.();
          const affected=await db.tableCommand('db_apply_edits',{...target,edits});
          if(affected!==edits.length)void vscode.window.showWarningMessage(`Database server reported ${String(affected)} affected row(s) for ${edits.length} staged row(s). Review the refreshed data.`);
          await load(page.offset);
        }finally{busy=false;}
      }
    }catch(error){await send({kind:'error',message:report(error)});}
  });
  panel.onDidDispose(()=>{
    disposed=true;seq++;receiver.dispose();
    if(request!==undefined)void db.tableCommand('cancel_request',{id:request}).catch(()=>{});
  });
  web.html=`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src 'nonce-${nonce}'"><link rel="stylesheet" href="${resource('results.css')}"></head><body><div id="root" data-table></div><script nonce="${nonce}" src="${resource('results.js')}" defer></script></body></html>`;
}
