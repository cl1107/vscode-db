// The public VS Code TreeView API doesn't forward mouse event details to extension commands.
// In native doubleClick mode VS Code already filters the first click; in singleClick
// mode it sends one open event for the first click and one for the double-click.
export class TableActivation {
  private armed?:{key:string,time:number};
  constructor(private readonly now=()=>performance.now(),private readonly interval=500){}
  reset(){this.armed=undefined;}
  selectionChanged(key?:string){if(this.armed?.key!==key)this.reset();}
  accept(key:string,mode:'singleClick'|'doubleClick'){
    if(mode==='doubleClick'){this.reset();return true;}
    const time=this.now();
    if(this.armed?.key===key&&time-this.armed.time<=this.interval){
      this.reset();
      return true;
    }
    this.armed={key,time};
    return false;
  }
}

export type TableIdentity={kind:'table';source:{id:string};schema:string;table:string};

export function tableKey(node:TableIdentity){
  return JSON.stringify([node.source.id,node.schema,node.table]);
}

export function tableSelection<T>(anchor:T|undefined,selected:readonly T[]|undefined):Extract<T,TableIdentity>[] {
  const isTable=(node:T|undefined):node is Extract<T,TableIdentity> =>
    Boolean(node&&typeof node==='object'&&'kind' in node&&node.kind==='table'&&
      'source' in node&&node.source&&typeof node.source==='object'&&'id' in node.source&&
      typeof node.source.id==='string'&&'schema' in node&&typeof node.schema==='string'&&
      'table' in node&&typeof node.table==='string');
  if(anchor!==undefined&&!isTable(anchor))return [];
  const selectedIncludesAnchor=isTable(anchor)&&selected?.some(node=>isTable(node)&&tableKey(node)===tableKey(anchor));
  const nodes=anchor===undefined?(selected??[]):selectedIncludesAnchor?selected!:[anchor];
  if(!nodes.every(isTable))return [];
  const unique=new Map<string,Extract<T,TableIdentity>>();
  for(const node of nodes)if(!unique.has(tableKey(node)))unique.set(tableKey(node),node);
  return [...unique.values()];
}
