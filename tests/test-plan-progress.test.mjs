import test from 'node:test';
import assert from 'node:assert/strict';
import {newRequest} from '../static/core.mjs';
import {newRelation,newStep,wait} from '../static/relations.mjs';
import {runTestPlan,TEST_PLAN_PROGRESS_INTERVAL_MS} from '../static/test-plan.mjs';

function fixture(){
  const workspace={collections:[{_mpId:'collection',info:{name:'API'},item:[{_mpId:'request',name:'HTTP',request:newRequest()}]}],
    tabs:[],globals:[],environments:[{id:'qa',name:'QA',values:[]}],environmentId:'qa',scripts:[]};
  const relation={...newRelation('Progress'),stopOnError:false,steps:[newStep({collectionId:'collection',itemId:'request'})],
    testPlan:{enabled:true,environmentIds:['qa'],caseIds:null}};
  return {workspace,relation};
}
const observed=(definition,changes={})=>({id:'case-run',relationId:definition.id,name:definition.name,status:'succeeded',entries:[],cases:[],...changes});

test('rapid progress coalesces before body serialization and still delivers the exact final result',async()=>{
  const {workspace,relation}=fixture();let serializations=0;const frames=[];
  const body={toJSON(){serializations++;return 'x'.repeat(60000);}};
  const run=await runTestPlan(relation,{workspace,onProgress:value=>frames.push(value),executeCase:(definition,{onProgress})=>{
    const entry={stepId:'step',status:'running',evidence:{response:{status:200,body}}};
    const output=observed(definition,{status:'running',entries:[entry]});
    for(let index=0;index<200;index++){entry.attempt=index+1;output.current={stepId:'step',phase:'requesting',attempt:index+1};onProgress(output);}
    entry.status='succeeded';return {...output,status:'succeeded',current:null};
  }});
  assert.equal(run.status,'succeeded');assert.equal(run.entries[0].attempt,200);assert.equal(run.entries[0].evidence.response.body.length,60000);
  assert.ok(serializations<20,`body was serialized ${serializations} times for 200 rapid updates`);
  assert.ok(frames.length<20,`received ${frames.length} full aggregate frames`);
  assert.deepEqual(frames.at(-1),run);assert.equal(frames[0].cases[0].status,'queued');
});

test('without a listener the active case is materialized once instead of on every progress event',async()=>{
  const {workspace,relation}=fixture();let serializations=0;
  const payload={toJSON(){serializations++;return 'captured final body';}};
  const run=await runTestPlan(relation,{workspace,executeCase:(definition,{onProgress})=>{
    const entry={stepId:'step',status:'running',evidence:{response:{body:payload}}};
    const output=observed(definition,{status:'running',entries:[entry]});
    for(let index=0;index<200;index++)onProgress(output);
    return {...output,status:'succeeded',entries:[{...entry,status:'succeeded'}]};
  }});
  assert.equal(run.status,'succeeded');assert.equal(serializations,1);assert.equal(run.entries[0].evidence.response.body,'captured final body');
});

test('coalesced current retains step, retry delay and exact case/environment identity and supports Stop',async()=>{
  const {workspace,relation}=fixture(),controller=new AbortController(),frames=[];
  const run=await runTestPlan(relation,{workspace,signal:controller.signal,onProgress:value=>{
    frames.push(value);
    if(value.current?.phase==='poll-wait')controller.abort();
  },executeCase:async(definition,{onProgress,signal})=>{
    onProgress(observed(definition,{status:'running',current:{stepId:'poll-step',stepPath:'1',phase:'poll-wait',attempt:2,nextDelayMs:1000},
      entries:[{stepId:'poll-step',status:'running'}]}));
    try{await wait(10000,signal);}catch{
      return observed(definition,{status:'cancelled',entries:[{stepId:'poll-step',status:'cancelled',evidence:{response:{status:200,body:'received before Stop'}}}]});
    }
  }});
  assert.equal(run.status,'cancelled');const frame=frames.find(value=>value.current?.phase==='poll-wait');assert.ok(frame);
  assert.equal(frame.current.stepId,'poll-step');assert.equal(frame.current.attempt,2);assert.equal(frame.current.nextDelayMs,1000);
  assert.equal(frame.current.environmentId,'qa');assert.equal(frame.current.environmentName,'QA');assert.equal(frame.current.caseId,frame.cases[0].id);
  assert.equal(frame.current.testPlanUnitKey,frame.cases[0].testPlanUnitKey);assert.equal(run.current,null);
  assert.equal(run.entries[0].evidence.response.body,'received before Stop');assert.deepEqual(frames.at(-1),run);
});

test('terminal delivery clears pending timers and ignores progress from an already-settled case',async()=>{
  const {workspace,relation}=fixture();let late;const frames=[];
  const run=await runTestPlan(relation,{workspace,onProgress:value=>frames.push(value),executeCase:(definition,{onProgress})=>{
    late=onProgress;onProgress(observed(definition,{status:'running',entries:[{status:'running',stepId:'step'}]}));
    return observed(definition,{entries:[{status:'succeeded',stepId:'step'}]});
  }});
  const count=frames.length;late({entries:[],status:'running'});await wait(TEST_PLAN_PROGRESS_INTERVAL_MS+20);
  assert.equal(frames.length,count);assert.deepEqual(frames.at(-1),run);assert.equal(run.status,'succeeded');
});

test('malformed progress fails the case even if an injected executor catches it and returns success',async()=>{
  const {workspace,relation}=fixture();let stopped=false;
  const run=await runTestPlan(relation,{workspace,executeCase:(definition,{onProgress,signal})=>{
    try{onProgress({status:'running',entries:null});}catch{}stopped=signal.aborted;
    return observed(definition);
  }});
  assert.equal(stopped,true);assert.equal(run.status,'completed_with_errors');assert.equal(run.cases[0].status,'failed');assert.match(run.cases[0].error,/不正/);
});

test('a malformed deferred JSON snapshot aborts cooperatively and cannot escape its timer or report success',{timeout:2000},async()=>{
  const {workspace,relation}=fixture(),cyclic={};cyclic.self=cyclic;let stopped=false;
  const run=await runTestPlan(relation,{workspace,onProgress:()=>{},executeCase:async(definition,{onProgress,signal})=>{
    onProgress(observed(definition,{status:'running',entries:[{stepId:'step',status:'running',evidence:cyclic}]}));
    try{await wait(10000,signal);}catch{stopped=true;}
    return observed(definition,{entries:[{stepId:'step',status:'succeeded',evidence:{response:{body:'cleanup received'}}}]});
  }});
  assert.equal(stopped,true);assert.equal(run.status,'completed_with_errors');assert.equal(run.cases[0].status,'failed');
  assert.match(run.cases[0].error,/circular|cyclic/i);assert.equal(run.entries[0].evidence.response.body,'cleanup received');
});
