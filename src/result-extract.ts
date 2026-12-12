import {formatGridCopy,NUMERIC_TYPE,tsvCell,type CopyGrid,type CopyTarget} from './grid-copy';
import {csvRow} from './result-model';

export const extractors={
  csv:['CSV','csv'],tsv:['TSV','tsv'],json:['JSON','json'],
  insert:['SQL Inserts','sql'],update:['SQL Updates','sql'],delete:['SQL Deletes','sql'],
  where:['Where Clause','sql'],markdown:['Markdown','md'],oneRow:['One-Row','txt']
} as const;
export type Extractor=keyof typeof extractors;
export function isExtractor(key:unknown):key is Extractor{
  return typeof key==='string'&&Object.hasOwn(extractors,key);
}

type Layout={header:boolean;rowHeader:boolean;transpose:boolean};
function layout(grid:CopyGrid,options:Layout){
  let names=grid.columns.map(c=>c.name);
  let rows=grid.rows;
  if(options.rowHeader){
    names=['#',...names];
    rows=rows.map((row,index)=>[String(index+1),...row]);
  }
  if(!options.transpose)return {header:options.header?names:undefined,rows};
  return {header:undefined,rows:names.map((name,i)=>[
    ...options.header?[name]:[],...rows.map(row=>row[i])
  ])};
}

function jsonRows(grid:CopyGrid){
  const names=grid.columns.map(c=>JSON.stringify(c.name));
  if(new Set(names).size!==names.length)throw new Error('Use distinct column aliases to export JSON.');
  const numeric=grid.columns.map(c=>NUMERIC_TYPE.test(c.typeName));
  const literal=/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
  const objects=grid.rows.map(row=>{
    const members=row.map((value,i)=>{
      const raw=numeric[i]&&value!==null&&literal.test(value);
      return '    '+names[i]+': '+(raw?value:JSON.stringify(value));
    });
    return '  {\n'+members.join(',\n')+'\n  }';
  });
  return objects.length?'[\n'+objects.join(',\n')+'\n]':'[]';
}

export function extractResult(grid:CopyGrid,format:Extractor,target:CopyTarget,options:Layout){
  if(format==='json')return jsonRows(grid);
  if(format==='csv'||format==='tsv'||format==='markdown'){
    const {header,rows}=layout(grid,options);
    if(format==='csv')return (header?csvRow(header):'')+rows.map(csvRow).join('');
    if(format==='tsv'){
      const lines=header?[header,...rows]:rows;
      return lines.map(row=>row.map(tsvCell).join('\t')).join('\n');
    }
    const names=header??Array<string>(rows[0]?.length??0).fill('');
    const escape=(value:string|null)=>(value??'').replace(/\|/g,'\\|').replace(/\r?\n/g,' ');
    return [names,names.map(()=>'---'),...rows].map(row=>'| '+row.map(escape).join(' | ')+' |').join('\n');
  }
  if(!grid.rows.length)return '';
  const selection={rows:grid.rows.map((_,i)=>i),columns:grid.columns.map((_,i)=>i)};
  return formatGridCopy(grid,selection,format,target);
}
