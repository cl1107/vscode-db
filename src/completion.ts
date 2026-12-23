import * as vscode from 'vscode';
import type {Sidecar,Source} from './sidecar';

export type CompletionContext = {engine: Sidecar; source:Source; schema?:string};
type Resolve = (document:vscode.TextDocument)=>CompletionContext|undefined|Promise<CompletionContext|undefined>;
type Candidate = {label:string; kind:'keyword'|'schema'|'table'|'column'; detail?:string};
type Column={name:string;dataType:string};
type Table={schema:string;name:string;columns:Column[]};
type Model={defaultSchema:string;tables:Table[];truncated?:boolean};
type Entry={model?:Model;at:number;pending?:Promise<Model|undefined>;notifiedTruncated?:boolean};
const keyword='SELECT FROM WHERE JOIN LEFT JOIN RIGHT JOIN INNER JOIN ON GROUP BY ORDER BY HAVING LIMIT OFFSET FETCH DISTINCT AS UNION UNION ALL WITH AND OR NOT IN EXISTS IS NULL IS NOT NULL INSERT INTO VALUES UPDATE SET DELETE FROM CREATE TABLE ALTER TABLE DROP TABLE COMMIT ROLLBACK CASE WHEN THEN ELSE END ASC DESC COUNT SUM AVG MIN MAX'.split(' ');
const stopWords=new Set('FROM JOIN LEFT RIGHT INNER FULL CROSS OUTER ON WHERE GROUP ORDER HAVING LIMIT OFFSET FETCH UNION INTERSECT EXCEPT SELECT SET RETURNING VALUES USING WINDOW QUALIFY FOR AS'.split(' '));
const isRecord=(x:unknown):x is Record<string,unknown>=>typeof x==='object'&&x!==null&&!Array.isArray(x);
function parse(value:unknown):Model|undefined{
  if(!isRecord(value)||!Array.isArray(value.tables)||typeof value.defaultSchema!=='string')return;
  const tables:Table[]=[];
  for(const t of value.tables){
    if(!isRecord(t)||typeof t.schema!=='string'||typeof t.name!=='string'||!Array.isArray(t.columns))continue;
    tables.push({schema:t.schema,name:t.name,columns:t.columns.flatMap(c=>isRecord(c)&&typeof c.name==='string'&&typeof c.dataType==='string'?[{name:c.name,dataType:c.dataType}]:[])});
  }
  return {defaultSchema:value.defaultSchema,tables,...(value.truncated===true?{truncated:true}:{})};
}
const tokenize=/--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*(?:'|$)|"(?:""|[^"])*"|\x60(?:\x60\x60|[^\x60])*\x60|\[(?:\]\]|[^\]])*\]|[\p{L}_$#][\p{L}\p{N}_$#]*|[.;(),]/gu;
type Token={raw:string;start:number;end:number};
function quoted(raw:string){return /^["\x60\[]/.test(raw);}
function ident(raw:string){return quoted(raw)||/^[\p{L}_$#]/u.test(raw);}
function unquote(raw:string){return quoted(raw)?raw.slice(1,-1).replace(/""|``|\]\]/g,x=>x[0]):raw;}
function key(raw:string){return raw.toLowerCase();}
function eq(a:string,b:string){return key(a)===key(b);}
function word(raw:string){return raw.toUpperCase();}

export function sqlCandidates(text:string,offset:number,model?:Model,schema?:string):Candidate[]{
  const tokens:Token[]=[];
  for(const m of text.matchAll(tokenize)){
    const start=m.index,end=start+m[0].length;
    if(/^(--|\/\*|')/.test(m[0])){
      if(start<offset&&(offset<end||(offset===end&&!m[0].endsWith("'")&&!m[0].endsWith('*/'))))return [];
      continue;
    }
    tokens.push({raw:m[0],start,end});
  }
  const semis=tokens.filter(t=>t.raw===';');
  const left=semis.filter(t=>t.end<=offset).at(-1)?.end??0,right=semis.find(t=>t.start>=offset)?.start??text.length;
  const active=tokens.filter(t=>t.start>=left&&t.end<=right);
  const before=active.filter(t=>t.end<=offset);
  const suffix=before.at(-1);
  const partial=suffix?.end===offset&&ident(suffix.raw)?suffix:undefined;
  const preceding=partial?before.slice(0,-1):before;
  const dot=preceding.at(-1)?.raw==='.';
  const qualifier=dot?unquote(preceding.at(-2)?.raw??''):undefined;
  const ahead=dot?preceding.at(-3):preceding.at(-1);
  const upper=word(ahead?.raw??'');
  const tablePosition=['FROM','JOIN','INTO','UPDATE','TABLE'].includes(upper)||upper===','&&preceding.some(t=>word(t.raw)==='FROM')&&!preceding.some(t=>['WHERE','ON'].includes(word(t.raw)));
  if(!model)return dot?[]:[...new Set(keyword)].map(label=>({kind:'keyword',label}));
  const defaultSchema=schema||model.defaultSchema;
  const schemas=[...new Set(model.tables.map(t=>t.schema))].filter(Boolean);
  const refs=new Map<string,Table>();
  const qualified=(name:string,namespace?:string)=>model.tables.find(t=>eq(t.name,name)&&eq(t.schema,namespace??defaultSchema))??(!namespace?model.tables.find(t=>eq(t.name,name)):undefined);
  for(let i=0;i<active.length;i++){
    if(!['FROM','JOIN','UPDATE','INTO'].includes(word(active[i].raw)))continue;
    const raw=active[++i]?.raw;
    if(!raw||!ident(raw))continue;
    let name=unquote(raw),namespace:string|undefined;
    if(active[i+1]?.raw==='.'&&ident(active[i+2]?.raw??'')){
      namespace=name;name=unquote(active[i+2].raw);i+=2;
    }
    const table=qualified(name,namespace);
    if(!table)continue;
    refs.set(key(table.name),table);
    const alias=word(active[i+1]?.raw??'')==='AS'?active[i+2]?.raw:active[i+1]?.raw;
    if(alias&&ident(alias)&&(quoted(alias)||!stopWords.has(word(alias))))refs.set(key(unquote(alias)),table);
  }
  const cols=(tables:Iterable<Table>):Candidate[]=>[...new Set(tables)].flatMap(t=>t.columns.map(c=>({kind:'column',label:c.name,detail:`${t.name} · ${c.dataType}`})));
  const tbl=(tables:Table[]):Candidate[]=>tables.map(t=>({kind:'table',label:t.name,detail:t.schema}));
  if(qualifier!==undefined){
    const reference=refs.get(key(qualifier))??qualified(qualifier);
    if(!tablePosition&&reference)return cols([reference]);
    return tbl(model.tables.filter(t=>eq(t.schema,qualifier)));
  }
  const catalog=[...tbl(model.tables.filter(t=>eq(t.schema,defaultSchema))),...schemas.map((label):Candidate=>({kind:'schema',label}))];
  const keywords=[...new Set(keyword)].map((label):Candidate=>({kind:'keyword',label}));
  return tablePosition?[...catalog,...keywords]:[...cols(refs.values()),...catalog,...keywords];
}

function quoteName(value:string,driver?:Source['driver']){
  if(/^[\p{L}_$#][\p{L}\p{N}_$#]*$/u.test(value)&&!stopWords.has(word(value)))return value;
  const quote=driver==='mysql'?'\x60':'"';
  return quote+value.split(quote).join(quote+quote)+quote;
}
const kinds={keyword:14,schema:9,table:6,column:4};
export function registerSqlCompletion(
  context:vscode.ExtensionContext,
  resolve:Resolve,
  onTruncated?:(source:Source,tableCount:number)=>void
) {
  const caches=new WeakMap<Sidecar,Map<string,Entry>>();
  const provider:vscode.CompletionItemProvider={
    async provideCompletionItems(document,position,token){
      const bound=vscode.workspace.isTrusted?await resolve(document):undefined;
      let model:Model|undefined;
      if(bound){
        let cache=caches.get(bound.engine);
        if(!cache){cache=new Map();caches.set(bound.engine,cache);}
        const signature=JSON.stringify([bound.engine.catalogRevision,bound.source]);
        let entry=cache.get(signature);
        if(!entry){
          if(cache.size>=24){const oldest=cache.keys().next().value;if(oldest!==undefined)cache.delete(oldest);}
          entry={at:0};cache.set(signature,entry);
        }
        model=entry.model;
        if(!token.isCancellationRequested&&!entry.pending&&Date.now()-entry.at>(model?90_000:8_000)){
          const target=entry;
          target.at=Date.now();
          // Stale-while-revalidate: keep serving the previous model while refreshing in background.
          target.pending=bound.engine.completionData({id:bound.source.id}).then(parse,()=>undefined)
            .then(value=>{
              if(value){
                target.model=value;
                if(value.truncated&&!target.notifiedTruncated){
                  target.notifiedTruncated=true;
                  onTruncated?.(bound.source,value.tables.length);
                  vscode.window.setStatusBarMessage?.(
                    `$(warning) VS Code DB: SQL completion metadata for ${bound.source.name} was truncated to safe limits (${value.tables.length} tables loaded).`,
                    8_000
                  );
                }
              }
              return target.model;
            })
            .finally(()=>{target.pending=undefined;});
        }
        if(!model&&entry.pending){
          // Never make typing wait for a full remote catalog scan.
          model=await Promise.race([entry.pending,new Promise<undefined>(done=>setTimeout(done,180))]);
        }
      }
      if(token.isCancellationRequested)return [];
      const offset=document.offsetAt(position);
      const start=Math.max(0,offset-24_000);
      const text=document.getText(new vscode.Range(document.positionAt(start),document.positionAt(offset+24_000)));
      const candidates=sqlCandidates(text,offset-start,model,bound?.schema);
      const wordRange=document.getWordRangeAtPosition(position,/[\p{L}\p{N}_$#]+/u);
      const prefix=wordRange?document.getText(new vscode.Range(wordRange.start,position)).toLowerCase():'';
      const seen=new Set<string>();
      const items:vscode.CompletionItem[]=[];
      for(const candidate of candidates){
        if(prefix&&!key(candidate.label).startsWith(prefix))continue;
        const id=JSON.stringify([candidate.kind,candidate.label,candidate.detail??'']);
        if(seen.has(id))continue;
        seen.add(id);
        const item=new vscode.CompletionItem(candidate.label,kinds[candidate.kind]);
        item.detail=candidate.detail;
        item.sortText=`${candidate.kind==='column'?'0':candidate.kind==='keyword'?'2':'1'}_${candidate.label}`;
        if(wordRange)item.range=wordRange;
        item.insertText=candidate.kind==='keyword'?candidate.label:quoteName(candidate.label,bound?.source.driver);
        items.push(item);
        if(items.length===300)break;
      }
      return new vscode.CompletionList(items,!!bound&&!model||items.length>=300);
    }
  };
  const disposable=vscode.languages.registerCompletionItemProvider({language:'sql'},provider,'.');
  context.subscriptions.push(disposable);
  return disposable;
}
