/** Request execution orchestrates pure compilation, isolated scripts and HTTP I/O. */
import {clone,compileRequest,isRelationRequest} from './core.mjs';
import {requestAutomation,responseMetadata,extractionWrites,PrimaryVariables} from './runtime.mjs';
import {applyScriptWrites} from './scripts.mjs';
import {applyRequestMutation,applyResponseMutation} from './script-response.mjs';
import {throwIfAborted,validateRelation} from './relations.mjs';
import {runScript} from './script-runner.mjs';
import {makeScriptContext,scriptRibbonSnapshot,scriptRequestReference} from './script-host.mjs';
import {sendThroughProxy} from './transport.mjs';
import {copyAttachments,remapScriptAttachments} from './request-files.mjs';
import {createScriptRelationRunner} from './script-relations.mjs';
import {relationForRequest} from './relation-requests.mjs';
export async function executeRequest({workspace,tab,files={},primary,environmentId=workspace.environmentId,signal,
  send=sendThroughProxy,script=runScript,onVariables=()=>{},onScript=()=>{},onProgress,scriptCall,onScriptLog,
  filesFor=()=>({}),requestFor=()=>null,getResponses=()=>[],onResponse=()=>{},onRelationProgress,relationAncestors=[],environmentOverride,testPlanCase=false,failedRun}) {
  throwIfAborted(signal);
  if(isRelationRequest(tab.request)){
    const began=Date.now(),definition=relationForRequest(clone(tab.request),tab.name),selected=environmentOverride!==undefined?environmentOverride:definition.testPlan?.enabled||failedRun?environmentId:definition.environmentId||environmentId;
    if(selected&&!(workspace.environments||[]).some(item=>item.id===selected))throw new Error('実行に使用する環境がありません。');
    const run=createScriptRelationRunner({filesFor,requestFor,getResponses,onResponse,script,send,onVariables,onScript,onScriptLog});
    const output=await run(definition,{workspace,signal,environmentId:selected,primaryState:primary,ownerTab:tab,
      requestRef:scriptRequestReference(tab),ribbonScopeId:scriptRibbonSnapshot(workspace,{ribbonOwner:tab}).ribbonScopeId,
      captureFailure:true,ancestorRelationIds:relationAncestors,onProgress:onRelationProgress,environmentOverride,testPlanCase,failedRun});
    onVariables(true);
    return {type:'relation',run:output.result,elapsed_ms:Date.now()-began,received_at:new Date().toISOString()};
  }
  const snapshot=clone(tab),view={...workspace,environmentId},automation=requestAutomation(snapshot.request),scripts=clone(workspace.scripts||[]),bindings=clone(workspace.scriptBindings||{});
  const ribbonScopeId=scriptRibbonSnapshot(workspace,{ribbonOwner:tab}).ribbonScopeId;
  const assertions=[];
  let attachments=copyAttachments(typeof files?.then==='function'?await files:files);throwIfAborted(signal);
  const environment=workspace.environments.find(e=>e.id===environmentId);
  async function run(source,result,phase,preview=[]) {
    if(!automation.enabled)return;
    const scriptId=automation[`${phase}ScriptId`];
    let phaseAssertions=[];
    try {
      let timeoutMs=automation.timeoutMs,saved;
      if(scriptId){saved=scripts.find(item=>item.id===scriptId);if(!saved)throw new Error(`スクリプトが見つかりません: ${scriptId}`);source=saved.source;timeoutMs=saved.timeoutMs;}
      const inlineScript=scriptId?undefined:{kind:'script',mode:automation[`${phase}Mode`],actions:clone(automation[`${phase}Actions`]),bindingId:automation.scriptBindingId};
      if(!source.trim()&&(saved||inlineScript)?.mode!=='actions')return;
      onProgress?.({phase:phase==='before'?'script':'processing'});
      const previewRows=preview.map(row=>({key:row.key,value:row.value}));
      const metadata=responseMetadata(result),previewPrimary=new PrimaryVariables();
      previewPrimary.rows=clone(primary.rows);previewPrimary.apply(previewRows);
      const scriptContext=makeScriptContext(workspace,previewPrimary,{tab:snapshot,result,ribbonScopeId,environmentId});
      scriptContext.workspace.scripts=clone(scripts);scriptContext.workspace.scriptBindings=clone(bindings);
      const output=await script(source,{...scriptContext,
        primaryCommitBaseline:primary.snapshot(),primaryRowsCommitBaseline:clone(primary.rows),
        scripts:clone(scripts),bindings:clone(bindings),bindingId:automation.scriptBindingId,data:clone(workspace.scriptData||{}),scriptId,inlineScript,input:phase==='before'?clone(snapshot.request):metadata},
      {signal,timeoutMs,onCall:scriptCall,onLog:entry=>onScriptLog?.({phase,...entry})});
      phaseAssertions=output.assertions||[];
      throwIfAborted(signal);
      const changedRequest=Object.hasOwn(output,'request')?applyRequestMutation(snapshot.request,output.request):snapshot.request;
      if(phase!=='before'&&Object.hasOwn(output,'request'))throw new Error('送信後のリクエストは変更できません。送信前スクリプトで変更してください。');
      const changedAttachments=Object.hasOwn(output,'request')?remapScriptAttachments(snapshot.request,changedRequest,attachments,output.attachmentRows):attachments;
      const changedResponse=Object.hasOwn(output,'response')?applyResponseMutation(result,output.response):result;
      let changes=output;
      if(phase==='after'){
        // The preview is read-only context for existing scripts. Only extraction
        // from the processed response is committed; explicit script writes win.
        const extracted=extractionWrites(automation.extractions,responseMetadata(changedResponse));
        changes={...output,writes:{...output.writes,primary:[...extracted,...(output.writes?.primary||[])]}};
      }else if(Object.hasOwn(output,'request')){
        // Compile against staged variable writes before changing any live state.
        const staged=clone(view);
        const stagedPrimary=new PrimaryVariables();stagedPrimary.rows=clone(primary.rows);
        applyScriptWrites(staged,stagedPrimary,staged.environments.find(item=>item.id===environmentId),changes);
        if(isRelationRequest(changedRequest))validateRelation(relationForRequest(changedRequest,snapshot.name),staged);
        else compileRequest(staged,{...snapshot,request:changedRequest},changedAttachments,stagedPrimary.rows);
      }
      onVariables(applyScriptWrites(workspace,primary,environment,changes),changes);
      if(phase==='before'){snapshot.request=changedRequest;attachments=changedAttachments;}
      onScript({phase,logs:output.logs,result:output.result,assertions:phaseAssertions,error:null});
      return changedResponse;
    } catch(error){phaseAssertions=error.assertions||phaseAssertions;onScript({phase,logs:error.logs||[],assertions:phaseAssertions,error:error.message});throw error;}
    finally{assertions.push(...phaseAssertions.map(row=>({...row,phase})));}
  }
  await run(automation.before,null,'before');
  throwIfAborted(signal);
  if(isRelationRequest(snapshot.request))return executeRequest({workspace,tab:snapshot,primary,environmentId,signal,send,script,onVariables,onScript,onProgress,scriptCall,onScriptLog,
    filesFor,requestFor,getResponses,onResponse,onRelationProgress,relationAncestors,environmentOverride,testPlanCase,failedRun});
  const compiled=compileRequest(view,snapshot,attachments,primary.rows);
  const received=await send(compiled.payload,signal,onProgress);
  try{throwIfAborted(signal);}catch(error){error.response=clone(received);throw error;}
  let result={...received,received_at:new Date().toISOString(),automationErrors:[]},preview=[],extracted=false;
  try {preview=extractionWrites(automation.extractions,responseMetadata(result));}catch{}
  try {
    const processed=await run(automation.after,result,'after',preview);
    if(processed){result=processed;extracted=true;}
  }
  catch(error){if(error.name==='AbortError'){error.response=clone(result);throw error;}result.automationErrors.push(error.message);}
  try {if(!extracted){primary.apply(extractionWrites(automation.extractions,responseMetadata(result)));onVariables(false);}}
  catch(error){if(!result.automationErrors.includes(error.message))result.automationErrors.push(error.message);}
  return {...result,assertions};
}
