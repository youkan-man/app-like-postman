import test from 'node:test';
import assert from 'node:assert/strict';
import {newRequest} from '../static/core.mjs';
import {newRelation,newStep} from '../static/relations.mjs';
import {newRelationRequest,ensureRelationRequests} from '../static/relation-requests.mjs';
import {exportWorkspace,readWorkspaceBundle,mergeWorkspace} from '../static/workspace-data.mjs';
import {runTestPlan,failedTestPlanUnits,testPlanUnitKey} from '../static/test-plan.mjs';

const copy=value=>structuredClone(value);
function fixture(label='Source') {
  const definition={...newRelation('Scenario'),id:'scenario',environmentId:'qa',stopOnError:false,
    testPlan:{enabled:true,environmentIds:['','qa','prod'],caseIds:null},
    dataset:{enabled:true,columns:['value'],rows:[
      {id:'a',name:'Same case',enabled:true,values:{value:'literal qa'}},
      {id:'b',name:'Same case',enabled:true,values:{value:'literal prod'}}
    ]},steps:[{...newStep({collectionId:'collection',itemId:'http'}),id:'request-step'}]};
  return {version:2,collections:[{_mpId:'collection',info:{name:label},variable:[],item:[
    {_mpId:'http',name:'HTTP',request:{...newRequest(),url:'https://example.invalid/{{value}}'},settings:{}},
    {_mpId:'plan',name:'Scenario',request:newRelationRequest('Scenario',definition),settings:{}}
  ]}],environments:[{id:'qa',name:'Same environment',values:[{key:'host',value:'qa-host'}]},
    {id:'prod',name:'Same environment',values:[{key:'host',value:'prod-host'}]}],environmentId:'qa',
    globals:[],tabs:[],history:[],relations:[],relationRuns:[],scripts:[],scriptBindings:{},scriptData:{},collapsed:[],revisions:{}};
}
const definition=workspace=>workspace.collections[0].item[1].request.relation;
const evidence=()=>({version:1,sent_requests:[{method:'POST',url:'https://example.invalid/qa',headers:[{key:'X-ID',value:'scenario'}],
  body:'{"environmentId":"qa","caseId":"a","requestId":"http","text":"日本語"}'}],
  response:{status:200,body_encoding:'base64',body:'AAEC//79',headers:[{key:'X-Literal',value:'request-step'}]}});

async function populateRuns(workspace) {
  const relation=definition(workspace),raw=[];let sequence=0;
  const executeCase=(scenario,{unit})=>{
    const status=(unit.environmentId==='qa')===(unit.datasetCaseId==='a')?'failed':'succeeded';
    const run={id:'source-case-'+(++sequence),relationId:scenario.id,name:scenario.name,status,environmentId:unit.environmentId,
      startedAt:'2026-12-09T00:00:00.000Z',finishedAt:'2026-12-09T00:00:00.005Z',
      cases:[{id:unit.datasetCaseId+':1',rowId:unit.datasetCaseId,name:unit.caseName,round:1,status}],
      entries:[{stepId:scenario.steps[0].id,stepPath:'1',type:'request',requestName:'HTTP',status,elapsed_ms:5,
        caseId:unit.datasetCaseId+':1',round:1,requestRef:{collectionId:'collection',itemId:'http'},evidence:evidence(),
        assertions:[{name:'Body',passed:status==='succeeded',expected:'qa',actual:'prod'}]}]};
    raw.push(copy(run));return run;
  };
  const prior=await runTestPlan(relation,{workspace,executeCase});prior.id='prior-run';
  const retry=await runTestPlan(relation,{workspace,failedRun:prior,executeCase:(scenario,{unit})=>{
    const run=executeCase(scenario,{unit});run.status='succeeded';run.entries[0].status='succeeded';
    run.entries[0].assertions[0].passed=true;run.cases[0].status='succeeded';return run;
  }});retry.id='retry-run';
  workspace.relationRuns=[prior,retry,raw[0]];
  return {prior,retry,raw};
}

test('whole backup retains plan configuration, original attempts and exact recorded HTTP bytes',async()=>{
  const source=fixture();await populateRuns(source);
  const restored=readWorkspaceBundle(JSON.stringify(exportWorkspace(source))).workspace;
  assert.deepEqual(restored,source);
  assert.equal(restored.relationRuns[1].retryParentRunId,'prior-run');
  assert.deepEqual(restored.relationRuns[0].entries[0].evidence,evidence());
});

test('merge remaps saved, draft, history and revision plan environments while preserving current sentinel and scoped row IDs',async()=>{
  const source=fixture(),{prior}=await populateRuns(source),sourceDefinition=definition(source);
  sourceDefinition.testPlan.caseIds=['a'];
  const draftDefinition={...copy(sourceDefinition),id:'draft-scenario'};
  source.tabs=[{id:'draft',name:'Draft scenario',request:newRelationRequest('Draft scenario',draftDefinition),settings:{}}];
  source.history=[{id:'history',environmentId:'qa',tab:{id:'saved-tab',collectionId:'collection',itemId:'plan',
    name:'Scenario',request:copy(source.collections[0].item[1].request)},relation_run:copy(prior)}];
  source.revisions['request:collection:plan']=[{value:{name:'Scenario',request:copy(source.collections[0].item[1].request)}}];
  source.settingHistory={'request:collection:plan':[{before:{request:copy(source.collections[0].item[1].request)},
    after:{request:copy(source.collections[0].item[1].request)}}]};
  const legacy={...copy(sourceDefinition),id:'legacy-scenario'};source.relations=[legacy];
  source.revisions['relation:legacy-scenario']=[{value:copy(legacy)}];
  const before=copy(source),target=fixture('Destination'),original=copy(definition(target));
  mergeWorkspace(target,source);
  const imported=target.collections[1],saved=imported.item[1].request.relation,qa=target.environments[2].id,prod=target.environments[3].id;
  const expected=['',qa,prod],requestKey=`request:${imported._mpId}:${imported.item[1]._mpId}`;
  const definitions=[saved,target.tabs[0].request.relation,target.history[0].tab.request.relation,
    target.revisions[requestKey][0].value.request.relation,target.settingHistory[requestKey][0].before.request.relation,
    target.settingHistory[requestKey][0].after.request.relation,target.relations[0],target.revisions['relation:'+target.relations[0].id][0].value];
  for(const item of definitions){
    assert.deepEqual(item.testPlan.environmentIds,expected);assert.equal(item.environmentId,qa);
    assert.deepEqual(item.testPlan.caseIds,['a']);assert.deepEqual(item.dataset,sourceDefinition.dataset);
  }
  assert.equal(target.history[0].environmentId,qa);assert.equal(target.history[0].relation_run.environmentId,'');
  assert.equal(target.environmentId,'qa');assert.deepEqual(definition(target),original);assert.deepEqual(source,before);
});

test('merge rebuilds composite keys and keeps source-run and retry-parent links consistent across historical copies',async()=>{
  const source=fixture(),{prior}=await populateRuns(source);
  source.history=[{id:'history',environmentId:'qa',tab:{id:'saved-tab',collectionId:'collection',itemId:'plan',
    name:'Scenario',request:copy(source.collections[0].item[1].request)},relation_run:copy(prior)}];
  const target=fixture('Destination');target.relationRuns=[{id:'prior-run',relationId:'scenario',entries:[]}];
  mergeWorkspace(target,source);
  const [importedPrior,importedRetry,importedRaw]=target.relationRuns.slice(1),imported=target.collections[1],relation=imported.item[1].request.relation;
  const envIds=target.environments.slice(2).map(item=>item.id);
  assert.notEqual(importedPrior.id,'prior-run');assert.notEqual(importedRetry.id,'retry-run');
  assert.equal(importedRetry.retryParentRunId,importedPrior.id);assert.equal(importedPrior.cases[0].sourceRunId,importedRaw.id);
  assert.equal(target.history[0].relation_run.id,importedPrior.id);
  for(const run of [importedPrior,importedRetry,target.history[0].relation_run]){
    assert.equal(run.relationId,relation.id);assert.equal(run.testPlan.definition.id,relation.id);
    assert.equal(run.testPlan.definition.steps[0].collectionId,imported._mpId);
    assert.equal(run.testPlan.definition.steps[0].itemId,imported.item[0]._mpId);
    assert.deepEqual(run.testPlan.configuration.environmentIds,['',...envIds]);
    assert.deepEqual(run.testPlan.environmentIds,envIds);assert.equal(run.testPlan.currentEnvironmentId,envIds[0]);
    const units=new Map(run.testPlan.units.map(unit=>[unit.key,unit]));
    for(const unit of units.values()){
      assert.equal(unit.key,testPlanUnitKey(unit));assert.equal(unit.testPlanUnitKey,unit.key);assert.equal(unit.id,'test-plan:'+unit.key);
      assert.ok(envIds.includes(unit.environmentId));assert.ok(['a','b'].includes(unit.datasetCaseId));
    }
    for(const item of run.cases){
      const unit=units.get(item.testPlanUnitKey);assert.ok(unit);assert.equal(item.id,unit.id);assert.equal(item.environmentId,unit.environmentId);
      assert.equal(item.datasetCaseId,unit.datasetCaseId);assert.equal(item.values.value,item.datasetCaseId==='a'?'literal qa':'literal prod');
    }
    for(const entry of run.entries){
      const unit=units.get(entry.testPlanUnitKey);assert.equal(entry.caseId,unit.id);assert.equal(entry.environmentId,unit.environmentId);
      assert.equal(entry.stepId,relation.steps[0].id);assert.equal(entry.requestRef.collectionId,imported._mpId);
      assert.deepEqual(entry.evidence,evidence());
    }
  }
  assert.equal(failedTestPlanUnits(importedPrior).length,2);
  assert.deepEqual(target.relationRuns[0],{id:'prior-run',relationId:'scenario',entries:[]});
});

test('a merged failed run reruns only its original diagonal pairs against the repaired imported definition',async()=>{
  const source=fixture();await populateRuns(source);
  definition(source).dataset.rows[0].values.value='fixed A';definition(source).dataset.rows[1].values.value='fixed B';
  const target=fixture('Destination');mergeWorkspace(target,source);
  const imported=target.collections[1],relation=imported.item[1].request.relation,prior=target.relationRuns[0],before=copy(prior),seen=[];
  const rerun=await runTestPlan(relation,{workspace:target,failedRun:prior,executeCase:(scenario,{unit})=>{
    seen.push([unit.environmentId,unit.datasetCaseId,unit.round,unit.values.value]);
    assert.equal(scenario.steps[0].collectionId,imported._mpId);assert.equal(scenario.steps[0].itemId,imported.item[0]._mpId);
    return {id:'repaired-'+seen.length,relationId:scenario.id,status:'succeeded',entries:[]};
  }});
  assert.deepEqual(seen,[[target.environments[2].id,'a',1,'fixed A'],[target.environments[3].id,'b',1,'fixed B']]);
  assert.equal(rerun.retryParentRunId,prior.id);assert.equal(rerun.status,'succeeded');assert.deepEqual(prior,before);
});

test('repeated merges keep each imported plan and attempt family separate from original and earlier imports',async()=>{
  const source=fixture();await populateRuns(source);const before=copy(source),target=fixture('Destination');
  mergeWorkspace(target,source);mergeWorkspace(target,source);
  const [first,firstRetry,,second,secondRetry]=target.relationRuns;
  assert.equal(firstRetry.retryParentRunId,first.id);assert.equal(secondRetry.retryParentRunId,second.id);
  assert.notEqual(first.id,second.id);assert.notEqual(first.relationId,second.relationId);
  assert.equal(first.relationId,target.collections[1].item[1].request.relation.id);
  assert.equal(second.relationId,target.collections[2].item[1].request.relation.id);
  const previousIds=new Set(first.cases.map(item=>item.id));assert.ok(second.cases.every(item=>!previousIds.has(item.id)));
  assert.ok(first.cases.every(item=>!['qa','prod'].includes(item.environmentId)));
  assert.ok(second.cases.every(item=>!['qa','prod'].includes(item.environmentId)));
  assert.deepEqual(source,before);
});

test('a deleted source environment cannot bind to the destination environment with the same old ID',async()=>{
  const source=fixture();await populateRuns(source);source.environments=source.environments.filter(item=>item.id!=='qa');
  const target=fixture('Destination');mergeWorkspace(target,source);let called=0;
  const relation=target.collections[1].item[1].request.relation,prior=target.relationRuns[0];
  assert.notEqual(prior.cases[0].environmentId,'qa');
  await assert.rejects(runTestPlan(relation,{workspace:target,failedRun:prior,executeCase:()=>{called++;}}),/環境がありません/);
  assert.equal(called,0);
});

test('nested matrix runs, per-request attempts and their source links remap while HTTP evidence remains byte-for-byte unchanged',async()=>{
  const source=fixture();await populateRuns(source);const parent=source.relationRuns[0];
  const child={...copy(definition(source)),id:'child-scenario',name:'Child scenario',testPlan:{enabled:true,environmentIds:['qa'],caseIds:['a']}};
  source.relations=[child];
  const nested=await runTestPlan(child,{workspace:source,executeCase:(scenario,{unit})=>({
    id:'child-source-run',relationId:scenario.id,status:'failed',environmentId:unit.environmentId,
    entries:[{stepId:scenario.steps[0].id,status:'failed',error:'Child failure',evidence:evidence()}]
  })});nested.id='nested-run';source.relationRuns.push(copy(nested));
  parent.cases[0].sourceRunId=nested.id;parent.entries[0].sourceRunId=nested.id;parent.entries[0].relationRun=copy(nested);
  parent.entries[0].attempts=[{number:1,status:'failed',sourceRunId:nested.id,relationRun:copy(nested),evidence:evidence()}];
  const bytes=JSON.stringify(parent.entries[0].evidence),attemptBytes=JSON.stringify(parent.entries[0].attempts[0].evidence);
  const target=fixture('Destination');mergeWorkspace(target,source);
  const importedParent=target.relationRuns[0],importedNested=target.relationRuns[3],entry=importedParent.entries[0];
  assert.equal(importedParent.cases[0].sourceRunId,importedNested.id);assert.equal(entry.sourceRunId,importedNested.id);
  assert.equal(entry.relationRun.id,importedNested.id);assert.equal(entry.attempts[0].sourceRunId,importedNested.id);
  assert.equal(entry.attempts[0].relationRun.id,importedNested.id);
  assert.equal(entry.relationRun.relationId,target.relations[0].id);
  assert.deepEqual(entry.relationRun.testPlan.units,importedNested.testPlan.units);
  assert.deepEqual(entry.attempts[0].relationRun.cases,importedNested.cases);
  assert.equal(JSON.stringify(entry.evidence),bytes);assert.equal(JSON.stringify(entry.attempts[0].evidence),attemptBytes);
});

test('no-environment run identities keep the empty sentinel and scoped dataset row IDs after merge',async()=>{
  const source=fixture(),relation=definition(source);relation.testPlan.environmentIds=[''];
  const run=await runTestPlan(relation,{workspace:source,currentEnvironmentId:'',executeCase:()=>({status:'failed',entries:[],error:'Offline'})});
  source.relationRuns=[run];const target=fixture('Destination');mergeWorkspace(target,source);
  const imported=target.relationRuns[0],saved=target.collections[1].item[1].request.relation;
  assert.deepEqual(saved.testPlan.environmentIds,['']);assert.equal(imported.testPlan.currentEnvironmentId,'');
  assert.deepEqual(imported.testPlan.environmentIds,['']);assert.ok(imported.cases.every(item=>item.environmentId===''));
  assert.deepEqual(imported.cases.map(item=>item.datasetCaseId),['a','b']);
  const seen=[];await runTestPlan(saved,{workspace:target,failedRun:imported,executeCase:(scenario,{unit})=>{
    seen.push(unit.environmentId);return {status:'succeeded',entries:[]};
  }});assert.deepEqual(seen,['','']);
});

test('corrupt composite execution records reject the entire merge before destination mutation',async()=>{
  const source=fixture();await populateRuns(source);
  for(const corrupt of [
    run=>run.testPlan.units[0].key='wrong',
    run=>run.cases[0].testPlanUnitKey='wrong',
    run=>run.cases[0].environmentId='prod',
    run=>run.testPlan.units.push(copy(run.testPlan.units[0]))
  ]){
    const incoming=copy(source);corrupt(incoming.relationRuns[0]);const target=fixture('Destination'),before=copy(target);
    assert.throws(()=>mergeWorkspace(target,incoming),/試験ケース/);assert.deepEqual(target,before);
  }
});

test('legacy plan definitions cannot bypass the schema and become unreadable after automatic migration',()=>{
  for(const testPlan of [{enabled:'yes'},{environmentIds:'qa'},{caseIds:4},{caseIds:['']}]){
    const source=fixture(),legacy={...copy(definition(source)),id:'legacy-scenario',testPlan};source.relations=[legacy];
    const target=fixture('Destination'),before=copy(target);
    assert.throws(()=>readWorkspaceBundle(exportWorkspace(source)),/ワークスペースの構造/);
    assert.throws(()=>mergeWorkspace(target,source),/リレーションの形式/);assert.deepEqual(target,before);
  }
});

test('malformed standalone legacy revision values are rejected before read or merge changes any live state',()=>{
  for(const property of ['revisions','settingHistory'])for(const field of ['value','before','after']){
    const source=fixture();source[property]={'relation:historical-plan':[{[field]:{testPlan:{enabled:true,environmentIds:'not-an-array'}}}]};
    const target=fixture('Destination'),before=copy(target);
    assert.throws(()=>readWorkspaceBundle(exportWorkspace(source)),/ワークスペースの構造/);
    assert.throws(()=>mergeWorkspace(target,source),/変更履歴/);assert.deepEqual(target,before);
  }
});

test('legacy empty selections, empty steps and partial revision snapshots remain editable after import and migration',()=>{
  const source=fixture(),testPlan={enabled:true,environmentIds:[],caseIds:[]};
  const legacy={...newRelation(''),id:'legacy-draft',steps:[],testPlan:copy(testPlan),dataset:{enabled:true,columns:[],rows:[]}};
  source.relations=[legacy];
  source.revisions={'relation:legacy-draft':[{value:{steps:[],testPlan:copy(testPlan)}}]};
  source.settingHistory={'relation:legacy-draft':[{before:{testPlan:copy(testPlan)},after:{name:'Draft',steps:[],testPlan:copy(testPlan)}}]};
  const restored=readWorkspaceBundle(exportWorkspace(source)).workspace,target=fixture('Destination');
  mergeWorkspace(target,restored);assert.deepEqual(target.relations[0].testPlan,testPlan);
  ensureRelationRequests(restored);
  assert.doesNotThrow(()=>readWorkspaceBundle(exportWorkspace(restored)));
  assert.deepEqual(source.relations[0],legacy);
});
