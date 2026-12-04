import * as vscode from 'vscode';
import {randomBytes} from 'node:crypto';
import type {PlanNode} from './sidecar';
import {record} from './sidecar';

export type PlanTreeRow={index:number;depth:number;node:PlanNode};

/** Flattens parent-indexed PlanNodes into a DFS tree order with indentation depths. */
export function buildPlanTree(nodes:PlanNode[]):PlanTreeRow[] {
  const children=new Map<number|null,number[]>();
  for(let i=0;i<nodes.length;i++){
    const p=nodes[i].parent;
    const key=p!==null&&p>=0&&p<nodes.length&&p!==i?p:null;
    const list=children.get(key)??[];
    list.push(i);
    children.set(key,list);
  }
  const out:PlanTreeRow[]=[];
  const visited=new Set<number>();
  const walk=(parent:number|null,depth:number)=>{
    for(const idx of children.get(parent)??[]){
      if(visited.has(idx))continue;
      visited.add(idx);
      out.push({index:idx,depth,node:nodes[idx]});
      walk(idx,depth+1);
    }
  };
  walk(null,0);
  // Any disconnected cycle nodes
  for(let i=0;i<nodes.length;i++){
    if(!visited.has(i))out.push({index:i,depth:0,node:nodes[i]});
  }
  return out;
}

export function formatPlanText(nodes:PlanNode[]):string {
  return buildPlanTree(nodes).map(({depth,node})=>{
    const indent='  '.repeat(depth);
    const props=node.properties.map(p=>`${p.name}=${p.value}`).join(', ');
    return `${indent}${node.operation}${node.params?' — '+node.params:''}${props?' ['+props+']':''}`;
  }).join('\n');
}

export function showExplainPlan(
  context:vscode.ExtensionContext,
  input:{source:string;sql:string;nodes:PlanNode[]}
) {
  const dist=vscode.Uri.joinPath(context.extensionUri,'dist');
  const panel=vscode.window.createWebviewPanel(
    'vscode-db.explain',
    `Explain Plan · ${input.source}`,
    vscode.ViewColumn.Beside,
    {enableScripts:true,localResourceRoots:[dist],retainContextWhenHidden:true}
  );
  const nonce=randomBytes(24).toString('base64');
  const resource=(file:string)=>panel.webview.asWebviewUri(vscode.Uri.joinPath(dist,file));
  const rows=buildPlanTree(input.nodes);
  const payload=JSON.stringify({source:input.source,sql:input.sql.slice(0,8000),rows}).replace(/</g,'\\u003c');
  const listener=panel.webview.onDidReceiveMessage(async(msg:unknown)=>{
    if(!record(msg))return;
    if(msg.kind==='copyText'){
      await vscode.env.clipboard.writeText(formatPlanText(input.nodes));
      void vscode.window.showInformationMessage('VS Code DB: Execution plan copied as text.');
    }else if(msg.kind==='copyJson'){
      await vscode.env.clipboard.writeText(JSON.stringify(input.nodes,null,2));
      void vscode.window.showInformationMessage('VS Code DB: Execution plan copied as JSON.');
    }
  });
  panel.onDidDispose(()=>listener.dispose());
  context.subscriptions.push(panel);
  panel.webview.html=`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${resource('explain.css')}"><title>Explain Plan</title></head>
<body><div id="root"></div><script id="initial" type="application/json" nonce="${nonce}">${payload}</script>
<script nonce="${nonce}" src="${resource('explain.js')}" defer></script></body></html>`;
}
