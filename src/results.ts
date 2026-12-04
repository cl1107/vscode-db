import * as vscode from 'vscode';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,open,rename,rm} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {homedir} from 'node:os';
import {type Driver,type Outcome,type Grid,record} from './sidecar';
import {cellDetail,csvRow,gridToJson,gridToMarkdown,sliceGrid,snapshotWeight} from './result-model';
import {formatGridCopy,inferTableFromSql,isCopyFormat,type CopyFormat} from './grid-copy';

type Run={id:string;when:number;source:string;driver:Driver;pinned:boolean;outcomes:Outcome[];weight:number};
type View={panel:vscode.WebviewPanel;owner:string;runs:Run[];runId?:string;statement:number;page:number;pageSize:number;busy:boolean;closed:boolean};
const CAPTURE_BUDGET=100*1024*1024;
const PIN_LIMIT=12;
const MAX_VIEWS=12;
const integer=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value);
const explain=(error:unknown)=>error instanceof Error?error.message:String(error);

export class ResultWorkbench implements vscode.Disposable {
  readonly #views=new Map<string,View>();
  constructor(private readonly context:vscode.ExtensionContext) {}
  show(owner:string,label:string,source:string,outcomes:Outcome[],pageSize=100,driver:Driver='postgres') {
    let view=this.#views.get(owner);
    const weight=snapshotWeight(outcomes);
    if(weight>CAPTURE_BUDGET)throw new Error('The captured result was too large to display safely. Reduce the capture row or cell limit.');
    if(!view&&this.#views.size>=MAX_VIEWS){
      const disposable=[...this.#views.values()].find(x=>!x.busy&&!x.runs.some(run=>run.pinned));
      if(!disposable)throw new Error('Too many open SQL result views. Close an unused view or unpin a result.');
      disposable.panel.dispose();
    }
    if(!view)view=this.#create(owner,label,pageSize);
    const others=[...this.#views.values()].filter(x=>x!==view);
    const pinned=view.runs.filter(x=>x.pinned);
    const globalWeight=()=>others.filter(x=>!x.closed).flatMap(x=>x.runs).concat(pinned).reduce((sum,x)=>sum+x.weight,0);
    while(globalWeight()+weight>CAPTURE_BUDGET){
      const candidate=others.find(x=>!x.closed&&!x.busy&&!x.runs.some(run=>run.pinned));
      if(!candidate)throw new Error('Pinned results exceed the result memory budget. Unpin or close some results.');
      candidate.panel.dispose();
    }
    const run:Run={id:randomUUID(),when:Date.now(),source,driver,pinned:false,outcomes,weight};
    view.runs=[run,...pinned];
    view.runId=run.id;view.statement=0;view.page=0;
    view.pageSize=Math.min(500,Math.max(1,Math.floor(pageSize)||100));
    view.panel.reveal(undefined,true);
    void this.#publish(view).catch(()=>{});
  }
  #create(owner:string,label:string,pageSize:number) {
    const dist=vscode.Uri.joinPath(this.context.extensionUri,'dist');
    const panel=vscode.window.createWebviewPanel('vscode-db.results',label==='SQL Results'?label:`${label} · SQL Results`,vscode.ViewColumn.Beside,{
      enableScripts:true,localResourceRoots:[dist],retainContextWhenHidden:true
    });
    const view:View={panel,owner,runs:[],statement:0,page:0,pageSize,busy:false,closed:false};
    this.#views.set(owner,view);
    const listener=panel.webview.onDidReceiveMessage((message:unknown)=>void this.#receive(view,message));
    panel.onDidDispose(()=>{listener.dispose();view.closed=true;view.runs=[];this.#views.delete(owner);});
    const nonce=randomBytes(24).toString('base64');
    const resource=(file:string)=>panel.webview.asWebviewUri(vscode.Uri.joinPath(dist,file));
    panel.webview.html=`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}'">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>SQL results</title>
<link rel="stylesheet" href="${resource('results.css')}"></head><body><div id="root"></div>
<script nonce="${nonce}" src="${resource('results.js')}" defer></script></body></html>`;
    return view;
  }
  #run(view:View){return view.runs.find(x=>x.id===view.runId);}
  async #publish(view:View) {
    if(view.closed)return;
    const run=this.#run(view);
    const item=run?.outcomes[view.statement];
    const runs=view.runs.map(({id,when,source,pinned})=>({id,when,source,pinned}));
    if(!run||!item){await view.panel.webview.postMessage({kind:'state',runs,busy:view.busy});return;}
    const range=item.kind==='rows'?sliceGrid(item.grid,view.page,view.pageSize):undefined;
    if(range)view.page=range.index;
    const detail=item.kind==='rows'?{
      kind:'rows',columns:item.grid.columns,...range,
      hasMore:item.grid.hasMore,cutCount:item.grid.truncated,elapsedMs:item.grid.elapsedMs
    }:item.kind==='error'?{kind:'error',message:item.message}:{kind:'affected',count:item.count,elapsedMs:item.elapsedMs};
    const statuses=run.outcomes.map(o=>o.kind);
    const failed=run.outcomes.filter(o=>o.kind==='error').length;
    const totalAffected=run.outcomes.reduce((sum,o)=>sum+(o.kind==='affected'?o.count:0),0);
    await view.panel.webview.postMessage({
      kind:'state',runs,runId:run.id,statement:view.statement,count:run.outcomes.length,
      statuses,batchSummary:{total:run.outcomes.length,succeeded:run.outcomes.length-failed,failed,totalAffected},
      sql:item.sql.slice(0,8000)+(item.sql.length>8000?'\n…':''),busy:view.busy,detail
    });
  }
  async #receive(view:View,message:unknown) {
    if(view.closed||!record(message))return;
    try{
      if(message.kind==='ready'){await this.#publish(view);return;}
      if(view.busy)return;
      if(message.kind==='run'){
        if(typeof message.id==='string'&&view.runs.some(x=>x.id===message.id)){
          view.runId=message.id;view.statement=0;view.page=0;await this.#publish(view);
        }
        return;
      }
      const run=this.#run(view);
      if(!run||message.runId!==run.id)return;
      if(message.kind==='pin'){
        const count=[...this.#views.values()].flatMap(x=>x.runs).filter(x=>x.pinned).length;
        if(!run.pinned&&count>=PIN_LIMIT)throw new Error('Unpin a result before pinning another one.');
        run.pinned=!run.pinned;
        // Keep only the most recent unpinned execution.
        view.runs=view.runs.filter((x,index)=>x.pinned||index===0);
        if(!view.runs.includes(run)){view.runId=view.runs[0]?.id;view.statement=0;view.page=0;}
        await this.#publish(view);return;
      }
      if(message.kind==='statement'&&integer(message.statement)&&message.statement>=0&&message.statement<run.outcomes.length){
        view.statement=message.statement;view.page=0;await this.#publish(view);return;
      }
      const result=run.outcomes[view.statement];
      if(result?.kind!=='rows'||message.statement!==view.statement)return;
      if(message.kind==='page'){
        if(message.direction==='next')view.page++;
        else if(message.direction==='previous')view.page--;
        await this.#publish(view);return;
      }
      if(message.kind==='cell'&&integer(message.row)&&integer(message.column)){
        const detail=cellDetail(result.grid,message.row,message.column);
        await view.panel.webview.postMessage({kind:'cell',runId:run.id,statement:view.statement,...detail});
      }else if(message.kind==='copySelection'&&isCopyFormat(message.format)&&Array.isArray(message.rows)&&Array.isArray(message.columns)){
        const rows=message.rows.filter(integer);
        const columns=message.columns.filter(integer);
        const inferred=inferTableFromSql(result.sql);
        const text=formatGridCopy(result.grid,{rows,columns},message.format as CopyFormat,{dialect:run.driver,...inferred});
        if(text.length>8_000_000)throw new Error('Select fewer cells to copy.');
        await vscode.env.clipboard.writeText(text);
        const sqlMsg=message.format==='insert'||message.format==='update'||message.format==='delete'
          ?`Copied SQL ${message.format.toUpperCase()} (${rows.length} row(s)). Nothing was executed.`
          :`Copied ${rows.length} row(s) as ${message.format.toUpperCase()}.`;
        await view.panel.webview.postMessage({kind:'copied',message:sqlMsg});
      }else if(message.kind==='copyText'&&typeof message.text==='string'){
        await vscode.env.clipboard.writeText(message.text);
        const label=typeof message.label==='string'?message.label:'Value';
        await view.panel.webview.postMessage({kind:'copied',message:`Copied ${label}: ${message.text.slice(0,80)}`});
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
      if(!view.closed)await view.panel.webview.postMessage({kind:'error',message:explain(error)});
    }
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
      const written=await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:'Exporting SQL results',cancellable:true},async(_progress,token)=>{
        const file=await open(temp,'wx',0o600);
        try{
          await file.writeFile(csvRow(grid.columns.map(x=>x.name)),'utf8');
          for(let row=start;row<end;row++){
            if(token.isCancellationRequested||view.closed)return false;
            await file.writeFile(csvRow(grid.rows[row]),'utf8');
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
  dispose(){for(const {panel} of [...this.#views.values()])panel.dispose();}
}
