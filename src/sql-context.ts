import * as vscode from 'vscode';
import {randomUUID} from 'node:crypto';
import type {Source} from './sidecar';

export type SqlBinding={sourceId:string;schema?:string;console?:string};
export class SqlContexts {
  private readonly bindings=new Map<string,SqlBinding>();
  constructor(private readonly ext:vscode.ExtensionContext) {
    for(const [key,value] of ext.globalState.get<[string,SqlBinding][]>('db.sqlBindings',[]))this.bindings.set(key,value);
  }
  get(document:vscode.TextDocument){return this.bindings.get(document.uri.toString());}
  forgetTemporary(document:vscode.TextDocument){if(document.isUntitled)this.bindings.delete(document.uri.toString());}
  private save() {
    const all=[...this.bindings].filter(([key])=>!key.startsWith('untitled:')).slice(-500);
    return this.ext.globalState.update('db.sqlBindings',all);
  }
  async bind(document:vscode.TextDocument,source:Source,schema?:string) {
    const key=document.uri.toString();
    const value:SqlBinding={sourceId:source.id,schema,console:this.get(document)?.console};
    this.bindings.delete(key);
    this.bindings.set(key,value);
    await this.save();
    return value;
  }
  async forgetSource(id:string) {
    for(const [key,binding] of this.bindings)if(binding.sourceId===id)this.bindings.delete(key);
    await this.save();
  }
  async create(source:Source,schema?:string) {
    const base=vscode.Uri.joinPath(this.ext.globalStorageUri,'sql-consoles');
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
}
