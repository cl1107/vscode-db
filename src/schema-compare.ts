import * as vscode from 'vscode';
import {randomBytes} from 'node:crypto';
import type {SchemaDiffReport} from './schema-compare-model';
import {record} from './sidecar';

export function showSchemaCompare(context:vscode.ExtensionContext,report:SchemaDiffReport) {
  const dist=vscode.Uri.joinPath(context.extensionUri,'dist');
  const panel=vscode.window.createWebviewPanel(
    'vscode-db.compare',
    `Schema Compare · ${report.leftLabel} ↔ ${report.rightLabel}`,
    vscode.ViewColumn.Active,
    {enableScripts:true,localResourceRoots:[dist],retainContextWhenHidden:true}
  );
  const nonce=randomBytes(24).toString('base64');
  const resource=(file:string)=>panel.webview.asWebviewUri(vscode.Uri.joinPath(dist,file));
  const payload=JSON.stringify(report).replace(/</g,'\\u003c');
  const listener=panel.webview.onDidReceiveMessage(async(msg:unknown)=>{
    if(!record(msg))return;
    if(msg.kind==='copySql'&&typeof msg.sql==='string'){
      await vscode.env.clipboard.writeText(msg.sql);
      void vscode.window.showInformationMessage('VS Code DB: Migration SQL copied to clipboard (not executed).');
    }else if(msg.kind==='openSql'&&typeof msg.sql==='string'){
      const doc=await vscode.workspace.openTextDocument({language:'sql',content:msg.sql});
      await vscode.window.showTextDocument(doc,{preview:false});
    }
  });
  panel.onDidDispose(()=>listener.dispose());
  context.subscriptions.push(panel);
  panel.webview.html=`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${resource('compare.css')}"><title>Schema Compare</title></head>
<body><div id="root"></div><script id="initial" type="application/json" nonce="${nonce}">${payload}</script>
<script nonce="${nonce}" src="${resource('compare.js')}" defer></script></body></html>`;
}
