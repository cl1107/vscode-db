import * as vscode from 'vscode';
import type {Outcome} from './sidecar';

/**
 * Dedicated Database Output log channel.
 * Logs connection lifecycle, SQL execution summaries, explain plans, cancellations,
 * and transaction events without recording passwords or unbounded SQL payloads.
 */
export class DatabaseLog implements vscode.Disposable {
  readonly #channel:vscode.OutputChannel;
  constructor(name='VS Code DB: Database Log') {
    this.#channel=vscode.window.createOutputChannel(name);
  }
  show(preserveFocus=true) {
    this.#channel.show(preserveFocus);
  }
  info(scope:string,message:string) {
    this.#write('INFO',scope,message);
  }
  warn(scope:string,message:string) {
    this.#write('WARN',scope,message);
  }
  error(scope:string,message:string) {
    this.#write('ERROR',scope,message);
  }
  /** Logs a batch of SQL execution outcomes with compact SQL previews and timings. */
  queryBatch(source:string,schema:string|undefined,outcomes:Outcome[]) {
    const scope=schema?`${source} (${schema})`:source;
    for(const item of outcomes){
      const preview=compactSql(item.sql);
      if(item.kind==='rows'){
        const cap=item.grid.hasMore?'+':'';
        this.#write('SQL',scope,`${preview} -> ${item.grid.rows.length}${cap} row(s) in ${item.grid.elapsedMs}ms`);
      }else if(item.kind==='affected'){
        this.#write('SQL',scope,`${preview} -> ${item.count} affected in ${item.elapsedMs}ms`);
      }else{
        this.#write('ERROR',scope,`${preview} -> ${item.message}`);
      }
    }
  }
  #write(level:string,scope:string,message:string) {
    const ts=new Date().toISOString().replace('T',' ').replace('Z','');
    this.#channel.appendLine(`[${ts}] [${level}] [${scope}] ${message}`);
  }
  dispose() {
    this.#channel.dispose();
  }
}

export function compactSql(sql:string,max=240):string {
  const flat=sql.replace(/\s+/g,' ').trim();
  return flat.length>max?flat.slice(0,max)+'…':flat;
}
