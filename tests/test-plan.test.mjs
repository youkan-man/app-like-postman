import test from 'node:test';
import assert from 'node:assert/strict';
import {newRequest} from '../static/core.mjs';
import {newRelation,newStep,newRelationStep} from '../static/relations.mjs';
import {relationDisplayEntries} from '../static/relation-results.mjs';
import {reportCases} from '../static/test-report.mjs';
import {MAX_TEST_PLAN_CASES,normalizeTestPlan,testPlanUnitKey,failedTestPlanUnits,createTestPlan,runTestPlan} from '../static/test-plan.mjs';

const copy=value=>structuredClone(value);
function fixture(){
  const workspace={version:2,collections:[{_mpId:'collection',info:{name:'API'},item:[
    {_mpId:'request',name:'Fetch',request:{...newRequest(),url:'https://example.invalid/{{value}}'}}
  ]}],environments:[{id:'qa',name:'Same label',values:[{key:'host',value:'qa'}]},
    {id:'prod',name:'Same label',values:[{key:'host',value:'prod'}]}],environmentId:'qa',globals:[],scripts:[],tabs:[],history:[]};
  const relation={...newRelation('Scenario'),id:'scenario',stopOnError:false,
    steps:[{...newStep({collectionId:'collection',itemId:'request'}),id:'request-step'}],
    testPlan:{enabled:true,environmentIds:['qa','prod'],caseIds:null},
    dataset:{enabled:true,columns:['value'],rows:[
      {id:'a',name:'Same case',enabled:true,values:{value:'first'}},
      {id:'disabled',name:'Disabled',enabled:false,values:{value:'ignored'}},
      {id:'b',name:'Same case',enabled:true,values:{value:'second'}}
    ]}};
  return {workspace,relation};
}
function observed(definition,unit,{status='succeeded',entries,cases,error}={}){
  return {id:'observed-'+unit.key,relationId:definition.id,name:definition.name,environmentId:unit.environmentId,
    status,startedAt:'2026-12-09T00:00:00.000Z',finishedAt:'2026-12-09T00:00:00.007Z',
    entries:entries??[{stepId:'request-step',index:0,stepPath:'1',type:'request',requestName:'Fetch',status,
      caseId:unit.datasetCaseId+':1',caseName:unit.caseName,round:1,elapsed_ms:7,
      requestRef:{collectionId:'collection',itemId:'request'},
      assertions:[{name:'Value',passed:status==='succeeded',expected:unit.values.value,actual:unit.values.value}]}],
    cases:cases??[],...(error?{error}:{})};
}
const passing=(definition,{unit})=>observed(definition,unit);

test('plan normalization preserves drafts and validates selection shapes without changing caller objects',()=>{
  assert.deepEqual(normalizeTestPlan(),{enabled:false,environmentIds:[''],caseIds:null});
  const source={enabled:true,environmentIds:['','qa','qa'],caseIds:['b','b','a']},before=copy(source);
  assert.deepEqual(normalizeTestPlan(source),{enabled:true,environmentIds:['','qa'],caseIds:['b','a']});
  assert.deepEqual(source,before);
  assert.deepEqual(normalizeTestPlan({environmentIds:[],caseIds:[]}),{enabled:false,environmentIds:[],caseIds:[]});
  for(const value of [null,[],{enabled:'yes'},{environmentIds:'qa'},{environmentIds:[null]},{caseIds:'a'},{caseIds:['']}])
    assert.throws(()=>normalizeTestPlan(value));
});

test('preview deterministically expands environment then round then dataset order and deduplicates resolved environments',()=>{
  const {workspace,relation}=fixture();relation.repeat=2;
  relation.testPlan={enabled:true,environmentIds:['','qa','prod',''],caseIds:['b','a']};
  const plan=createTestPlan(relation,{workspace,currentEnvironmentId:'qa'});
  assert.deepEqual(plan.units.map(unit=>[unit.environmentId,unit.datasetCaseId,unit.round]),[
    ['qa','a',1],['qa','b',1],['qa','a',2],['qa','b',2],
    ['prod','a',1],['prod','b',1],['prod','a',2],['prod','b',2]
  ]);
  assert.deepEqual(plan.units.map(unit=>unit.datasetCaseIndex),[1,3,1,3,1,3,1,3]);
  assert.deepEqual(plan.units.map(unit=>unit.index),[1,2,3,4,5,6,7,8]);
  assert.equal(new Set(plan.units.map(unit=>unit.id)).size,8);
  assert.deepEqual(plan.environmentIds,['qa','prod']);
});

test('current environment is captured explicitly, including none, and never replaced by a relation pin',()=>{
  const {workspace,relation}=fixture();relation.environmentId='prod';delete relation.dataset;
  relation.testPlan={enabled:true,environmentIds:[''],caseIds:null};
  const qa=createTestPlan(relation,{workspace,currentEnvironmentId:'qa'});
  assert.equal(qa.units[0].environmentId,'qa');assert.equal(qa.units[0].datasetCaseId,null);
  const none=createTestPlan(relation,{workspace,currentEnvironmentId:''});
  assert.equal(none.units[0].environmentId,'');assert.equal(none.units[0].environmentName,'環境なし');
  assert.equal(none.units[0].caseName,'既定ケース');
});

test('preview snapshots and freezes definition, selection, row values and environment labels',()=>{
  const {workspace,relation}=fixture(),plan=createTestPlan(relation,{workspace});
  relation.name='Edited';relation.dataset.rows[0].values.value='edited';relation.testPlan.environmentIds.length=0;
  workspace.environments[0].name='Renamed';
  assert.equal(plan.definition.name,'Scenario');assert.equal(plan.units[0].values.value,'first');
  assert.equal(plan.units[0].environmentName,'Same label');
  assert.throws(()=>plan.units[0].values.value='changed',TypeError);
  assert.throws(()=>plan.units.push({}),TypeError);
  assert.throws(()=>plan.definition.steps[0].itemId='other',TypeError);
});

test('empty, missing or disabled selections and missing request/script references fail before any case starts',async()=>{
  const mutations=[
    ({relation})=>relation.testPlan.environmentIds=[],
    ({relation})=>relation.testPlan.caseIds=[],
    ({relation})=>relation.testPlan.environmentIds=['deleted'],
    ({relation})=>relation.testPlan.caseIds=['missing'],
    ({relation})=>relation.testPlan.caseIds=['disabled'],
    ({relation})=>{relation.dataset.enabled=false;relation.testPlan.caseIds=['a'];},
    ({relation})=>relation.steps[0].itemId='deleted',
    ({relation})=>relation.steps.push({...newRelationStep('script'),id:'missing-script',scriptId:'missing'}),
    ({relation})=>relation.dataset.rows.push(copy(relation.dataset.rows[0])),
    ({relation})=>{relation.dataset.rows[0].values={};}
  ];
  for(const mutate of mutations){
    const state=fixture();mutate(state);let called=0;
    await assert.rejects(runTestPlan(state.relation,{workspace:state.workspace,executeCase:()=>{called++;}}));
    assert.equal(called,0);
  }
});

test('unselected rows never execute and the finite preview limit rejects impossible queues before allocation',()=>{
  const {workspace,relation}=fixture();relation.testPlan.caseIds=['b'];
  assert.deepEqual(createTestPlan(relation,{workspace}).units.map(unit=>unit.datasetCaseId),['b','b']);
  relation.repeat=MAX_TEST_PLAN_CASES;
  assert.throws(()=>createTestPlan(relation,{workspace}),/ケース以内/);
  relation.repeat=0;assert.throws(()=>createTestPlan(relation,{workspace}),/繰り返し回数/);
});

test('duplicate labels and punctuation in IDs cannot collide in persisted case identities',()=>{
  const values=[
    {environmentId:'a,b',datasetCaseId:'c',round:1},
    {environmentId:'a',datasetCaseId:'b,c',round:1},
    {environmentId:'a',datasetCaseId:'b,c',round:2},
    {environmentId:'',datasetCaseId:null,round:1},
    {environmentId:'',datasetCaseId:'null',round:1},
    {environmentId:'日本語:"',datasetCaseId:'[]',round:1}
  ];
  assert.equal(new Set(values.map(testPlanUnitKey)).size,values.length);
  for(const invalid of [{environmentId:3},{datasetCaseId:''},{round:0},{round:1.5}])assert.throws(()=>testPlanUnitKey(invalid));
});

test('each executor receives one fresh scenario definition and immutable selected case evidence',async()=>{
  const {workspace,relation}=fixture();relation.repeat=2;const before=copy(relation),seen=[];
  const run=await runTestPlan(relation,{workspace,onProgress:progress=>{
    progress.entries.length=0;progress.cases[0].values.value='observer mutation';
  },executeCase:(definition,{unit,environmentId})=>{
    assert.equal(definition.repeat,1);assert.equal(definition.intervalMs,0);
    assert.equal(definition.environmentId,environmentId);assert.equal(definition.testPlan.enabled,false);
    assert.equal(definition.dataset.rows.length,1);assert.equal(definition.dataset.rows[0].id,unit.datasetCaseId);
    assert.equal(definition.steps[0].itemId,'request');assert.ok(Object.isFrozen(unit));
    seen.push([environmentId,unit.datasetCaseId,unit.round]);
    definition.steps[0].itemId='executor-local-change';definition.dataset.rows[0].values.value='executor-only';
    return {run:observed(definition,unit)};
  }});
  assert.equal(run.status,'succeeded');assert.equal(run.entries.length,8);assert.equal(run.cases.length,8);
  assert.equal(run.summary.cases.passed,8);assert.equal(run.summary.assertions.passed,8);
  assert.deepEqual(relation,before);assert.equal(seen.length,8);
  for(const [index,entry]of run.entries.entries()){
    assert.equal(entry.caseId,run.cases[index].id);assert.equal(entry.environmentId,seen[index][0]);
    assert.equal(entry.datasetCaseId,seen[index][1]);assert.equal(entry.round,seen[index][2]);
    assert.equal(entry.requestRef.itemId,'request');
  }
  assert.equal(run.testPlan.definition.dataset.rows[0].values.value,'first');assert.equal(run.cases[0].values.value,'first');
});

test('edits during a running case affect neither later queued case definitions nor captured evidence',async()=>{
  const {workspace,relation}=fixture();let count=0;
  const run=await runTestPlan(relation,{workspace,executeCase:async(definition,{unit})=>{
    if(++count===1){
      relation.name='Later edit';relation.steps[0].itemId='deleted';
      relation.dataset.rows[2].values.value='later';workspace.environmentId='prod';
      await Promise.resolve();
    }
    assert.equal(definition.name,'Scenario');assert.equal(definition.steps[0].itemId,'request');
    assert.equal(unit.values.value,unit.datasetCaseId==='a'?'first':'second');
    return observed(definition,unit);
  }});
  assert.equal(run.status,'succeeded');assert.equal(count,4);assert.equal(run.name,'Scenario');
  assert.equal(run.testPlan.currentEnvironmentId,'qa');
});

test('failed cases continue independently and preserve pre-leaf failure evidence',async()=>{
  const {workspace,relation}=fixture();let calls=0;
  const run=await runTestPlan(relation,{workspace,executeCase:(definition,{unit})=>{
    calls++;if(unit.environmentId==='qa'&&unit.datasetCaseId==='a')throw new Error('Setup failed before HTTP');
    return observed(definition,unit);
  }});
  assert.equal(run.status,'completed_with_errors');assert.equal(calls,4);
  assert.deepEqual(run.cases.map(item=>item.status),['failed','succeeded','succeeded','succeeded']);
  assert.equal(run.cases[0].error,'Setup failed before HTTP');assert.equal(run.entries.length,3);
  const display=relationDisplayEntries(run);
  assert.equal(display.length,4);assert.equal(display[0].type,'case');assert.equal(display[0].error,'Setup failed before HTTP');
  assert.equal(reportCases(run).filter(item=>item.status==='failed').length,1);
});

test('stop-on-error records later cases as skipped and never invokes them',async()=>{
  const {workspace,relation}=fixture();relation.stopOnError=true;let calls=0;
  const run=await runTestPlan(relation,{workspace,executeCase:(definition,{unit})=>{
    calls++;return observed(definition,unit,{status:'failed',error:'Expected 201; received 500'});
  }});
  assert.equal(calls,1);assert.equal(run.status,'failed');
  assert.deepEqual(run.cases.map(item=>item.status),['failed','skipped','skipped','skipped']);
  assert.equal(run.summary.cases.skipped,3);assert.ok(run.cases.slice(1).every(item=>item.skipReason==='previous_failure'));
  assert.equal(failedTestPlanUnits(run).length,1);
});

test('nested assertions and transport errors remain visible without synthetic case wrappers or duplicate durations',async()=>{
  const {workspace,relation}=fixture();relation.testPlan={enabled:true,environmentIds:['qa'],caseIds:['a']};
  const run=await runTestPlan(relation,{workspace,executeCase:(definition,{unit})=>observed(definition,unit,{entries:[
    {stepId:'nested-step',stepPath:'1',requestName:'Nested',status:'succeeded',elapsed_ms:30,
      relationRun:{name:'Child',status:'succeeded',entries:[{stepId:'child',stepPath:'1',requestName:'Child HTTP',status:'succeeded',elapsed_ms:12,
        assertions:[{name:'First',passed:true,actual:0,expected:0},{name:'Second',passed:false,actual:false,expected:true}]}],cases:[]}},
    {stepId:'transport-step',stepPath:'2',requestName:'Offline',status:'failed',elapsed_ms:5,error:'Connection closed',assertions:[]}
  ]})});
  assert.equal(run.status,'completed_with_errors');assert.equal(run.cases[0].status,'failed');
  assert.equal(run.entries.length,2);assert.deepEqual(run.summary.assertions,{passed:1,failed:1,total:2});
  const cases=reportCases(run);assert.equal(cases.length,3);assert.equal(cases.filter(item=>item.status==='failed').length,2);
  assert.equal(cases.reduce((sum,item)=>sum+item.elapsed_ms,0),17);
  assert.equal(run.entries[0].relationRun.entries[0].assertions[1].actual,false);
});

test('failed-only rerun keeps exact diagonal environment/case pairs and executes repaired latest definitions',async()=>{
  const {workspace,relation}=fixture();
  const previous=await runTestPlan(relation,{workspace,executeCase:(definition,{unit})=>observed(definition,unit,{
    status:(unit.environmentId==='qa')===(unit.datasetCaseId==='a')?'failed':'succeeded'
  })}),before=copy(previous);
  relation.name='Repaired scenario';relation.repeat=4;
  relation.testPlan.environmentIds=['qa'];relation.testPlan.caseIds=['b'];
  relation.dataset.rows[0].values.value='fixed A';relation.dataset.rows[2].values.value='fixed B';
  const seen=[];
  const rerun=await runTestPlan(relation,{workspace,failedRun:previous,executeCase:(definition,{unit})=>{
    seen.push([unit.environmentId,unit.datasetCaseId,unit.round,unit.values.value]);
    assert.equal(definition.name,'Repaired scenario');return observed(definition,unit);
  }});
  assert.deepEqual(seen,[['qa','a',1,'fixed A'],['prod','b',1,'fixed B']]);
  assert.equal(rerun.status,'succeeded');assert.equal(rerun.retryParentRunId,previous.id);assert.equal(rerun.testPlan.attempt,2);
  assert.deepEqual(previous,before);assert.equal(failedTestPlanUnits(rerun).length,0);
  assert.deepEqual(rerun.cases.map(item=>item.id),[previous.cases[0].id,previous.cases[3].id]);
});

test('failed-only rerun preserves the failed original round without expanding current repeat settings',async()=>{
  const {workspace,relation}=fixture();relation.repeat=3;relation.testPlan={enabled:true,environmentIds:['qa'],caseIds:['a']};
  const previous=await runTestPlan(relation,{workspace,executeCase:(definition,{unit})=>observed(definition,unit,{status:unit.round===2?'failed':'succeeded'})});
  relation.repeat=1;let calls=0;
  const rerun=await runTestPlan(relation,{workspace,failedRun:previous,executeCase:(definition,{unit})=>{
    calls++;assert.equal(unit.round,2);assert.equal(definition.repeat,1);return observed(definition,unit);
  }});
  assert.equal(calls,1);assert.equal(rerun.cases[0].round,2);assert.equal(rerun.entries[0].round,2);
});

test('removed environments, disabled/deleted data rows and wrong ownership block failed rerun before execution',async()=>{
  const state=fixture(),previous=await runTestPlan(state.relation,{workspace:state.workspace,
    executeCase:(definition,{unit})=>observed(definition,unit,{status:'failed'})});
  for(const mutate of [
    ({workspace})=>workspace.environments.splice(0,1),
    ({relation})=>relation.dataset.rows.splice(0,1),
    ({relation})=>relation.dataset.rows[0].enabled=false,
    ({relation})=>relation.dataset.enabled=false,
    ({relation})=>relation.id='different',
    ({relation})=>relation.steps[0].itemId='deleted'
  ]){
    const fresh=fixture();mutate(fresh);let calls=0;
    await assert.rejects(runTestPlan(fresh.relation,{workspace:fresh.workspace,failedRun:previous,executeCase:()=>{calls++;}}));
    assert.equal(calls,0);
  }
});

test('corrupt or empty failed-run selections cannot run unrelated pairs',async()=>{
  const {workspace,relation}=fixture();const successful=await runTestPlan(relation,{workspace,executeCase:passing});
  await assert.rejects(runTestPlan(relation,{workspace,failedRun:successful,executeCase:passing}),/失敗ケース/);
  const failedRun=copy(successful);failedRun.cases[0].status='failed';failedRun.cases[0].environmentId='prod';
  assert.throws(()=>failedTestPlanUnits(failedRun),/実行記録/);
  const duplicate=copy(successful);duplicate.testPlan.units.push(copy(duplicate.testPlan.units[0]));
  assert.throws(()=>failedTestPlanUnits(duplicate),/重複/);
});

test('an already-aborted or synchronously stopped plan invokes no executor',async()=>{
  for(const phase of ['before','queued','running']){
    const {workspace,relation}=fixture(),controller=new AbortController();let calls=0;
    if(phase==='before')controller.abort();
    const run=await runTestPlan(relation,{workspace,signal:controller.signal,onProgress:progress=>{
      if(phase==='queued'&&progress.cases.every(item=>item.status==='queued'))controller.abort();
      if(phase==='running'&&progress.cases[0].status==='running')controller.abort();
    },executeCase:()=>{calls++;}});
    assert.equal(run.status,'cancelled');assert.equal(calls,0);
    assert.ok(run.cases.every(item=>['cancelled','skipped'].includes(item.status)));
  }
});

test('Stop awaits cooperative cleanup, preserves final response evidence and ignores callbacks after settlement', {timeout:2000},async()=>{
  const {workspace,relation}=fixture(),controller=new AbortController();let calls=0,late,finish,cleanupStarted=false;
  let started;const ready=new Promise(resolve=>started=resolve);
  const pending=runTestPlan(relation,{workspace,signal:controller.signal,executeCase:(definition,{unit,onProgress,signal})=>{
    calls++;late=onProgress;
    onProgress(observed(definition,unit,{status:'running',entries:[{stepId:'request-step',stepPath:'1',status:'running',
      requestName:'Waiting HTTP',logs:[{level:'info',message:'request started'}]}]}));
    signal.addEventListener('abort',()=>cleanupStarted=true,{once:true});
    const result=new Promise(resolve=>{finish=()=>resolve(observed(definition,unit,{status:'cancelled',error:'Stopped during after-script',entries:[
      {stepId:'request-step',stepPath:'1',status:'cancelled',requestName:'Waiting HTTP',
        logs:[{level:'info',message:'cleanup completed'}],response:{status:200,body:'received before Stop'},elapsed_ms:7}
    ]}));});
    started();return result;
  }});
  await ready;controller.abort();let settled=false;pending.then(()=>settled=true);
  await Promise.resolve();await Promise.resolve();assert.equal(cleanupStarted,true);assert.equal(settled,false);
  finish();const run=await pending,before=copy(run);
  assert.equal(run.status,'cancelled');assert.equal(calls,1);assert.equal(run.cases[0].status,'cancelled');
  assert.ok(run.cases.slice(1).every(item=>item.status==='skipped'));
  assert.equal(run.entries[0].status,'cancelled');assert.equal(run.entries[0].logs[0].message,'cleanup completed');
  assert.equal(run.entries[0].response.body,'received before Stop');
  late({status:'succeeded',entries:[{status:'succeeded',requestName:'late mutation'}]});
  assert.deepEqual(run,before);
});

test('a cancelled executor result stops the queue even when the external signal is not aborted',async()=>{
  const {workspace,relation}=fixture();let calls=0;
  const run=await runTestPlan(relation,{workspace,executeCase:(definition,{unit})=>{
    calls++;return observed(definition,unit,{status:'cancelled',error:'Child stopped',entries:[]});
  }});
  assert.equal(calls,1);assert.equal(run.status,'cancelled');assert.equal(run.cases[0].error,'Child stopped');
  assert.equal(run.summary.cases.skipped,3);
});

test('malformed or unfinished executor results become failed evidence and cannot report success',async()=>{
  for(const output of [{},null,{status:'running',entries:[]},{status:'succeeded',entries:[],error:'Lost response'}]){
    const {workspace,relation}=fixture();relation.testPlan={enabled:true,environmentIds:['qa'],caseIds:['a']};
    const run=await runTestPlan(relation,{workspace,executeCase:()=>output});
    assert.equal(run.status,'completed_with_errors');assert.equal(run.cases[0].status,'failed');
    assert.equal(reportCases(run).filter(item=>item.status==='failed').length,1);
  }
});
