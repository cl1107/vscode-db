import * as vscode from 'vscode';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {type DiagramData,diagramToMermaid} from './diagram-model';
import {record} from './sidecar';

export type DiagramHandlers={
  onOpenTable?:(schema:string,table:string)=>void;
  onPickTables?:(current:{schema:string;name:string}[])=>Promise<DiagramData|undefined>;
};

export function showDiagram(
  context:vscode.ExtensionContext,
  initialData:DiagramData,
  handlers:DiagramHandlers={}
) {
  let currentData=initialData;
  const dist=vscode.Uri.joinPath(context.extensionUri,'dist');
  const panel=vscode.window.createWebviewPanel(
    'vscode-db.diagram',
    `ER Diagram · ${currentData.title}`,
    vscode.ViewColumn.Active,
    {enableScripts:true,localResourceRoots:[dist],retainContextWhenHidden:true}
  );
  const nonce=randomBytes(24).toString('base64');
  const resource=(file:string)=>panel.webview.asWebviewUri(vscode.Uri.joinPath(dist,file));
  const payload=JSON.stringify(currentData).replace(/</g,'\\u003c');
  const listener=panel.webview.onDidReceiveMessage(async(msg:unknown)=>{
    if(!record(msg))return;
    const includeInferred=msg.includeInferred===true;
    if(msg.kind==='copyMermaid'){
      await vscode.env.clipboard.writeText(diagramToMermaid(currentData,includeInferred));
      void vscode.window.showInformationMessage('VS Code DB: Mermaid ER diagram copied to clipboard.');
    }else if(msg.kind==='openMermaid'){
      const doc=await vscode.workspace.openTextDocument({language:'markdown',content:'```mermaid\n'+diagramToMermaid(currentData,includeInferred)+'```\n'});
      await vscode.window.showTextDocument(doc,{preview:false});
    }else if(msg.kind==='saveSvg'&&typeof msg.svg==='string'){
      const file=await vscode.window.showSaveDialog({
        title:'Save ER Diagram as SVG',
        filters:{SVG:['svg']},
        defaultUri:vscode.Uri.file(join(homedir(),`${currentData.title.replace(/[^\w.-]/g,'_')}.svg`))
      });
      if(file){
        await vscode.workspace.fs.writeFile(file,Buffer.from(msg.svg,'utf8'));
        void vscode.window.showInformationMessage('VS Code DB: ER diagram saved as SVG.');
      }
    }else if(msg.kind==='openTable'&&typeof msg.schema==='string'&&typeof msg.table==='string'){
      handlers.onOpenTable?.(msg.schema,msg.table);
    }else if(msg.kind==='pickTables'&&handlers.onPickTables){
      try{
        const next=await handlers.onPickTables(currentData.tables.map(t=>({schema:t.schema,name:t.name})));
        if(next){
          currentData=next;
          panel.title=`ER Diagram · ${currentData.title}`;
          void panel.webview.postMessage({kind:'updateData',data:currentData});
        }
      }catch(error){
        void vscode.window.showErrorMessage(`VS Code DB: ${error instanceof Error?error.message:String(error)}`);
      }
    }
  });
  panel.onDidDispose(()=>listener.dispose());
  context.subscriptions.push(panel);
  panel.webview.html=`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${resource('diagram.css')}"><title>ER Diagram</title></head>
<body><div id="root"></div><script id="initial" type="application/json" nonce="${nonce}">${payload}</script>
<script nonce="${nonce}" src="${resource('diagram.js')}" defer></script></body></html>`;
}
