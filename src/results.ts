import * as vscode from 'vscode';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,open,rename,rm} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {homedir} from 'node:os';
import {type Driver,type Outcome,type Grid,record} from './sidecar';
import {withDelayedProgress} from './progress';
import {cellDetail,csvRow,gridToJson,gridToMarkdown,sliceGrid,snapshotWeight} from './result-model';
import {formatGridCopy,inferTableFromSql,isCopyFormat} from './grid-copy';
import {resultEditCells,resultEditTarget,resultSelect,resultRowEdits,resultDeleteKeys,resultValueType,type ResultEditContext,type ResultEditTarget} from './result-edit';
import {extractResult,extractors,isExtractor} from './result-extract';
import type {CellChange,TableData} from './table-model';

type RowsOutcome=Extract<Outcome,{kind:'rows'}>;
type Run={id:string;when:number;source:string;driver:Driver;pins:Set<number>;hidden:Set<number>;titles:Map<number,string>;outcomes:Outcome[];weight:number;
  metadata?:Awaited<ReturnType<typeof resultEditTarget>>;
  refresh?:ResultEditContext;editing?:{context:ResultEditContext;select:NonNullable<ReturnType<typeof resultSelect>>}};
type ResultEdit=ReturnType<typeof resultEditCells>&{id:string;target:ResultEditTarget;data:TableData;keys:ReturnType<typeof resultDeleteKeys>;dirty:boolean};
type OutputLine={when:number;sql:string;source:string;result:string;failed:boolean};
type View={output:OutputLine[];openEditor?:()=>Promise<void>;label:string;owner:string;runs:Run[];runId?:string;statement:number;page:number;pageSize:number;busy:boolean;closed:boolean;edit?:ResultEdit};
const CAPTURE_BUDGET=100*1024*1024;
const PIN_LIMIT=12;
const MAX_VIEWS=12;
const integer=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value);
const explain=(error:unknown)=>error instanceof Error?error.message:String(error);

export class ResultWorkbench implements vscode.Disposable,vscode.WebviewViewProvider {
  readonly #views=new Map<string,View>();
  readonly #metadataCache=new Map<string,{at:number;value:Awaited<ReturnType<typeof resultEditTarget>>}>();
  readonly #registration:vscode.Disposable;
  #panel?:vscode.WebviewView;
  #active?:View;
  #ready=false;
  constructor(private readonly context:vscode.ExtensionContext) {
    this.#registration=vscode.window.registerWebviewViewProvider('vscode-db.results',this,{
      webviewOptions:{retainContextWhenHidden:true}
    });
  }
  get visible(){return this.#ready&&this.#panel?.visible===true;}
  #remove(view:View){
    view.closed=true;
    view.runs=[];
    this.#views.delete(view.owner);
  }
  follow(owner:string){
    const target=this.#views.get(owner);
    if(!target||target===this.#active)return;
    this.#active=target;
    return this.#publish(target);
  }
  #log(view:View,source:string,outcomes:Outcome[]){
    for(const item of outcomes){
      let result:string;
      if(item.kind==='error')result=item.message;
      else if(item.kind==='affected')result=`${item.count} rows affected · ${Math.round(item.elapsedMs)} ms`;
      else result=`${item.grid.rows.length}${item.grid.hasMore?'+':''} rows · ${Math.round(item.grid.elapsedMs)} ms`;
      view.output.push({when:Date.now(),source,sql:item.sql.slice(0,8000),result,failed:item.kind==='error'});
    }
    view.output=view.output.slice(-100);
  }
  async show(owner:string,label:string,source:string,outcomes:Outcome[],pageSize=100,driver:Driver='postgres',editing?:ResultEditContext,openEditor?:()=>Promise<void>) {
    let view=this.#views.get(owner);
    if(view?.edit?.dirty){
      const edit=view.edit;
      const answer=await vscode.window.showWarningMessage('Discard pending SQL result changes and show the new result?',{modal:true},'Discard changes');
      if(answer!=='Discard changes'||view.edit!==edit||view.closed)return;
    }
    const weight=snapshotWeight(outcomes);
    if(weight>CAPTURE_BUDGET)throw new Error('The captured result was too large to display safely. Reduce the capture row or cell limit.');
    if(!view&&this.#views.size>=MAX_VIEWS){
      const disposable=[...this.#views.values()].find(x=>!x.busy&&!x.edit?.dirty&&!x.runs.some(run=>run.pins.size));
      if(!disposable)throw new Error('Too many open SQL result views. Close an unused view or unpin a result.');
      this.#remove(disposable);
    }

    const others=[...this.#views.values()].filter(x=>x!==view);
    const pinned=view?.runs.filter(x=>x.pins.size)??[];
    const globalWeight=()=>others.filter(x=>!x.closed).flatMap(x=>x.runs).concat(pinned).reduce((sum,x)=>sum+x.weight,0);
    while(globalWeight()+weight>CAPTURE_BUDGET){
      const candidate=others.find(x=>!x.closed&&!x.busy&&!x.edit?.dirty&&!x.runs.some(run=>run.pins.size));
      if(!candidate)throw new Error('Pinned results exceed the result memory budget. Unpin or close some results.');
      this.#remove(candidate);
    }
    const [outcome]=outcomes;
    const select=editing&&outcomes.length===1&&outcome?.kind==='rows'
      ?resultSelect(outcome.sql,driver):undefined;
    const run:Run={id:randomUUID(),when:Date.now(),source,driver,pins:new Set(),hidden:new Set(),titles:new Map(),outcomes,weight,
      refresh:select?editing:undefined,
      editing:editing&&select&&!editing.source.readOnly&&driver!=='clickhouse'?{context:editing,select}:undefined};
    if(!view){
      view={label,owner,output:[],runs:[],statement:0,page:0,pageSize,busy:false,closed:false};
      this.#views.set(owner,view);
    }
    for(const previous of pinned){
      previous.outcomes.forEach((_,index)=>{if(!previous.pins.has(index))previous.hidden.add(index);});
    }
    view.openEditor=openEditor;
    this.#log(view,source,outcomes);
    view.runs=[run,...pinned];
    view.runId=run.id;
    view.statement=Math.max(0,outcomes.findIndex(item=>item.kind==='rows'));
    view.page=0;
    view.edit=undefined;
    view.pageSize=Math.min(500,Math.max(1,Math.floor(pageSize)||100));
    this.#active=view;
    if(this.#panel)this.#panel.show(true);
    else await vscode.commands.executeCommand('vscode-db.results.focus',{preserveFocus:true});
    await this.#publish(view);
  }
  resolveWebviewView(panel:vscode.WebviewView) {
    this.#panel=panel;
    this.#ready=false;
    const dist=vscode.Uri.joinPath(this.context.extensionUri,'dist');
    panel.webview.options={enableScripts:true,localResourceRoots:[dist]};
    const listener=panel.webview.onDidReceiveMessage((message:unknown)=>{
      if(record(message)&&message.kind==='ready')this.#ready=true;
      if(this.#active)return this.#receive(this.#active,message);
    });
    panel.onDidDispose(()=>{
      listener.dispose();
      if(this.#panel===panel){
        this.#panel=undefined;
        this.#ready=false;
      }
    });
    const nonce=randomBytes(24).toString('base64');
    const resource=(file:string)=>panel.webview.asWebviewUri(vscode.Uri.joinPath(dist,file));
    panel.webview.html=`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>SQL results</title>
<link rel="stylesheet" href="${resource('results.css')}"></head><body><div id="root"></div>
<script nonce="${nonce}" src="${resource('results.js')}" defer></script></body></html>`;
  }
  #run(view:View){return view.runs.find(x=>x.id===view.runId);}
  #post(view:View,message:unknown){
    if(view===this.#active)return this.#panel?.webview.postMessage(message);
  }
  async #publish(view:View) {
    if(view.closed||view!==this.#active||!this.#ready||!this.#panel)return;
    const documents=[...this.#views.values()].map(doc=>({
      label:doc.label,runId:doc.runId,editId:doc.edit?.id,source:this.#run(doc)?.source
    }));
    const run=this.#run(view);
    const item=run?.outcomes[view.statement];
    const runs=view.runs.map(({id,when,source,pins})=>({id,when,source,pinned:pins.has(view.statement)}));
    const tabs=view.runs.flatMap(current=>current.outcomes.flatMap((outcome,index)=>{
      if(current.hidden.has(index)||outcome.kind!=='rows')return [];
      return [{id:current.id,statement:index,pinned:current.pins.has(index),name:current.titles.get(index),sql:outcome.sql.slice(0,1000)}];
    }));
    if(!run||!item){await this.#post(view,{kind:'state',documents,runs,busy:view.busy});return;}
    const range=item.kind==='rows'?sliceGrid(item.grid,view.page,view.pageSize):undefined;
    if(range&&item.kind==='rows'){
      view.page=range.index;
      let remaining=4_000_000;
      for(const [i,row] of range.rows.entries()){
        for(const [j,cell] of row.entries()){
          if(!cell.expand)continue;
          const value=item.grid.rows[range.offset+i][j];
          if(value!==null&&value.length<=remaining){
            cell.value=value;
            remaining-=value.length;
          }
        }
      }
    }
    const detail=item.kind==='rows'?{
      kind:'rows',columns:item.grid.columns,...range,
      hasMore:item.grid.hasMore,cutCount:item.grid.truncated,elapsedMs:item.grid.elapsedMs,
      editable:Boolean(run.editing),refreshable:Boolean(run.refresh),
      keys:run.metadata?.columns.map(column=>column.primaryKey),
      edit:view.edit&&{id:view.edit.id,cells:view.edit.cells,reasons:view.edit.reasons,
        columns:view.edit.data.columns.map(column=>({...column,insertable:!column.generated&&column.resultKey!=='original'&&resultValueType(column.typeName,run.driver)})),
        deletable:view.edit.keys.map(Boolean)}
    }:item.kind==='error'?{kind:'error',message:item.message}:{kind:'affected',count:item.count,elapsedMs:item.elapsedMs};
    const statuses=run.outcomes.map(o=>o.kind);
    const failed=run.outcomes.filter(o=>o.kind==='error').length;
    const totalAffected=run.outcomes.reduce((sum,o)=>sum+(o.kind==='affected'?o.count:0),0);
    await this.#post(view,{
      kind:'state',documents,runs,tabs,output:view.output,canOpen:!!view.openEditor,runId:run.id,statement:view.statement,count:run.outcomes.length,
      statuses,batchSummary:{total:run.outcomes.length,succeeded:run.outcomes.length-failed,failed,totalAffected},
      pageSize:view.pageSize,sql:item.sql.slice(0,8000)+(item.sql.length>8000?'\n…':''),busy:view.busy,detail
    });
  }
  async #receive(view:View,message:unknown) {
    if(view.closed||!record(message))return;
    try{
      if(message.kind==='ready'){await this.#publish(view);return;}
      if(message.kind==='document'){
        const target=[...this.#views.values()].find(item=>item.runId===message.id);
        if(target){
          this.#active=target;
          await this.#publish(target);
        }
        return;
      }
      if(message.kind==='openEditor'&&message.runId===view.runId){await view.openEditor?.();return;}
      if(view.busy)return;
      if(message.kind==='clearOutput'&&message.runId===view.runId){
        view.output=[];
        await this.#publish(view);
        return;
      }
      if(message.kind==='dirty'&&view.edit&&message.editId===view.edit.id){
        view.edit.dirty=message.dirty===true;
        return;
      }
      if(view.edit&&typeof message.kind==='string'&&['run','close','statement','page','refresh'].includes(message.kind)){
        if(view.edit.dirty||message.runId!==view.runId)return;
        view.edit=undefined;
      }
      if(message.kind==='run'){
        const target=view.runs.find(x=>x.id===message.id);
        const index=integer(message.statement)?message.statement:0;
        if(target?.outcomes[index]&&!target.hidden.has(index)){
          view.runId=target.id;view.statement=index;view.page=0;
          await this.#publish(view);
        }
        return;
      }
      const run=this.#run(view);
      if(!run||message.runId!==run.id)return;
      if(message.kind==='close'){
        this.#remove(view);
        this.#active=[...this.#views.values()].at(-1);
        if(this.#active)await this.#publish(this.#active);
        else await this.#panel?.webview.postMessage({kind:'state',documents:[],runs:[],busy:false});
        return;
      }
      if(message.kind==='tab'||message.kind==='pin'){
        const target=message.kind==='pin'?run:view.runs.find(candidate=>candidate.id===message.id);
        const index=message.kind==='pin'?view.statement:message.index;
        if(!target||!integer(index)||target.outcomes[index]?.kind!=='rows'||target.hidden.has(index))return;
        if(message.kind==='pin'||message.action==='pin'){
          const count=[...this.#views.values()].flatMap(x=>x.runs).reduce((n,x)=>n+x.pins.size,0);
          if(target.pins.has(index))target.pins.delete(index);
          else if(count>=PIN_LIMIT)throw new Error('Unpin a result before pinning another one.');
          else target.pins.add(index);
        }else if(message.action==='rename'&&typeof message.name==='string'){
          const name=message.name.trim().slice(0,100);
          if(name)target.titles.set(index,name);
          else target.titles.delete(index);
        }else if(message.action==='close'||message.action==='others'||message.action==='all'){
          const action=message.action;
          const closing=(candidate:Run,i:number)=>{
            const same=candidate===target&&i===index;
            return action==='all'||(action==='close'?same:!same);
          };
          if(view.edit?.dirty&&closing(run,view.statement))throw new Error('Submit or revert changes before closing this result.');
          for(const candidate of view.runs){
            candidate.outcomes.forEach((_,i)=>{
              if(closing(candidate,i)){candidate.hidden.add(i);candidate.pins.delete(i);}
            });
          }
          if(run.hidden.has(view.statement)){
            view.edit=undefined;
            view.page=0;
            for(const candidate of view.runs){
              const next=candidate.outcomes.findIndex((item,i)=>item.kind==='rows'&&!candidate.hidden.has(i));
              if(next>=0){view.runId=candidate.id;view.statement=next;break;}
            }
          }
          view.runs=view.runs.filter(candidate=>candidate.id===view.runId||candidate.hidden.size<candidate.outcomes.length);
        }
        await this.#publish(view);
        return;
      }
      if(message.kind==='statement'&&integer(message.statement)&&message.statement>=0&&message.statement<run.outcomes.length){
        view.statement=message.statement;view.page=0;await this.#publish(view);return;
      }
      const result=run.outcomes[view.statement];
      if(result?.kind!=='rows'||message.statement!==view.statement)return;
      if(message.kind==='metadata'&&run.refresh){
        const select=resultSelect(result.sql,run.driver);
        if(!select)return;
        const identity={kind:'metadata',runId:run.id,statement:view.statement};
        try{
          const ctx=run.refresh;
          if(ctx.db.revision!==ctx.revision)throw new Error('The database connection changed. Rerun the SELECT before editing.');
          const cacheKey=JSON.stringify([ctx.db.revision,ctx.db.catalogRevision,ctx.source.id,ctx.schema??null,select,result.grid.columns]);
          const cached=this.#metadataCache.get(cacheKey);
          let metadata:Awaited<ReturnType<typeof resultEditTarget>>;
          if(cached&&Date.now()-cached.at<30_000){
            metadata=cached.value;
          }else{
            metadata=await resultEditTarget(ctx,select,result.grid);
            if(this.#metadataCache.size>=64){
              const oldest=this.#metadataCache.keys().next().value;
              if(oldest!==undefined)this.#metadataCache.delete(oldest);
            }
            this.#metadataCache.set(cacheKey,{at:Date.now(),value:metadata});
          }
          if(run.outcomes[identity.statement]!==result)return;
          run.metadata=metadata;
          await this.#post(view,{...identity,keys:metadata.columns.map(column=>column.primaryKey),updatesOnly:metadata.columns.some(c=>c.resultKey==='original')});
        }catch(error){
          await this.#post(view,{...identity,reason:explain(error)});
        }
        return;
      }
      if(message.kind==='page'){
        if(message.direction==='next')view.page++;
        else if(message.direction==='previous')view.page--;
        else if(message.direction==='first')view.page=0;
        else if(message.direction==='last')view.page=Math.max(0,Math.ceil(result.grid.rows.length/view.pageSize)-1);
        else if(integer(message.size)&&message.size>=1&&message.size<=500){
          view.page=Math.floor(view.page*view.pageSize/message.size);
          view.pageSize=message.size;
        }
        await this.#publish(view);return;
      }
      if(message.kind==='extract'&&isExtractor(message.format)){
        const {format,scope,action}=message;
        const {grid}=result;
        const chosen=scope==='capture'?undefined:message.rows;
        if(scope!=='capture'&&(!Array.isArray(chosen)||!chosen.every(r=>integer(r)&&r>=0&&r<grid.rows.length)||new Set(chosen).size!==chosen.length)){
          throw new Error('Invalid result export selection.');
        }
        const layout={header:message.header===true,rowHeader:message.rowHeader===true,transpose:message.transpose===true};
        if(action==='file'&&format==='csv'&&layout.header&&!layout.rowHeader&&!layout.transpose&&scope==='capture'){
          await this.#export(view,grid,0,grid.rows.length,true);
          return;
        }
        const indices=Array.isArray(chosen)?new Set(chosen):undefined;
        const cut=grid.cutCells.some(c=>!indices||indices.has(c.row));
        const [label,extension]=extractors[format];
        if(action!=='preview'&&(cut||(!indices&&grid.hasMore))){
          if(cut&&extension==='sql')throw new Error('SQL export requires complete cell values.');
          const answer=await vscode.window.showWarningMessage('This result is partial. Export captured data only?',{modal:true},'Export captured data');
          if(answer!=='Export captured data'||view.closed)return;
        }
        const rows=Array.isArray(chosen)?chosen.map(i=>grid.rows[i]):grid.rows;
        const metadata=extension==='sql'?run.metadata:undefined;
        const data={columns:metadata?.columns??grid.columns,rows:action==='preview'?rows.slice(0,10):rows};
        const target=metadata?.target??inferTableFromSql(result.sql);
        const text=extractResult(data,format,{dialect:run.driver,...target},layout);
        if(action==='preview'){
          await this.#post(view,{kind:'preview',request:message.request,text:text.slice(0,8000),count:rows.length});
        }else if(action==='copy'){
          if(text.length>8_000_000)throw new Error('Select fewer rows to copy.');
          await vscode.env.clipboard.writeText(text);
          await this.#post(view,{kind:'copied',message:`Copied ${rows.length} rows as ${label}.`});
        }else if(action==='file'){
          const dest=await vscode.window.showSaveDialog({title:'Export Data',filters:{[label]:[extension]},
            defaultUri:vscode.Uri.file(join(homedir(),'query-results.'+extension))});
          if(dest&&!view.closed){
            await vscode.workspace.fs.writeFile(dest,Buffer.from(text,'utf8'));
            void vscode.window.showInformationMessage(`VS Code DB: Exported ${rows.length} rows as ${label}.`);
          }
        }
        return;
      }
      if(message.kind==='refresh'&&run.refresh){
        view.busy=true;
        try{
          await this.#publish(view);
          await this.#checkConnection(run.refresh);
          await this.#refresh(view,run,result,run.refresh);
        }finally{view.busy=false;await this.#publish(view);}
      }else if(message.kind==='edit'&&run.editing&&!view.edit){
        await this.#beginEdit(view,run,result,run.editing);
      }else if(message.kind==='discardEdits'&&view.edit&&message.editId===view.edit.id){
        view.edit=undefined;
        await this.#publish(view);
      }else if(message.kind==='saveEdits'&&view.edit&&message.editId===view.edit.id&&run.editing){
        await this.#saveEdits(view,run,result,view.edit,run.editing,message);
      }else if((message.kind==='cell'||message.kind==='inspect')&&integer(message.row)&&integer(message.column)){
        const detail=cellDetail(result.grid,message.row,message.column);
        await this.#post(view,{kind:message.kind,runId:run.id,statement:view.statement,row:message.row,column:message.column,...detail});
      }else if(message.kind==='copySelection'&&isCopyFormat(message.format)&&Array.isArray(message.rows)&&Array.isArray(message.columns)){
        const rows=[...new Set(message.rows.filter(integer))];
        if(rows.some(i=>i<0||i>=result.grid.rows.length))throw new Error('Invalid result row.');
        const columns=message.columns.filter(integer);
        const sql=['insert','update','delete','where'].includes(message.format);
        if(sql&&result.grid.cutCells.some(cell=>rows.includes(cell.row)))throw new Error('SQL copy requires complete cell values.');
        const metadata=sql?run.metadata:undefined;
        const target=metadata?.target??inferTableFromSql(result.sql);
        const ordered={columns:metadata?.columns??result.grid.columns,rows:rows.map(i=>result.grid.rows[i])};
        const text=formatGridCopy(ordered,{rows:rows.map((_,i)=>i),columns},message.format,{dialect:run.driver,...target});
        if(text.length>8_000_000)throw new Error('Select fewer cells to copy.');
        await vscode.env.clipboard.writeText(text);
        const sqlMsg=message.format==='insert'||message.format==='update'||message.format==='delete'
          ?`Copied SQL ${message.format.toUpperCase()} (${rows.length} row(s)). Nothing was executed.`
          :`Copied ${rows.length} row(s) as ${message.format.toUpperCase()}.`;
        await this.#post(view,{kind:'copied',message:sqlMsg});
      }else if(message.kind==='copyText'&&typeof message.text==='string'){
        await vscode.env.clipboard.writeText(message.text);
        const label=typeof message.label==='string'?message.label:'Value';
        await this.#post(view,{kind:'copied',message:`Copied ${label}: ${message.text.slice(0,80)}`});
      }else if(message.kind==='copy'&&message.format==='insert'){
        const {offset,rows:pageRows}=sliceGrid(result.grid,view.page,view.pageSize);
        if(!pageRows.length)return;
        if(result.grid.cutCells.some(cell=>cell.row>=offset&&cell.row<offset+pageRows.length)){
          throw new Error('The current page contains truncated values. Rerun the query with a higher cell capture limit to copy INSERT SQL.');
        }
        const rows=pageRows.map((_,i)=>offset+i);
        const columns=result.grid.columns.map((_,i)=>i);
        const target={dialect:run.driver,...inferTableFromSql(result.sql)};
        const text=formatGridCopy(result.grid,{rows,columns},'insert',target);
        if(text.length>8_000_000)throw new Error('Reduce the result page size to copy INSERT SQL.');
        await vscode.env.clipboard.writeText(text);
        void vscode.window.showInformationMessage('VS Code DB: Copied current page as INSERT SQL.');
      }else if(message.kind==='copy'&&(message.format==='json'||message.format==='markdown')){
        const page=sliceGrid(result.grid,view.page,view.pageSize);
        const start=page.offset,end=page.offset+page.rows.length;
        const text=message.format==='json'?gridToJson(result.grid,start,end):gridToMarkdown(result.grid,start,end);
        await vscode.env.clipboard.writeText(text);
        void vscode.window.showInformationMessage(`VS Code DB: Copied current page as ${message.format==='json'?'JSON':'Markdown'}.`);
      }else if(message.kind==='exportJson'&&(message.scope==='page'||message.scope==='capture')){
        const page=sliceGrid(result.grid,view.page,view.pageSize);
        const start=message.scope==='page'?page.offset:0;
        const end=message.scope==='page'?page.offset+page.rows.length:result.grid.rows.length;
        const dest=await vscode.window.showSaveDialog({
          title:message.scope==='capture'?'Export captured result as JSON':'Export current page as JSON',
          filters:{JSON:['json']},defaultUri:vscode.Uri.file(join(homedir(),'query-results.json'))
        });
        if(dest&&!view.closed){
          await vscode.workspace.fs.writeFile(dest,Buffer.from(gridToJson(result.grid,start,end),'utf8'));
          void vscode.window.showInformationMessage(`VS Code DB: Exported ${(end-start).toLocaleString()} row(s) as JSON.`);
        }
      }else if(message.kind==='csv'&&(message.scope==='page'||message.scope==='capture')){
        const page=sliceGrid(result.grid,view.page,view.pageSize);
        const start=message.scope==='page'?page.offset:0;
        const end=message.scope==='page'?page.offset+page.rows.length:result.grid.rows.length;
        view.busy=true;
        try{
          await this.#publish(view);
          await this.#export(view,result.grid,start,end,message.scope==='capture');
        }finally{view.busy=false;await this.#publish(view);}
      }
    }catch(error){
      if(view.closed)return;
      if(message.kind==='extract'&&message.action==='preview'){
        await this.#post(view,{kind:'preview',request:message.request,error:explain(error)});
      }else await this.#post(view,{kind:'error',message:explain(error)});
    }
  }
  async #checkConnection(context:ResultEditContext) {
    const {db,source,revision}=context;
    context.beforeWrite();
    if(db.revision!==revision||!await db.connected(source.id)){
      throw new Error('The database connection changed. Rerun the SELECT before editing.');
    }
    const latest=(await db.sources()).find(candidate=>candidate.id===source.id);
    if(!latest||JSON.stringify(latest)!==JSON.stringify(source)){
      throw new Error('The database connection changed. Rerun the SELECT before editing.');
    }
  }
  async #beginEdit(view:View,run:Run,result:RowsOutcome,editing:NonNullable<Run['editing']>) {
    const {context,select}=editing;
    view.busy=true;
    try{
      await this.#publish(view);
      await this.#checkConnection(context);
      const {target,columns}=await resultEditTarget(context,select,result.grid);
      if(view.closed||view.runId!==run.id)return;
      const {offset,rows}=sliceGrid(result.grid,view.page,view.pageSize);
      const data={columns,offset,rows:result.grid.rows.slice(offset,offset+rows.length),hasMore:result.grid.hasMore};
      const {cells,reasons}=resultEditCells(data,result.grid,run.driver);
      run.metadata={target,columns};
      view.edit={id:randomUUID(),target,data,cells,reasons,keys:resultDeleteKeys(data,result.grid,run.driver),dirty:false};
    }finally{
      view.busy=false;
      await this.#publish(view);
    }
  }
  async #saveEdits(view:View,run:Run,result:RowsOutcome,edit:ResultEdit,editing:NonNullable<Run['editing']>,messageData:Record<string,unknown>) {
    const {changes:input,deleted=[],added=[]}=messageData;
    const {context,select}=editing;
    if(!Array.isArray(added)||!added.every(integer))throw new Error('Invalid result additions.');
    if(!Array.isArray(deleted)||!deleted.every(integer))throw new Error('Invalid result deletions.');
    if(!Array.isArray(input)||(!input.length&&!deleted.length)||input.length>1000)throw new Error('Submit between 1 and 1000 cell changes at a time.');
    const changes=input.map((change:unknown):CellChange=>{
      if(!record(change)||!integer(change.row)||!integer(change.column)||(change.value!==null&&typeof change.value!=='string')){
        throw new Error('Invalid result edits.');
      }
      return {row:change.row,column:change.column,value:change.value};
    });
    const {updates,deletions,inserts}=resultRowEdits(edit.data,edit.cells,edit.keys,changes,deleted,added,run.driver);
    const edits=[...updates,...deletions,...inserts];
    if(!edits.length)return;
    const {db,source}=context;
    const {target}=edit;
    const table=`${target.schema}.${target.table}`;
    view.busy=true;
    let message:string|undefined;
    let warning:string|undefined;
    try{
      await this.#publish(view);
      const answer=await vscode.window.showWarningMessage(
        `Save changes to ${edits.length} row(s) of ${table} on ${source.name}? (${updates.length} updates, ${inserts.length} inserts, ${deletions.length} deletes)`,{modal:true},'Save changes'
      );
      if(answer!=='Save changes'||view.closed||view.edit!==edit)return;
      await this.#checkConnection(context);
      const current=await resultEditTarget(context,select,result.grid);
      if(JSON.stringify(current)!==JSON.stringify({target,columns:edit.data.columns})){
        throw new Error('The table structure changed. Rerun the SELECT before editing.');
      }
      await this.#checkConnection(context);
      if(view.closed||view.edit!==edit)return;
      context.beforeWrite();
      if(db.revision!==context.revision)throw new Error('The database connection changed. Rerun the SELECT before editing.');
      const resultKey=current.columns.filter(c=>c.resultKey==='key').map(c=>c.name);
      const affected=run.driver==='mysql'||run.driver==='sqlite'
        ?await db.tableCommand('db_apply_result_edits',{...target,edits,resultKey})
        :await db.tableCommand('db_apply_edits',{...target,edits});
      if(view.edit===edit)view.edit=undefined;
      run.editing=undefined;
      if(typeof affected!=='number'||!Number.isSafeInteger(affected)||affected<0||affected>edits.length){
        throw new Error('The save returned an unexpected row count. Rerun the SELECT to verify the database before editing again.');
      }
      context.onSaved(target,affected);
      if(affected!==edits.length){
        warning=`Database server reported ${affected} changed row(s) for ${edits.length} staged row(s). Review the refreshed result.`;
      }else message=`Saved changes to ${affected} row(s) of ${table}.`;
      if(view.closed||!view.runs.includes(run))return;
      try{
        await this.#refresh(view,run,result,context);
        run.editing=editing;
      }catch(error){
        warning=`Database server reported ${affected} changed row(s), but refreshing failed: ${explain(error)} Rerun the SELECT before editing again.`;
      }
    }finally{
      view.busy=false;
      await this.#publish(view);
    }
    if(view.closed||view.runId!==run.id)return;
    if(warning)await this.#post(view,{kind:'error',message:warning});
    else if(message)await this.#post(view,{kind:'copied',message});
  }
  async #refresh(view:View,run:Run,result:RowsOutcome,context:ResultEditContext){
    context.beforeWrite();
    const grid=await context.refresh(result.sql);
    if(view.closed||!view.runs.includes(run))return;
    const outcome:RowsOutcome={...result,grid};
    const weight=snapshotWeight([outcome]);
    const otherWeight=[...this.#views.values()].reduce((total,currentView)=>
      total+currentView.runs.reduce((sum,currentRun)=>currentRun===run?sum:sum+currentRun.weight,0),0);
    if(weight+otherWeight>CAPTURE_BUDGET)throw new Error('The refreshed result exceeds the result memory budget.');
    this.#log(view,run.source,[outcome]);
    run.metadata=undefined;
    run.outcomes=[outcome];
    run.weight=weight;
  }
  async #export(view:View,grid:Grid,start:number,end:number,all:boolean) {
    if((all&&grid.hasMore)||grid.cutCells.some(x=>x.row>=start&&x.row<end)){
      const answer=await vscode.window.showWarningMessage('This result is partial: some rows or cell values exceeded the capture limit. Export the captured values only?',{modal:true},'Export captured data');
      if(answer!=='Export captured data'||view.closed)return;
    }
    const destination=await vscode.window.showSaveDialog({title:all?'Export captured query result':'Export current query page',filters:{CSV:['csv']},defaultUri:vscode.Uri.file(join(homedir(),'query-results.csv'))});
    if(!destination||view.closed)return;
    if(destination.scheme!=='file')throw new Error('Query CSV export requires a local filesystem destination.');
    const tempDir=await mkdtemp(join(dirname(destination.fsPath),'.vscode-db-result-'));
    const temp=join(tempDir,'query.csv');
    try{
      const written=await withDelayedProgress({title:'Exporting SQL results',cancellable:true,delayMs:300},async(_progress,token)=>{
        const file=await open(temp,'wx',0o600);
        try{
          let chunk=csvRow(grid.columns.map(x=>x.name));
          for(let row=start;row<end;row++){
            if(token.isCancellationRequested||view.closed)return false;
            chunk+=csvRow(grid.rows[row]);
            if(chunk.length>=65536){
              await file.writeFile(chunk,'utf8');
              chunk='';
            }
          }
          if(chunk.length&&!token.isCancellationRequested&&!view.closed){
            await file.writeFile(chunk,'utf8');
          }
          return !token.isCancellationRequested&&!view.closed;
        }finally{await file.close();}
      });
      if(written&&!view.closed){
        await rename(temp,destination.fsPath);
        void vscode.window.showInformationMessage(`VS Code DB: Exported ${(end-start).toLocaleString()} captured rows.`);
      }
    }finally{await rm(tempDir,{recursive:true,force:true});}
  }
  dispose(){
    this.#registration.dispose();
    for(const view of this.#views.values())this.#remove(view);
    this.#active=undefined;
  }
}
