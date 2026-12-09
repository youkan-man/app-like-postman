/** Saved relations supply the scenario; a test plan selects independent executions. */
import {clone,uid} from './core.mjs';
import {validateRelation,validateRelationDataset,summarizeRelationRun,throwIfAborted,wait} from './relations.mjs';

export const TEST_PLAN_VERSION=1;
export const MAX_TEST_PLAN_CASES=10000;
export const TEST_PLAN_PROGRESS_INTERVAL_MS=50;
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const failed=value=>['failed','completed_with_errors'].includes(value?.status);
const freeze=value=>{
  if(value&&typeof value==='object'&&!Object.isFrozen(value)){
    for(const child of Object.values(value))freeze(child);
    Object.freeze(value);
  }
  return value;
};

/** Empty arrays are valid drafts, but createTestPlan rejects empty execution selections. */
export function normalizeTestPlan(value) {
  if(value!==undefined&&!record(value))throw new Error('試験の実行設定が不正です。');
  const config=value||{},enabled=config.enabled??false;
  if(typeof enabled!=='boolean')throw new Error('試験の実行設定の有効状態が不正です。');
  const environmentIds=config.environmentIds===undefined?['']:config.environmentIds;
  if(!Array.isArray(environmentIds)||environmentIds.some(id=>typeof id!=='string'))throw new Error('使用する環境を選択してください。');
  const caseIds=config.caseIds===undefined?null:config.caseIds;
  if(caseIds!==null&&(!Array.isArray(caseIds)||caseIds.some(id=>typeof id!=='string'||!id)))throw new Error('試験データのケース選択が不正です。');
  return {...clone(config),enabled,environmentIds:[...new Set(environmentIds)],caseIds:caseIds===null?null:[...new Set(caseIds)]};
}

/** Names can duplicate; persisted identities, including the original round, cannot. */
export function testPlanUnitKey({environmentId='',datasetCaseId=null,round=1}) {
  if(typeof environmentId!=='string'||datasetCaseId!==null&&(typeof datasetCaseId!=='string'||!datasetCaseId)||!Number.isSafeInteger(round)||round<1)
    throw new Error('試験ケースの実行識別子が不正です。');
  return JSON.stringify([environmentId,datasetCaseId,round]);
}

function unitIdentity(unit) {
  const key=testPlanUnitKey(unit);
  return {...unit,key,id:'test-plan:'+key,testPlanUnitKey:key};
}

/** Return exact failed units in the original queue order, never two independent sets. */
export function failedTestPlanUnits(run) {
  if(!record(run)||run.testPlan?.version!==TEST_PLAN_VERSION||!Array.isArray(run.testPlan.units)||!Array.isArray(run.cases))
    throw new Error('この結果には再試験できるケースの実行記録がありません。');
  const units=new Map();
  for(const value of run.testPlan.units){
    if(!record(value))throw new Error('試験ケースの実行記録が不正です。');
    const key=testPlanUnitKey(value);
    if(value.key!==key||value.testPlanUnitKey!==key||units.has(key))throw new Error('試験ケースの実行記録が重複、または変更されています。');
    units.set(key,value);
  }
  const selected=new Set();
  for(const item of run.cases){
    if(!failed(item))continue;
    const key=testPlanUnitKey(item),unit=units.get(key);
    if(!unit||item.testPlanUnitKey!==key||item.id!==unit.id)throw new Error('失敗したケースの実行記録が見つかりません。');
    selected.add(key);
  }
  return freeze([...units].filter(([key])=>selected.has(key)).map(([,unit])=>clone(unit)));
}

/**
 * Snapshot the definition and selection synchronously, before any user execution.
 * '' selects the captured current environment; an empty current ID means no environment.
 * failedRun selects its precise failed (environment, dataset row, round) units while
 * the scenario and row values are read from the latest supplied relation.
 */
export function createTestPlan(relation,{workspace,currentEnvironmentId=workspace?.environmentId||'',failedRun}={}) {
  if(!record(workspace)||!Array.isArray(workspace.environments))throw new Error('試験するワークスペースがありません。');
  if(!record(relation)||typeof relation.id!=='string'||!relation.id)throw new Error('試験するリレーションがありません。');
  if(typeof currentEnvironmentId!=='string')throw new Error('選択中の環境が不正です。');
  const definition=clone(relation),config=normalizeTestPlan(definition.testPlan);
  if(failedRun===undefined&&!config.environmentIds.length)throw new Error('試験する環境を1つ以上選択してください。');
  if(failedRun===undefined&&config.caseIds?.length===0)throw new Error('試験するデータ行を1つ以上選択してください。');
  validateRelationDataset(definition.dataset,{complete:false});
  const dataset=definition.dataset?.enabled?definition.dataset:null;
  const rows=dataset?.rows||[],rowById=new Map(rows.map((row,index)=>[row.id,{row,index}]));
  const environments=new Map(workspace.environments.map(environment=>[environment.id,environment]));
  const environment=id=>{
    if(id&&!environments.has(id))throw new Error('実行に使用する環境がありません: '+id);
    return {environmentId:id,environmentName:id?environments.get(id).name||'名前なしの環境':'環境なし'};
  };
  function selectedRow(id) {
    if(id===null){
      if(dataset)throw new Error('試験データの構成が変更されています。実行するケースを選び直してください。');
      return {datasetCaseId:null,rowId:null,caseName:'既定ケース',datasetCaseIndex:1,values:{}};
    }
    const selected=rowById.get(id);
    if(!selected)throw new Error('試験データの行が見つかりません: '+id);
    if(!selected.row.enabled)throw new Error('試験データの行が無効です: '+(selected.row.name||id));
    return {datasetCaseId:id,rowId:id,caseName:selected.row.name||'ケース '+(selected.index+1),datasetCaseIndex:selected.index+1,values:clone(selected.row.values)};
  }
  let units=[];
  if(failedRun!==undefined){
    if(failedRun?.relationId!==definition.id||typeof failedRun?.id!=='string'||!failedRun.id)throw new Error('別のリレーションの失敗結果は再試験できません。');
    const previous=failedTestPlanUnits(failedRun);
    if(!previous.length)throw new Error('再試験する失敗ケースがありません。');
    units=previous.map(unit=>unitIdentity({...environment(unit.environmentId),...selectedRow(unit.datasetCaseId),round:unit.round}));
  }else{
    const ids=[...new Set(config.environmentIds.map(id=>id||currentEnvironmentId))];
    const targets=ids.map(environment);
    let selectedRows;
    if(dataset){
      if(config.caseIds!==null)for(const id of config.caseIds)selectedRow(id);
      const selected=config.caseIds===null?null:new Set(config.caseIds);
      selectedRows=rows.filter(row=>row.enabled&&(!selected||selected.has(row.id))).map(row=>selectedRow(row.id));
      if(!selectedRows.length)throw new Error('試験する有効なデータ行がありません。');
    }else{
      if(config.caseIds!==null)throw new Error('選択したデータ行を使うには試験データを有効にしてください。');
      selectedRows=[selectedRow(null)];
    }
    const rounds=Number(definition.repeat);
    if(!Number.isSafeInteger(rounds)||rounds<1)throw new Error('全体の繰り返し回数を1以上の整数にしてください。');
    if(targets.length*selectedRows.length*rounds>MAX_TEST_PLAN_CASES)throw new Error(`1回の試験は${MAX_TEST_PLAN_CASES}ケース以内にしてください。環境・データ行・回数を減らしてください。`);
    for(const target of targets)for(let round=1;round<=rounds;round++)for(const row of selectedRows)
      units.push(unitIdentity({...target,...row,round}));
  }
  if(units.length>MAX_TEST_PLAN_CASES)throw new Error(`1回の試験は${MAX_TEST_PLAN_CASES}ケース以内にしてください。`);
  // Validate every selected row and every direct request/script reference before
  // the first case. Unselected rows cannot accidentally become execution input.
  const selectedIds=new Set(units.map(unit=>unit.datasetCaseId));
  const validation=clone(definition);
  if(dataset)validation.dataset.rows=rows.filter(row=>selectedIds.has(row.id));
  validateRelation(validation,workspace);
  units=units.map((unit,index)=>({...unit,index:index+1}));
  return freeze({version:TEST_PLAN_VERSION,definition,config,units,
    environmentIds:[...new Set(units.map(unit=>unit.environmentId))],
    caseIds:[...new Set(units.map(unit=>unit.datasetCaseId))],
    currentEnvironmentId,attempt:failedRun?(Number(failedRun.testPlan.attempt)||1)+1:1,
    ...(failedRun?{retryParentRunId:failedRun.id}:{})});
}

function caseDefinition(plan,unit) {
  const definition=clone(plan.definition);
  definition.testPlan={...clone(plan.config),enabled:false};
  definition.repeat=1;definition.intervalMs=0;definition.environmentId=unit.environmentId;
  if(unit.datasetCaseId!==null){
    definition.dataset={...definition.dataset,enabled:true,rows:[clone(definition.dataset.rows.find(row=>row.id===unit.datasetCaseId))]};
  }
  return definition;
}

function hasFailure(run) {
  return failed(run)||Boolean(run?.error)||(run?.cases||[]).some(failed)||(run?.entries||[]).some(entry=>
    failed(entry)||(entry.assertions||[]).some(check=>check.passed===false)||entry.relationRun&&hasFailure(entry.relationRun));
}

function finishInterruptedEntries(entries,status,message) {
  for(const entry of entries){
    if(entry.status==='running')Object.assign(entry,{status,error:entry.error||message});
    if(entry.relationRun){
      finishInterruptedEntries(entry.relationRun.entries||[],status,message);
      if(entry.relationRun.status==='running')Object.assign(entry.relationRun,{status,error:entry.relationRun.error||message});
    }
  }
}

/**
 * executeCase(definition, {unit, environmentId, signal, onProgress}) returns a
 * RelationRun, or {run: RelationRun}. Each invocation gets a new definition;
 * unit is frozen. The host owns an independent captured workspace/PrimaryVariables
 * for that invocation and must propagate the selected environment through nested
 * relations. State remains shared only by the steps inside that invocation.
 * The executor cooperatively aborts its network/Workers and settles after cleanup;
 * the coordinator awaits that settlement so final response evidence is retained.
 */
export async function runTestPlan(relation,{workspace,currentEnvironmentId=workspace?.environmentId||'',failedRun,
  signal,onProgress,executeCase}={}) {
  if(typeof executeCase!=='function')throw new Error('試験ケースの実行処理が設定されていません。');
  if(onProgress!==undefined&&typeof onProgress!=='function')throw new Error('試験の進捗処理が不正です。');
  const plan=createTestPlan(relation,{workspace,currentEnvironmentId,failedRun});
  const began=Date.now(),run={id:uid(),relationId:plan.definition.id,name:plan.definition.name,status:'running',
    environmentId:plan.environmentIds.length===1?plan.environmentIds[0]:'',
    environmentName:plan.environmentIds.length===1?plan.units[0].environmentName:'複数の環境',
    startedAt:new Date(began).toISOString(),entries:[],cases:plan.units.map(unit=>({
      id:unit.id,testPlanUnitKey:unit.key,datasetCaseId:unit.datasetCaseId,rowId:unit.rowId,
      name:unit.caseName,index:unit.index,round:unit.round,datasetCaseIndex:unit.datasetCaseIndex,
      environmentId:unit.environmentId,environmentName:unit.environmentName,values:clone(unit.values),status:'queued',attempt:plan.attempt
    })),testPlan:{version:TEST_PLAN_VERSION,configuration:clone(plan.config),definition:clone(plan.definition),
      currentEnvironmentId:plan.currentEnvironmentId,environmentIds:clone(plan.environmentIds),caseIds:clone(plan.caseIds),
      units:clone(plan.units),attempt:plan.attempt},...(plan.retryParentRunId?{retryParentRunId:plan.retryParentRunId}:{})};
  const byUnit=new Map(plan.units.map(unit=>[unit.key,[]]));
  let active=null,timer=null,lastEmission=0,pendingEmission=false,finished=false,fatalProgressError=null;
  const caseFields=unit=>({caseId:unit.id,caseName:unit.caseName,caseIndex:unit.index,datasetCaseId:unit.datasetCaseId,datasetCaseIndex:unit.datasetCaseIndex,
    round:unit.round,environmentId:unit.environmentId,environmentName:unit.environmentName,testPlanUnitKey:unit.key});
  const currentFields=['stepId','index','stepPath','type','requestName','iteration','phase','status','attempt','nextDelayMs'];
  const currentFor=(value,unit)=>value?{...Object.fromEntries(currentFields.filter(key=>value[key]!==undefined).map(key=>[key,value[key]])),...caseFields(unit)}:null;
  function materialize(){
    if(!active?.pending)return;
    // Only the active case is copied at a display tick or its final boundary.
    // Repeated progress never serializes every completed case's response body.
    active.pending=false;
    const snapshot=clone(active.latest);active.snapshot=snapshot;
    byUnit.set(active.unit.key,snapshot.entries.map(entry=>({...entry,
      ...(entry.caseId?{sourceCaseId:entry.caseId}:{}),...caseFields(active.unit)})));
    if(snapshot.id)active.current.sourceRunId=snapshot.id;
    if(snapshot.error)active.current.error=snapshot.error;
  }
  const summarize=()=>{
    run.entries=plan.units.flatMap(unit=>byUnit.get(unit.key));
    run.summary=summarizeRelationRun(run);
    for(const status of ['queued','running','skipped'])run.summary.cases[status]=run.cases.filter(value=>value.status===status).length;
  };
  const clearProgressTimer=()=>{if(timer!==null)clearTimeout(timer);timer=null;};
  function deliver(){
    clearProgressTimer();
    if(finished||!onProgress||!pendingEmission)return;
    materialize();summarize();pendingEmission=false;lastEmission=Date.now();onProgress(clone(run));
  }
  function emit(force=false){
    pendingEmission=true;
    if(!onProgress||finished)return;
    if(force||Date.now()-lastEmission>=TEST_PLAN_PROGRESS_INTERVAL_MS){deliver();return;}
    if(timer===null)timer=setTimeout(()=>{
      timer=null;
      try{deliver();}
      catch(error){
        // A malformed deferred snapshot must fail its case, never escape as an
        // uncaught timer exception or allow its executor to report success.
        if(active){active.failure??=error;active.controller.abort();}
        else fatalProgressError=error;
      }
    },Math.max(0,TEST_PLAN_PROGRESS_INTERVAL_MS-(Date.now()-lastEmission)));
  }
  const skip=(from,reason)=>{for(let index=from;index<run.cases.length;index++)if(run.cases[index].status==='queued')Object.assign(run.cases[index],{status:'skipped',skipReason:reason});};
  let stoppedByFailure=false;
  try{
  emit(true);
  for(const [index,unit] of plan.units.entries()){
    if(fatalProgressError)throw fatalProgressError;
    if(signal?.aborted){run.status='cancelled';run.error='試験を停止しました。';skip(index,'cancelled');break;}
    const current=run.cases[index],caseBegan=Date.now();
    Object.assign(current,{status:'running',startedAt:new Date(caseBegan).toISOString()});
    const controller=new AbortController(),abort=()=>controller.abort();
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
    const state={unit,current,controller,receiving:true,latest:null,snapshot:null,pending:false,failure:null};active=state;
    run.current={...caseFields(unit),phase:'case',status:'running'};
    const capture=(value,publish=true)=>{
      if(!state.receiving)return;
      try{
        const observed=value?.run||value;
        if(!record(observed)||!Array.isArray(observed.entries)||observed.entries.some(entry=>!record(entry))||
          observed.current!==undefined&&observed.current!==null&&!record(observed.current))throw new Error('試験ケースの実行結果が不正です。');
        state.latest=observed;state.pending=true;run.current=currentFor(observed.current,unit);
        if(publish)emit();
      }catch(error){state.failure??=error;controller.abort();throw error;}
    };
    try{
      // Preserve synchronous Stop before the first executor starts; following
      // case transitions are coalesced with their leaf progress.
      emit(index===0);throwIfAborted(controller.signal);
      const previous=plan.units[index-1];
      if(previous&&previous.environmentId===unit.environmentId&&previous.round!==unit.round)await wait(Number(plan.definition.intervalMs)||0,controller.signal);
      throwIfAborted(controller.signal);
      const output=await executeCase(caseDefinition(plan,unit),{
        unit,environmentId:unit.environmentId,signal:controller.signal,onProgress:value=>capture(value)
      });
      capture(output,false);materialize();if(state.failure)throw state.failure;throwIfAborted(signal);
      const lastRun=state.snapshot;
      if(lastRun.status==='cancelled'){
        current.status='cancelled';run.status='cancelled';run.error=lastRun.error||'試験ケースが停止しました。';skip(index+1,'cancelled');
        current.error=run.error;finishInterruptedEntries(byUnit.get(unit.key),'cancelled',run.error);
      }else if(!['succeeded','failed','completed_with_errors'].includes(lastRun.status)){
        throw new Error('試験ケースの実行が完了していません。');
      }else current.status=hasFailure(lastRun)?'failed':'succeeded';
    }catch(error){
      try{materialize();}catch(snapshotError){state.failure??=snapshotError;}
      error=state.failure||error;
      const cancelled=signal?.aborted||!state.failure&&error?.name==='AbortError';
      current.status=cancelled?'cancelled':'failed';current.error=error?.message||String(error);
      finishInterruptedEntries(byUnit.get(unit.key),current.status,current.error);
      if(cancelled){run.status='cancelled';run.error=current.error;skip(index+1,'cancelled');}
    }finally{
      state.receiving=false;signal?.removeEventListener('abort',abort);
      current.finishedAt=new Date().toISOString();current.elapsed_ms=Math.max(0,Date.now()-caseBegan);
      run.current=null;emit(current.status==='failed'||current.status==='cancelled');active=null;
    }
    if(run.status==='cancelled')break;
    if(current.status==='failed'&&plan.definition.stopOnError){
      stoppedByFailure=true;run.error=current.error||'試験ケースに失敗しました。';skip(index+1,'previous_failure');break;
    }
    // Give Stop/UI changes an event turn even when an injected case is synchronous.
    try{await wait(0,signal);}catch(error){run.status='cancelled';run.error=error.message;skip(index+1,'cancelled');break;}
  }
  if(fatalProgressError)throw fatalProgressError;
  if(run.status!=='cancelled')run.status=stoppedByFailure?'failed':run.cases.some(failed)?'completed_with_errors':'succeeded';
  run.current=null;run.finishedAt=new Date().toISOString();run.elapsed_ms=Math.max(0,Date.now()-began);summarize();emit(true);
  return clone(run);
  }finally{finished=true;clearProgressTimer();}
}
