import type {CompletionModel,ForeignKey,TableDetails} from './sidecar';

export const DIAGRAM_TABLE_LIMIT=50;

export type DiagramColumn={
  name:string;
  dataType:string;
  primaryKey:boolean;
  foreignKey:boolean;
  unique:boolean;
  indexed:boolean;
  nullable:boolean;
};
export type DiagramTable={
  id:string;schema:string;name:string;kind:string;
  columns:DiagramColumn[];
  x:number;y:number;width:number;height:number;
};
export type DiagramEdge={
  id:string;
  fromTable:string;
  fromColumns:string[];
  toTable:string;
  toColumns:string[];
  optional:boolean;
  inferred?:boolean;
};
export type DiagramData={
  title:string;
  schema:string;
  qualify:boolean;
  tables:DiagramTable[];
  edges:DiagramEdge[];
  inferredEdges:DiagramEdge[];
  canPickTables?:boolean;
};
export type DiagramSourceTable={
  schema:string;
  name:string;
  kind?:string;
  details:TableDetails;
};

const CARD_WIDTH=256;
const HEADER_HEIGHT=32;
const ROW_HEIGHT=22;
const MAX_ROWS=20;
const GAP_X=96;
const GAP_Y=52;

export function keyOf(schema:string,table:string){return `${schema}.${table}`;}

function sameColumns(a:readonly string[],b:readonly string[]):boolean {
  return a.length===b.length&&a.every(c=>b.includes(c));
}

function tableAliases(name:string):string[] {
  const lower=name.toLowerCase();
  const base=lower.replace(/^(?:tbl_|tb_|t_)/,'');
  const set=new Set<string>([lower,base]);
  for(const n of [lower,base]){
    if(n.endsWith('ies')&&n.length>4)set.add(n.slice(0,-3)+'y');
    else if(n.endsWith('ses')&&n.length>4)set.add(n.slice(0,-2));
    else if(n.endsWith('s')&&!n.endsWith('ss')&&n.length>2)set.add(n.slice(0,-1));
  }
  return [...set].filter(s=>s.length>=2);
}

/**
 * Infers likely virtual foreign keys for databases that omit physical FK constraints
 * (e.g. `orders.user_id` -> `users.id`, or shared non-generic PK names like `customer_id`).
 */
function inferEdges(
  items:readonly DiagramSourceTable[],
  physicalPairs:ReadonlySet<string>
):DiagramEdge[] {
  type Target={id:string;pk:string;aliases:string[]};
  const targets:Target[]=[];
  for(const t of items){
    const pks=t.details.columns.filter(c=>c.primaryKey);
    if(pks.length!==1)continue;
    targets.push({id:keyOf(t.schema,t.name),pk:pks[0].name,aliases:tableAliases(t.name)});
  }
  if(!targets.length)return [];

  const edges:DiagramEdge[]=[];
  const seen=new Set<string>();

  for(const src of items){
    const fromId=keyOf(src.schema,src.name);
    for(const col of src.details.columns){
      if(col.primaryKey)continue;
      const colLower=col.name.toLowerCase();
      const matches:Target[]=[];
      for(const target of targets){
        if(target.id===fromId)continue;
        const pkLower=target.pk.toLowerCase();
        const byId=pkLower==='id'&&target.aliases.some(a=>colLower===`${a}_id`||colLower===`${a}id`);
        const byNamedPk=pkLower!=='id'&&pkLower.length>=4&&colLower===pkLower;
        if(byId||byNamedPk)matches.push(target);
      }
      if(matches.length!==1)continue;
      const target=matches[0];
      if(physicalPairs.has(`${fromId.toLowerCase()}->${target.id.toLowerCase()}`))continue;
      const edgeId=`inferred:${fromId}(${col.name})->${target.id}(${target.pk})`;
      if(seen.has(edgeId))continue;
      seen.add(edgeId);
      edges.push({
        id:edgeId,
        fromTable:fromId,
        fromColumns:[col.name],
        toTable:target.id,
        toColumns:[target.pk],
        optional:col.nullable,
        inferred:true
      });
    }
  }
  return edges;
}

/**
 * Builds an ER diagram directly from `db_table_details` results (matching the server's
 * Diagrams › Show Diagram), with case-insensitive FK matching and virtual FK inference.
 */
export function buildDiagramFromDetails(
  items:readonly DiagramSourceTable[],
  title?:string,
  options?:{canPickTables?:boolean}
):DiagramData {
  const uniqueItems:DiagramSourceTable[]=[];
  const seenIds=new Set<string>();
  for(const item of items){
    const id=keyOf(item.schema,item.name);
    if(seenIds.has(id))continue;
    seenIds.add(id);
    uniqueItems.push(item);
  }

  const schemas=new Set(uniqueItems.map(t=>t.schema));
  const qualify=schemas.size>1;
  const primarySchema=schemas.size===1?[...schemas][0]:'';

  const byExact=new Map<string,DiagramSourceTable>();
  const byFolded=new Map<string,DiagramSourceTable>();
  const byNameFolded=new Map<string,DiagramSourceTable[]>();
  for(const t of uniqueItems){
    const id=keyOf(t.schema,t.name);
    byExact.set(id,t);
    byFolded.set(id.toLowerCase(),t);
    const list=byNameFolded.get(t.name.toLowerCase())??[];
    list.push(t);
    byNameFolded.set(t.name.toLowerCase(),list);
  }

  const resolveTarget=(fromSchema:string,refSchema:string,refTable:string):string|undefined=>{
    const effSchema=refSchema||fromSchema;
    const exactKey=keyOf(effSchema,refTable);
    const exact=byExact.get(exactKey)??byFolded.get(exactKey.toLowerCase());
    if(exact)return keyOf(exact.schema,exact.name);
    const byName=byNameFolded.get(refTable.toLowerCase());
    if(byName&&byName.length===1)return keyOf(byName[0].schema,byName[0].name);
    return undefined;
  };

  const fkCols=new Map<string,Set<string>>();
  const edges:DiagramEdge[]=[];
  const seenEdges=new Set<string>();
  const physicalPairs=new Set<string>();

  for(const t of uniqueItems){
    const fromId=keyOf(t.schema,t.name);
    for(const fk of t.details.foreignKeys){
      const colSet=fkCols.get(fromId)??new Set<string>();
      for(const c of fk.columns)colSet.add(c.toLowerCase());
      fkCols.set(fromId,colSet);

      const toId=resolveTarget(t.schema,fk.refSchema,fk.refTable);
      if(!toId)continue;
      const edgeId=`${fromId}(${fk.columns.join(',')})->${toId}(${fk.refColumns.join(',')})`;
      if(seenEdges.has(edgeId))continue;
      seenEdges.add(edgeId);
      physicalPairs.add(`${fromId.toLowerCase()}->${toId.toLowerCase()}`);
      const optional=fk.columns.some(name=>t.details.columns.find(c=>c.name.toLowerCase()===name.toLowerCase())?.nullable??true);
      edges.push({
        id:edgeId,
        fromTable:fromId,
        fromColumns:fk.columns,
        toTable:toId,
        toColumns:fk.refColumns,
        optional
      });
    }
  }

  const inferredEdges=inferEdges(uniqueItems,physicalPairs);
  const layoutEdges=edges.length?edges:inferredEdges;

  // Sort tables: most-connected first, then alphabetical
  const degree=new Map<string,number>();
  for(const e of layoutEdges){
    degree.set(e.fromTable,(degree.get(e.fromTable)??0)+1);
    degree.set(e.toTable,(degree.get(e.toTable)??0)+1);
  }
  const ordered=[...uniqueItems].sort((a,b)=>{
    const da=degree.get(keyOf(a.schema,a.name))??0;
    const db=degree.get(keyOf(b.schema,b.name))??0;
    if(db!==da)return db-da;
    return a.name.localeCompare(b.name);
  });

  const colsPerRow=Math.max(1,Math.min(4,Math.ceil(Math.sqrt(ordered.length))));
  const tables:DiagramTable[]=[];
  const colY=new Array<number>(colsPerRow).fill(32);

  for(const t of ordered){
    const id=keyOf(t.schema,t.name);
    const fks=fkCols.get(id);
    const primary=t.details.columns.filter(c=>c.primaryKey).map(c=>c.name);
    const nonPkIndexes=t.details.indexes.filter(x=>!(x.unique&&sameColumns(x.columns,primary)));
    const cols:DiagramColumn[]=t.details.columns.map(c=>{
      const own=nonPkIndexes.filter(x=>x.columns.includes(c.name));
      return {
        name:c.name,
        dataType:c.dataType,
        primaryKey:c.primaryKey,
        foreignKey:Boolean(fks?.has(c.name.toLowerCase())),
        unique:own.some(x=>x.unique),
        indexed:own.some(x=>!x.unique),
        nullable:c.nullable
      };
    });
    const shownRows=Math.min(cols.length,MAX_ROWS)+(cols.length>MAX_ROWS?1:0);
    const height=HEADER_HEIGHT+Math.max(1,shownRows)*ROW_HEIGHT+10;
    let col=0;
    for(let c=1;c<colsPerRow;c++){if(colY[c]<colY[col])col=c;}
    const x=32+col*(CARD_WIDTH+GAP_X);
    const y=colY[col];
    colY[col]=y+height+GAP_Y;
    tables.push({id,schema:t.schema,name:t.name,kind:t.kind??'table',columns:cols,x,y,width:CARD_WIDTH,height});
  }

  const defaultTitle=uniqueItems.length===1
    ? `${uniqueItems[0].schema}.${uniqueItems[0].name}`
    : primarySchema || 'Diagram';

  return {
    title:title||defaultTitle,
    schema:primarySchema,
    qualify,
    tables,
    edges,
    inferredEdges,
    canPickTables:options?.canPickTables
  };
}

/**
 * Builds an ER diagram graph from a `CompletionModel` (returned by `db_completion`).
 * If `focusTable` is set, includes that table plus all directly linked tables via FKs.
 */
export function buildDiagram(model:CompletionModel,schema:string,focusTable?:string):DiagramData {
  const byFolded=new Map<string,CompletionModel['tables'][number]>();
  for(const t of model.tables)byFolded.set(keyOf(t.schema,t.name).toLowerCase(),t);

  const selected=new Set<string>();
  if(focusTable){
    const focusKey=keyOf(schema,focusTable).toLowerCase();
    if(byFolded.has(focusKey))selected.add(focusKey);
    for(const fk of model.foreignKeys){
      const fromKey=keyOf(fk.schema,fk.table).toLowerCase();
      const toKey=keyOf(fk.refSchema||fk.schema,fk.refTable).toLowerCase();
      if(fromKey===focusKey&&byFolded.has(toKey))selected.add(toKey);
      if(toKey===focusKey&&byFolded.has(fromKey))selected.add(fromKey);
    }
  }else{
    const inSchema=model.tables.filter(t=>!schema||t.schema.toLowerCase()===schema.toLowerCase());
    for(const t of inSchema.slice(0,DIAGRAM_TABLE_LIMIT))selected.add(keyOf(t.schema,t.name).toLowerCase());
  }

  const fksByTable=new Map<string,ForeignKey[]>();
  for(const fk of model.foreignKeys){
    const k=keyOf(fk.schema,fk.table).toLowerCase();
    const list=fksByTable.get(k)??[];
    list.push(fk);
    fksByTable.set(k,list);
  }

  const items:DiagramSourceTable[]=[];
  for(const k of selected){
    const t=byFolded.get(k);
    if(!t)continue;
    items.push({
      schema:t.schema,
      name:t.name,
      kind:t.kind,
      details:{
        comment:null,
        columns:t.columns.map(c=>({name:c.name,dataType:c.dataType,nullable:c.nullable,default:null,primaryKey:c.primaryKey,comment:null})),
        indexes:[],
        foreignKeys:fksByTable.get(k)??[]
      }
    });
  }

  return buildDiagramFromDetails(items,focusTable?`${schema}.${focusTable}`:(schema||'Database'));
}

/** Exports the diagram to Mermaid `erDiagram` syntax. */
export function diagramToMermaid(data:DiagramData,includeInferred=false):string {
  const safe=(name:string)=>name.replace(/[^a-zA-Z0-9_]/g,'_');
  const lines=['erDiagram'];
  for(const t of data.tables){
    lines.push(`  ${safe(t.name)} {`);
    for(const c of t.columns){
      const type=safe(c.dataType||'text')||'text';
      const keys=[c.primaryKey?'PK':'',c.foreignKey?'FK':'',c.unique&&!c.primaryKey?'UK':''].filter(Boolean).join(',');
      lines.push(`    ${type} ${safe(c.name)}${keys?' '+keys:''}`);
    }
    lines.push('  }');
  }
  const nameById=new Map(data.tables.map(t=>[t.id,safe(t.name)]));
  const allEdges=includeInferred?[...data.edges,...data.inferredEdges]:data.edges;
  for(const e of allEdges){
    const from=nameById.get(e.fromTable);
    const to=nameById.get(e.toTable);
    if(!from||!to)continue;
    const label=e.fromColumns.join(', ');
    const rel=e.inferred?'||..o{':'||--o{';
    lines.push(`  ${to} ${rel} ${from} : "${label.replace(/"/g,'\'')}"`);
  }
  return lines.join('\n')+'\n';
}

export type {ForeignKey};
