/** Declarative references can be repaired without rewriting JavaScript. */
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

export function visitNoCodeScripts(workspace,visit){
  const seen=new Set();
  function script(value){
    if(!record(value)||seen.has(value))return;
    seen.add(value);visit(value);
  }
  for(const value of workspace.scripts||[])script(value);
  // Request hooks share the same declarative references as saved scripts.
  // Visit their actual action objects, including restorable request versions.
  const seenRequests=new Set();
  function request(value){
    if(!record(value)||seenRequests.has(value))return;seenRequests.add(value);
    const config=value._minipost;
    if(record(config))for(const phase of ['before','after'])if(Array.isArray(config[phase+'Actions']))
      visit({actions:config[phase+'Actions'],bindingId:config.scriptBindingId});
  }
  function items(values){for(const value of values||[]){if(Array.isArray(value.item))items(value.item);if(value.request)request(value.request);}}
  for(const collection of workspace.collections||[])items(collection.item);
  for(const tab of workspace.tabs||[])request(tab.request);
  for(const entry of workspace.history||[])request(entry.tab?.request);
  for(const archive of [workspace.revisions,workspace.settingHistory]){
    for(const [key,entries]of Object.entries(archive||{})){
      if(!Array.isArray(entries))continue;
      for(const entry of entries)if(record(entry))for(const field of ['value','before','after']){
        if(key.startsWith('script:'))script(entry[field]);
        else if(/^(request|draft):/.test(key))request(entry[field]?.request||entry[field]);
      }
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
