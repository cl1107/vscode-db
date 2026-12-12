import * as vscode from 'vscode';
import {randomUUID} from 'node:crypto';
import type {Source} from './sidecar';

export type SqlBinding={sourceId:string;schema?:string;console?:string};
export type ConsoleEntry={uri:vscode.Uri;name:string;mtime:number;binding?:SqlBinding};

export function sanitizeConsoleFilename(raw:string):string {
  const trimmed=raw.trim().replace(/[\\/:\u0000-\u001f]+/g,'-').replace(/^\.+/, '');
  if(!trimmed)throw new Error('Enter a console name.');
  return trimmed.toLowerCase().endsWith('.sql')?trimmed:`${trimmed}.sql`;
}

export class SqlContexts implements vscode.Disposable {
  private readonly bindings=new Map<string,SqlBinding>();
  private readonly changed=new vscode.EventEmitter<void>();
  readonly onDidChange=this.changed.event;

  private readonly storage:vscode.Memento;
  constructor(private readonly ext:vscode.ExtensionContext) {
    this.storage=ext.storageUri?ext.workspaceState:ext.globalState;
    for(const [key,value] of this.storage.get<[string,SqlBinding][]>('db.sqlBindings',[]))this.bindings.set(key,value);
  }
  consolesDir(){return vscode.Uri.joinPath(this.ext.storageUri??this.ext.globalStorageUri,'sql-consoles');}
  get(document:vscode.TextDocument){return this.bindings.get(document.uri.toString());}
  getByUri(uri:vscode.Uri){return this.bindings.get(uri.toString());}
  forgetTemporary(document:vscode.TextDocument){if(document.isUntitled)this.bindings.delete(document.uri.toString());}
  private async save() {
    const all=[...this.bindings].filter(([key])=>!key.startsWith('untitled:')).slice(-500);
    await this.storage.update('db.sqlBindings',all);
    this.changed.fire();
  }
  async bindUri(uri:vscode.Uri,source:Source,schema?:string) {
    const key=uri.toString();
    let console=this.bindings.get(key)?.console;
    if(!console&&uri.scheme==='file'&&key.startsWith(this.consolesDir().toString()+'/'))console=randomUUID();
    const value:SqlBinding={sourceId:source.id,schema,console};
    this.bindings.delete(key);
    this.bindings.set(key,value);
    await this.save();
    return value;
  }
  async bind(document:vscode.TextDocument,source:Source,schema?:string) {
    return this.bindUri(document.uri,source,schema);
  }
  async forgetSources(ids:readonly string[]) {
    for(const [key,binding] of this.bindings)if(ids.includes(binding.sourceId))this.bindings.delete(key);
    await this.save();
  }
  async listConsoles():Promise<ConsoleEntry[]> {
    const base=this.consolesDir();
    let entries:[string,vscode.FileType][];
    try{entries=await vscode.workspace.fs.readDirectory(base);}catch{return [];}
    const results:ConsoleEntry[]=[];
    for(const [name,type] of entries){
      if(type!==vscode.FileType.File||!name.toLowerCase().endsWith('.sql'))continue;
      const uri=vscode.Uri.joinPath(base,name);
      const stat=await Promise.resolve(vscode.workspace.fs.stat(uri)).catch(()=>undefined);
      results.push({uri,name,mtime:stat?.mtime??0,binding:this.bindings.get(uri.toString())});
    }
    results.sort((a,b)=>b.mtime-a.mtime||a.name.localeCompare(b.name));
    return results;
  }
  async create(source:Source,schema?:string) {
    const base=this.consolesDir();
    await vscode.workspace.fs.createDirectory(base);
    const slug=source.name.replace(/[^a-z0-9_.-]/gi,'-').replace(/^[.-]+/,'').slice(0,36)||'connection';
    const console=randomUUID();
    const file=vscode.Uri.joinPath(base,`${slug}-${console.slice(0,8)}.sql`);
    await vscode.workspace.fs.writeFile(file,new TextEncoder().encode('-- Run SQL with Cmd/Ctrl+Enter.\n\n'));
    const document=await vscode.workspace.openTextDocument(file);
    this.bindings.set(document.uri.toString(),{sourceId:source.id,schema,console});
    await this.save();
    const editor=await vscode.window.showTextDocument(document,{preview:false});
    const line=document.positionAt(document.getText().length);
    editor.selection=new vscode.Selection(line,line);
    return document;
  }
  async renameConsole(uri:vscode.Uri,newName:string):Promise<vscode.Uri> {
    const fileName=sanitizeConsoleFilename(newName);
    const target=vscode.Uri.joinPath(this.consolesDir(),fileName);
    if(target.toString()===uri.toString())return uri;
    const exists=await vscode.workspace.fs.stat(target).then(()=>true,()=>false);
    if(exists)throw new Error(`A SQL console named “${fileName}” already exists.`);
    await vscode.workspace.fs.rename(uri,target,{overwrite:false});
    const oldKey=uri.toString();
    const binding=this.bindings.get(oldKey);
    if(binding){
      this.bindings.delete(oldKey);
      this.bindings.set(target.toString(),binding);
    }
    await this.save();
    return target;
  }
  async deleteConsole(uri:vscode.Uri):Promise<void> {
    await vscode.workspace.fs.delete(uri,{useTrash:false});
    this.bindings.delete(uri.toString());
    await this.save();
  }
  dispose(){this.changed.dispose();}
}
