import * as vscode from 'vscode';
import type {Color,Source} from './sidecar';
import type {ConsoleEntry,SqlContexts} from './sql-context';

export type ConsoleNode =
  {kind:'consoleGroup';source?:Source;label:string;consoles:ConsoleEntry[]} |
  {kind:'consoleItem';entry:ConsoleEntry;source?:Source};

const colorTheme:Record<Color,string>={
  red:'charts.red',
  orange:'charts.orange',
  yellow:'charts.yellow',
  green:'charts.green',
  blue:'charts.blue',
  violet:'charts.purple'
};

export class ConsolesTreeProvider implements vscode.TreeDataProvider<ConsoleNode>, vscode.Disposable {
  readonly #emitter=new vscode.EventEmitter<ConsoleNode|undefined>();
  readonly onDidChangeTreeData=this.#emitter.event;
  readonly #sub:vscode.Disposable;

  constructor(
    private readonly sql:SqlContexts,
    private readonly getSources:()=>Map<string,Source>
  ) {
    this.#sub=sql.onDidChange(()=>this.refresh());
  }

  refresh() {
    this.#emitter.fire(undefined);
  }

  getTreeItem(node:ConsoleNode):vscode.TreeItem {
    if(node.kind==='consoleGroup'){
      const item=new vscode.TreeItem(node.label,vscode.TreeItemCollapsibleState.Expanded);
      item.id=`console-group:${node.source?.id??'unbound'}`;
      item.contextValue=node.source?'vscodeDbConsoleGroup':'vscodeDbConsoleGroupUnbound';
      item.description=`${node.consoles.length}`;
      item.iconPath=node.source
        ?new vscode.ThemeIcon('database',node.source.color?new vscode.ThemeColor(colorTheme[node.source.color]):undefined)
        :new vscode.ThemeIcon('question');
      return item;
    }
    const {entry}=node;
    const item=new vscode.TreeItem(entry.name.replace(/\.sql$/i,''),vscode.TreeItemCollapsibleState.None);
    item.id=`console:${entry.uri.toString()}`;
    item.contextValue='vscodeDbConsoleItem';
    item.resourceUri=entry.uri;
    item.description=entry.binding?.schema||undefined;
    item.tooltip=new vscode.MarkdownString(
      `**${entry.name}**\n\n`+
      (node.source?`Connection: \`${node.source.name}\`\n\n`:'Unbound console\n\n')+
      (entry.binding?.schema?`Schema: \`${entry.binding.schema}\`\n\n`:'')+
      (entry.mtime?`Modified: ${new Date(entry.mtime).toLocaleString()}`:'')
    );
    item.iconPath=new vscode.ThemeIcon('terminal');
    item.command={command:'vscode-db.openConsole',title:'Open SQL Console',arguments:[node]};
    return item;
  }

  async getChildren(node?:ConsoleNode):Promise<ConsoleNode[]> {
    if(node?.kind==='consoleGroup'){
      return node.consoles.map(entry=>({kind:'consoleItem',entry,source:node.source}));
    }
    if(node?.kind==='consoleItem')return [];
    const entries=await this.sql.listConsoles();
    if(!entries.length)return [];
    const sources=this.getSources();
    const groups=new Map<string,{source?:Source;label:string;consoles:ConsoleEntry[]}>();
    for(const entry of entries){
      const src=entry.binding?sources.get(entry.binding.sourceId):undefined;
      const key=src?src.id:'__unbound__';
      const existing=groups.get(key);
      if(existing)existing.consoles.push(entry);
      else groups.set(key,{source:src,label:src?src.name:'Unbound Consoles',consoles:[entry]});
    }
    return [...groups.values()]
      .sort((a,b)=>{
        if(!a.source&&b.source)return 1;
        if(a.source&&!b.source)return -1;
        return a.label.localeCompare(b.label);
      })
      .map(g=>({kind:'consoleGroup',source:g.source,label:g.label,consoles:g.consoles}));
  }

  dispose() {
    this.#sub.dispose();
    this.#emitter.dispose();
  }
}
