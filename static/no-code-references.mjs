/** Declarative references can be repaired without rewriting JavaScript. */
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

export function visitNoCodeScripts(workspace,visit){
  const seen=new Set();
  function script(value){
    if(!record(value)||seen.has(value))return;
    seen.add(value);visit(value);
  }
  for(const value of workspace.scripts||[])script(value);
  for(const archive of [workspace.revisions,workspace.settingHistory]){
    for(const [key,entries]of Object.entries(archive||{})){
      if(!key.startsWith('script:')||!Array.isArray(entries))continue;
      for(const entry of entries)if(record(entry))for(const field of ['value','before','after'])script(entry[field]);
    }
  }
}

export function remapNoCodeRequestReferences(workspace,update){
  visitNoCodeScripts(workspace,script=>{
    for(const action of Array.isArray(script.actions)?script.actions:[]){
      if(!record(action)||action.type!=='request'||typeof action.requestRef!=='string')continue;
      const parts=action.requestRef.split(':');
      if(parts.length!==2||!parts[0]||!parts[1])continue;
      const reference=parts[0]==='draft'?{draftId:parts[1]}:{collectionId:parts[0],itemId:parts[1]};
      update(reference);
      if(typeof reference.draftId==='string'&&reference.draftId)action.requestRef='draft:'+reference.draftId;
      else if(typeof reference.collectionId==='string'&&reference.collectionId&&typeof reference.itemId==='string'&&reference.itemId)action.requestRef=reference.collectionId+':'+reference.itemId;
    }
  });
}

/** Resolve declarative library calls in live and restorable script versions. */
export function remapNoCodeLibraryReferences(workspace,resolve){
  visitNoCodeScripts(workspace,script=>{
    for(const action of Array.isArray(script.actions)?script.actions:[]){
      if(!record(action)||action.type!=='call'||typeof action.moduleRef!=='string'||!action.moduleRef)continue;
      action.moduleRef=resolve(action.moduleRef,script);
    }
  });
}
