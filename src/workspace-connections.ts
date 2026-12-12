import type {Memento} from 'vscode';
import type {SourceFolder} from './sidecar';

export type Scope='all'|'workspace';
type State={
  scope:Scope;
  ids:string[];
  defaultId?:string;
  schemas:Record<string,string>;
};
const key='db.workspaceConnections';

export class WorkspaceConnections {
  private state:State;
  constructor(private readonly storage?:Memento){
    this.state=storage?.get<State>(key)??{scope:'all',ids:[],schemas:{}};
  }

  get enabled(){return Boolean(this.storage);}
  get scope(){return this.state.scope;}
  get defaultId(){return this.state.defaultId;}
  has(id:string){return this.state.ids.includes(id);}
  visible(id:string){return this.scope==='all'||this.has(id);}
  schema(id:string){return this.state.schemas[id];}

  folders(all:SourceFolder[],visible:ReadonlyMap<string,unknown>){
    if(this.scope==='all')return all;
    return all.map(folder=>({...folder,sources:folder.sources.filter(id=>visible.has(id))}))
      .filter(folder=>folder.sources.length>0);
  }

  private async save(next:State){
    if(!this.storage)return;
    await this.storage.update(key,next);
    this.state=next;
  }

  setScope(scope:Scope){return this.save({...this.state,scope});}
  link(ids:string[]){
    const linked=[...new Set([...this.state.ids,...ids])];
    return this.save({...this.state,ids:linked,scope:'workspace'});
  }
  unlink(ids:string[]){
    const next={...this.state,ids:this.state.ids.filter(id=>!ids.includes(id)),schemas:{...this.state.schemas}};
    if(next.defaultId&&ids.includes(next.defaultId))delete next.defaultId;
    for(const id of ids)delete next.schemas[id];
    return this.save(next);
  }
  setDefault(id:string|undefined){
    if(id&&!this.has(id))throw new Error('Link this connection to the workspace first.');
    return this.save({...this.state,defaultId:id});
  }
  rememberSchema(id:string,schema?:string){
    const schemas={...this.state.schemas};
    if(schema)schemas[id]=schema;
    else delete schemas[id];
    return this.save({...this.state,schemas});
  }
}
