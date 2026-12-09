/** A script-invoked relation operates on its caller's pending workspace. */
import {clone,contextFor,newRequest,isRelationRequest} from './core.mjs';
import {PrimaryVariables,responseMetadata} from './runtime.mjs';
import {runRelation,throwIfAborted} from './relations.mjs';
import {makeScriptContext,createScriptHost,scriptRequestReference,scriptRibbonSnapshot,scriptRequestCatalog} from './script-host.mjs';
import {runScript} from './script-runner.mjs';
import {executeRequest} from './execution.mjs';
import {applyScriptWrites} from './scripts.mjs';
import {relationForRequest} from './relation-requests.mjs';
import {createTestPlan,runTestPlan} from './test-plan.mjs';
import {copyAttachments,waitForFile} from './request-files.mjs';

export function createScriptRelationRunner({filesFor=()=>({}),requestFor=()=>null,onResponse=()=>{},getResponses=()=>[],script=runScript,send,onVariables=()=>{},onScript=()=>{},onScriptLog}={}) {
  function finish(result,context,primary,logs){
    if(!context.captureFailure){
      const assertions=[];
      const collect=entries=>{for(const entry of entries){assertions.push(...clone(entry.assertions||[]));if(entry.relationRun)collect(entry.relationRun.entries||[]);}};
      collect(result.entries);
      if(result.status==='cancelled')throw Object.assign(new DOMException(result.error||'リレーションを停止しました。','AbortError'),{logs,assertions});
      if(result.status==='failed')throw Object.assign(new Error(result.error||'リレーションの実行に失敗しました。'),{logs,assertions});
      throwIfAborted(context.signal);
    }
    context.workspace.relationRuns||=[];context.workspace.relationRuns.push(clone(result));
    return {result,primary:primary.snapshot(),primaryRows:clone(primary.rows),logs};
  }
  async function run(relation,context,ancestors=[]) {
    const {workspace,signal,requestRef,ribbonScopeId}=context;
    const environmentId=context.environmentOverride!==undefined?context.environmentOverride:context.environmentId??workspace.environmentId??'';
    throwIfAborted(signal);
    if(ancestors.includes(relation.id))throw new Error('同じリレーションを再帰的に実行できません。');
    if(ancestors.length>=16)throw new Error('リレーションの呼び出しが深すぎます。');
    const stack=[...ancestors,relation.id],primary=context.primaryState||new PrimaryVariables(),logs=[];
    const ownerTab=context.ownerTab||scriptRequestCatalog(workspace,{preferCanonical:true}).find(entry=>entry.id===requestRef);
    if(!context.primaryState){
      if(Array.isArray(context.primaryRows))primary.rows=clone(context.primaryRows);
      else primary.apply(Object.entries(context.primary||{}).map(([key,value])=>({key,value})));
    }
    if((relation.testPlan?.enabled||context.failedRun)&&!context.testPlanCase){
      // Capture definitions and all variable rows before any asynchronous work.
      // Each case gets a fresh private workspace, while its own steps share it.
      const baseline=clone(workspace),initialPrimary=clone(primary.rows),definition=clone(relation);
      createTestPlan(definition,{workspace:baseline,currentEnvironmentId:environmentId,failedRun:context.failedRun});
      const catalog=scriptRequestCatalog(baseline,{preferCanonical:true});
      const originals=new Map(catalog.map(entry=>[entry.id,{...entry,id:entry.draftId||entry.id}]));
      const attachments=new Map(),captureController=new AbortController(),abortCapture=()=>captureController.abort();
      signal?.addEventListener('abort',abortCapture,{once:true});if(signal?.aborted)abortCapture();
      try{
      for(const entry of catalog.filter(entry=>{
        const body=entry.request?.body;
        return body&&!body.disabled&&(body.mode==='file'||body.mode==='formdata'&&body.formdata?.some(row=>row.type==='file'&&row.disabled!==true&&row.enabled!==false));
      })){
        // Call synchronously to capture the current picker selection, but only
        // await its bytes/error if this target is actually used. Unrelated or
        // unselected upload drafts must not block the chosen API cases.
        let pending;try{pending=filesFor(originals.get(entry.id),captureController.signal);}catch(error){pending=Promise.reject(error);}
        attachments.set(entry.id,Promise.resolve(pending).then(files=>({files:copyAttachments(files)})).catch(error=>({error})));
      }
      throwIfAborted(signal);
      const result=await runTestPlan(definition,{workspace:baseline,currentEnvironmentId:environmentId,failedRun:context.failedRun,signal,onProgress:context.onProgress,
        executeCase:async(caseDefinition,{unit,environmentId:selected,signal:caseSignal,onProgress})=>{
          const isolated=clone(baseline),casePrimary=new PrimaryVariables(),responses=new Map();casePrimary.rows=clone(initialPrimary);isolated.environmentId=selected;
          const owner=ownerTab?clone(ownerTab):undefined;
          if(owner?.request?.relation)owner.request.relation=clone(caseDefinition);
          const caseRunner=createScriptRelationRunner({script,send,onScript,onScriptLog,
            filesFor:async(target,targetSignal)=>{
              const pending=attachments.get(scriptRequestReference(target));if(!pending)return {};
              const captured=await waitForFile(pending,targetSignal);if(captured.error)throw captured.error;
              return copyAttachments(captured.files);
            },
            requestFor:target=>originals.get(scriptRequestReference(target))||null,
            getResponses:()=>[...responses.values()].map(clone),
            onResponse:(target,response)=>{
              const reference=scriptRequestReference(target);
              responses.set(reference,{id:reference?.startsWith('draft:')?reference:'request:'+reference,requestId:reference,name:target.name,response:responseMetadata(response)});
            }});
          const output=await caseRunner(caseDefinition,{...context,workspace:isolated,signal:caseSignal,environmentId:selected,environmentOverride:selected,
            primaryState:casePrimary,ownerTab:owner,captureFailure:true,testPlanCase:true,failedRun:undefined,ancestorRelationIds:ancestors,onProgress});
          logs.push(...output.logs.map(clone));return output.result;
        }});
      return finish(result,context,primary,logs);
      }finally{abortCapture();signal?.removeEventListener('abort',abortCapture);}
    }
    const nested=(next,options)=>run(next,{...options,environmentOverride:context.environmentOverride,testPlanCase:context.testPlanCase},stack);
    const host=()=>createScriptHost({workspace,primary,environmentId,environmentOverride:context.environmentOverride,requestRef,filesFor,onResponse,getResponses,runRelation:nested,...(send?{send}:{})});
    const environment=()=>workspace.environments?.find(item=>item.id===environmentId);
    const rememberLogs=output=>{for(const entry of output.logs||[])logs.push(clone(entry));onScript(output);};
    const result=await runRelation(relation,{
      workspace,signal,environmentId,onProgress:context.onProgress,primary:()=>primary.snapshot(),
      writePrimary:writes=>{primary.apply(writes);onVariables(false);},
      capturePrimary:keys=>{const restore=primary.capture(keys);return ()=>{restore();onVariables(false);};},
      variables:tab=>contextFor({...workspace,environmentId},tab||ownerTab||{request:newRequest()},primary.rows).vars,
      execute:async(tab,{signal})=>{
        if(isRelationRequest(tab.request)){
          const definition=relationForRequest(tab.request,tab.name),selected=context.environmentOverride!==undefined?context.environmentOverride:definition.testPlan?.enabled?environmentId:definition.environmentId||environmentId,began=Date.now();
          if(selected&&!(workspace.environments||[]).some(item=>item.id===selected))throw new Error('実行に使用する環境がありません。');
          const output=await run(definition,{workspace,signal,environmentId:selected,primaryState:primary,ownerTab:tab,
            requestRef:scriptRequestReference(tab),ribbonScopeId:scriptRibbonSnapshot(workspace,{ribbonOwner:tab}).ribbonScopeId,captureFailure:true,
            environmentOverride:context.environmentOverride,testPlanCase:context.testPlanCase},stack);
          logs.push(...output.logs.map(clone));
          const response={type:'relation',run:output.result,elapsed_ms:Date.now()-began,received_at:new Date().toISOString()};
          onResponse(tab,response,selected);return response;
        }
        const files=await filesFor(tab,signal);throwIfAborted(signal);
        const original=requestFor(tab),shape=request=>({mode:request?.body?.mode,file:request?.body?.file,binary:request?.body?.binary,formdata:request?.body?.formdata});
        if(original&&JSON.stringify(shape(original.request))!==JSON.stringify(shape(tab.request))&&Object.values(files||{}).some(value=>Array.isArray(value)&&value.length))
          throw new Error('スクリプトが添付ファイル欄を変更しました。ファイルを選択し直してから送信してください。');
        const response=await executeRequest({workspace,tab,files,primary,environmentId,signal,script,scriptCall:host(),onScript:rememberLogs,onVariables,onScriptLog,
          filesFor,requestFor,getResponses,onResponse,relationAncestors:stack,environmentOverride:context.environmentOverride,testPlanCase:context.testPlanCase,...(send?{send}:{})});
        if(response.type!=='relation')throwIfAborted(signal);onResponse(tab,response,environmentId);return response;
      },
      executeScript:async(saved,{signal,input,raw,step})=>{
        const snapshot=makeScriptContext(workspace,primary,{input,scriptId:saved.id,result:raw,environmentId,ribbonScopeId});
        if(step?.inputFormat==='arguments'&&saved.kind==='module')snapshot.entryPoint=step.functionName;
        // Variables and ribbon operations keep the captured relation owner.
        snapshot.requestRef=requestRef||null;
        if(ownerTab){snapshot.variableContext=clone({collectionId:ownerTab.collectionId,pendingFolderId:ownerTab.pendingFolderId,request:ownerTab.request});snapshot.variables=contextFor({...workspace,environmentId},ownerTab,primary.rows).vars;}
        try{
          const output=await script(saved.source,snapshot,{signal,timeoutMs:saved.timeoutMs,onCall:host(),onLog:entry=>onScriptLog?.({phase:'relation',...entry})});
          throwIfAborted(signal);
          if(Object.hasOwn(output,'request')||Object.hasOwn(output,'response'))throw new Error('リレーションのスクリプトではリクエスト・レスポンスを書き換えられません。');
          onVariables(applyScriptWrites(workspace,primary,environment(),output),output);rememberLogs({...output,phase:'relation'});return output;
        }catch(error){rememberLogs({phase:'relation',logs:error.logs||[],assertions:error.assertions||[],error:error.message});throw error;}
      }
    });
    return finish(result,context,primary,logs);
  }
  return (relation,context)=>run(relation,context,context.ancestorRelationIds||[]);
}
