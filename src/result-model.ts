import type {Grid,Outcome} from './sidecar';

export function sliceGrid(grid:Grid,page:number,pageSize:number,previewUnits=180) {
  const pages=Math.max(1,Math.ceil(grid.rows.length/pageSize));
  const index=Math.min(pages-1,Math.max(0,Number.isSafeInteger(page)?page:0));
  const offset=index*pageSize;
  const cuts=new Set(grid.cutCells.map(x=>`${x.row}:${x.column}`));
  const rows=grid.rows.slice(offset,offset+pageSize).map((row,n)=>row.map((value,column)=>{
    const partial=cuts.has(`${offset+n}:${column}`);
    const shorten=value!==null&&value.length>previewUnits;
    return {value:shorten?value.slice(0,previewUnits):value,expand:partial||shorten};
  }));
  return {rows,offset,index,pages,total:grid.rows.length};
}
export function cellDetail(grid:Grid,row:number,column:number) {
  if(!Number.isSafeInteger(row)||!Number.isSafeInteger(column)||row<0||column<0)throw new Error('Invalid result cell.');
  const value=grid.rows[row]?.[column];
  if(value===undefined)throw new Error('This row or column is not in the captured result.');
  return {value,label:grid.columns[column].name,cut:grid.cutCells.find(x=>x.row===row&&x.column===column)?.length};
}
export function snapshotWeight(outcomes:Outcome[]) {
  let size=2048;
  for(const item of outcomes){
    size+=item.sql.length*2+2048;
    if(item.kind==='rows'){
      size+=item.grid.cutCells.length*96;
      for(const row of item.grid.rows){
        size+=32;
        for(const v of row)size+=v===null?8:v.length*2+32;
      }
    }
  }
  return size;
}
export function csvRow(values:readonly (string|null)[]) {
  return values.map(value=>{
    if(value===null)return '';
    const safe=/^[\t\r]|^\s*[=+\-@]/.test(value)?"'"+value:value;
    return '"'+safe.replace(/"/g,'""')+'"';
  }).join(',')+'\r\n';
}
export function gridToJson(grid:Grid,start=0,end=grid.rows.length):string {
  const names=grid.columns.map(c=>c.name);
  const objects=grid.rows.slice(start,end).map(row=>{
    const item:Record<string,string|null>={};
    for(let i=0;i<names.length;i++)item[names[i]]=row[i]??null;
    return item;
  });
  return JSON.stringify(objects,null,2)+'\n';
}
export function gridToMarkdown(grid:Grid,start=0,end=grid.rows.length):string {
  const esc=(v:string|null)=>v===null?'*NULL*':v.replace(/\|/g,'\\|').replace(/\r?\n/g,' ');
  const header='| '+grid.columns.map(c=>esc(c.name)).join(' | ')+' |';
  const sep='| '+grid.columns.map(()=>'---').join(' | ')+' |';
  const body=grid.rows.slice(start,end).map(row=>'| '+row.map(esc).join(' | ')+' |');
  return [header,sep,...body].join('\n')+'\n';
}
