import * as vscode from 'vscode';
import type {SqlBinding} from './sql-context';

export type StatementSpan={from:number;to:number;text:string};
export type StatementLensTarget={uri:string;version:number;binding:string;from:number;to:number};
type ParseContext={key:string;binding:string;parse:(text:string)=>Promise<readonly StatementSpan[]>};
type Cache={key:string;version:number;lenses:vscode.CodeLens[]};
const maxText=100_000;
const maxStatements=80;

export function lensBindingKey(binding:SqlBinding):string {
  return JSON.stringify([binding.sourceId,binding.schema??null,binding.console??null]);
}

export function matchesStatement(text:string,span:StatementSpan,target:Pick<StatementLensTarget,'from'|'to'>):boolean {
  return span.from===target.from&&span.to===target.to&&text.slice(span.from,span.to)===span.text;
}

function firstSqlOffset(text:string,from:number,to:number):number {
  let i=from;
  while(i<to){
    if(/\s/u.test(text[i])){i++;continue;}
    if(text.startsWith('--',i)){
      while(i<to&&text[i]!=='\r'&&text[i]!=='\n')i++;
      continue;
    }
    if(text.startsWith('/*',i)&&!text.startsWith('/*!',i)&&!text.startsWith('/*M!',i)){
      let depth=1;
      i+=2;
      while(i<to&&depth>0){
        if(text.startsWith('/*',i)){depth++;i+=2;}
        else if(text.startsWith('*/',i)){depth--;i+=2;}
        else i++;
      }
      continue;
    }
    break;
  }
  return i;
}

export class StatementCodeLenses implements vscode.Disposable {
  readonly #cache=new WeakMap<vscode.TextDocument,Cache>();
  readonly #jobs=new Map<vscode.TextDocument,ReturnType<typeof setTimeout>>();
  #disposed=false;

  constructor(private readonly options:{
    context:(document:vscode.TextDocument)=>ParseContext|undefined;
    changed:()=>void;
    debounceMs?:number;
  }) {}

  provide(document:vscode.TextDocument):vscode.CodeLens[] {
    const ctx=this.options.context(document);
    if(!ctx||this.#disposed||document.isClosed){this.forget(document);return [];}
    const size=document.offsetAt(document.lineAt(document.lineCount-1).range.end);
    if(!size||size>maxText){this.forget(document);return [];}
    const prior=this.#cache.get(document);
    if(prior?.key===ctx.key&&prior.version===document.version)return prior.lenses;
    this.forget(document);
    const cache={key:ctx.key,version:document.version,lenses:prior?.key===ctx.key
      ?prior.lenses.filter(lens=>lens.range.start.line<document.lineCount):[]};
    this.#cache.set(document,cache);
    const current=()=>!this.#disposed&&!document.isClosed&&document.version===cache.version
      &&this.#cache.get(document)===cache&&this.options.context(document)?.key===cache.key;
    const timer=setTimeout(()=>{
      this.#jobs.delete(document);
      if(!current())return;
      const text=document.getText();
      void ctx.parse(text).then(spans=>{
        if(!current())return;
        const uri=document.uri.toString();
        const rows=new Map<number,StatementSpan|null>();
        if(spans.length<=maxStatements)for(const span of spans){
          if(!Number.isInteger(span.from)||!Number.isInteger(span.to)||span.from<0||span.to>text.length
            ||span.to<=span.from||!matchesStatement(text,span,span))continue;
          const offset=firstSqlOffset(text,span.from,span.to);
          if(offset>=span.to)continue;
          const line=document.positionAt(offset).line;
          // Two statements starting on the same row have no unambiguous inline anchor.
          rows.set(line,rows.has(line)?null:span);
        }
        cache.lenses=[...rows.entries()].flatMap(([line,span])=>{
          if(!span)return [];
          const range=new vscode.Range(line,0,line,0);
          const target:StatementLensTarget={uri,version:cache.version,binding:ctx.binding,from:span.from,to:span.to};
          return [
            new vscode.CodeLens(range,{title:'$(play) Run',tooltip:'Run only this SQL statement',
              command:'vscode-db.runStatementLens',arguments:[target]}),
            new vscode.CodeLens(range,{title:'$(list-tree) Explain',tooltip:'Explain only this SQL statement',
              command:'vscode-db.explainStatementLens',arguments:[target]})
          ];
        });
        this.options.changed();
      }).catch(()=>{
        if(!current())return;
        if(cache.lenses.length){cache.lenses=[];this.options.changed();}
      });
    },this.options.debounceMs??300);
    this.#jobs.set(document,timer);
    return cache.lenses;
  }

  forget(document:vscode.TextDocument):void {
    const job=this.#jobs.get(document);
    if(job)clearTimeout(job);
    this.#jobs.delete(document);
    this.#cache.delete(document);
  }
  dispose():void {
    this.#disposed=true;
    for(const timer of this.#jobs.values())clearTimeout(timer);
    this.#jobs.clear();
  }
}
