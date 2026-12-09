import test from 'node:test';
import assert from 'node:assert/strict';
import {clone,newRequest} from '../static/core.mjs';
import {PrimaryVariables} from '../static/runtime.mjs';
import {newRelation,newStep,newRelationStep,newRequestPolicy,validateRequestPolicy,validateRelation,runRelation,wait} from '../static/relations.mjs';
import {captureRequestEvidence,REQUEST_EVIDENCE_BODY_LIMIT,REQUEST_EVIDENCE_LIMIT} from '../static/request-evidence.mjs';
import {relationRunJUnit} from '../static/test-report.mjs';
import {executeRequest} from '../static/execution.mjs';

function fixture(mode='retry'){
  const collection={_mpId:'collection',info:{name:'Jobs'},item:['Create','Poll','Next'].map(name=>({_mpId:name,name,request:{...newRequest(),url:'https://api.test/'+name}}))};
  const workspace={collections:[collection],tabs:[],globals:[],environments:[],scripts:[],history:[]},primary=new PrimaryVariables();
  const step=Object.assign(newStep({collectionId:'collection',itemId:'Poll'}),{expectedStatus:'200'});
  if(mode)step.requestPolicy={...newRequestPolicy(mode),delayMs:0,timeoutMs:2000};
  const relation=newRelation('Async API');relation.steps=[step];
  const options={workspace,primary:()=>primary.snapshot(),variables:()=>primary.snapshot(),writePrimary:writes=>primary.apply(writes)};
  return {workspace,primary,step,relation,options,collection};
}
function response(status=200,body={state:'ready'},label='original'){
  return {status,status_text:'status '+status,url:'https://api.test/jobs/'+label,headers:[{key:'content-type',value:'application/json'}],body:JSON.stringify(body),body_encoding:'text',content_type:'application/json',elapsed_ms:3,
    sent_requests:[{method:'GET',url:'https://api.test/jobs/'+label,headers:[{key:'x-attempt',value:label}],body_mode:'none',body_size:0,transmission:'sent',response_status:status}]};
}
const bodyRule=(path,value,valueType='text')=>({id:'body-check',name:'Expected response',enabled:true,source:'response',path,operator:'eq',value,valueType});

test('retry recovers HTTP failure and reports only the terminal checks as the logical verdict',async()=>{
  const {relation,options}=fixture();let sent=0;
  const run=await runRelation(relation,{...options,execute:async()=>response(++sent===1?503:200,{state:sent===1?'busy':'ready'},String(sent))});
  assert.equal(run.status,'succeeded',run.error);assert.equal(sent,2);assert.equal(run.entries.length,1);
  const entry=run.entries[0];assert.deepEqual(entry.attempts.map(attempt=>attempt.status),['failed','succeeded']);
  assert.equal(entry.attempts[0].assertions[0].passed,false);assert.equal(entry.assertions[0].passed,true);
  assert.deepEqual(run.summary.assertions,{passed:1,failed:0,total:1});assert.equal(run.summary.failed,0);
  assert.equal(entry.attempts[0].evidence.response.status,503);assert.equal(entry.evidence.response.status,200);
  assert.match(relationRunJUnit(run),/failures="0"/);assert.equal(entry.error,undefined);
});

test('transport and assertion failures can recover without losing each attempt evidence',async()=>{
  const {relation,step,options}=fixture();step.assertions=[bodyRule('/body/ready','true','boolean')];let sent=0;
  const run=await runRelation(relation,{...options,execute:async()=>{
    if(++sent===1)throw Object.assign(new Error('connection refused'),{sent_requests:[]});
    return response(200,{ready:sent===3},String(sent));
  }});
  assert.equal(run.status,'succeeded',run.error);assert.equal(sent,3);
  const attempts=run.entries[0].attempts;assert.deepEqual(attempts.map(attempt=>attempt.status),['failed','failed','succeeded']);
  assert.equal(attempts[0].evidence.response,null);assert.deepEqual(attempts[0].evidence.sent_requests,[]);
  assert.equal(attempts[0].evidence.error.message,'connection refused');assert.equal(attempts[1].assertions.at(-1).passed,false);
  assert.deepEqual(run.summary.assertions,{passed:2,failed:0,total:2});
});

test('create, extract, poll through 503 and pending, then extract the completed response',async()=>{
  const {relation,step,primary,options}=fixture('poll');step.requestPolicy.maxAttempts=4;
  step.requestPolicy.condition={enabled:true,source:'response',path:'/body/state',operator:'eq',value:'ready'};
  const create=Object.assign(newStep({collectionId:'collection',itemId:'Create'}),{expectedStatus:'202'});
  const extract=Object.assign(newRelationStep('extract'),{assignments:[{key:'jobId',source:'response',path:'/body/id',valueType:'text',missing:'error'}]});
  const result=Object.assign(newRelationStep('extract'),{assignments:[{key:'answer',source:'response',path:'/body/result/answer',valueType:'number',missing:'error'}]});
  relation.steps=[create,extract,step,result];let polls=0;
  const run=await runRelation(relation,{...options,execute:async tab=>{
    if(tab.itemId==='Create')return response(202,{id:'job-17'});
    assert.equal(primary.get('jobId'),'job-17');polls++;
    return response(polls===1?503:200,polls===1?{error:'busy'}:polls===2?{state:'pending'}:{state:'ready',result:{answer:42}},'job-17');
  }});
  assert.equal(run.status,'succeeded',run.error);assert.equal(polls,3);assert.equal(primary.get('answer'),'42');
  assert.deepEqual(run.entries[2].attempts.map(attempt=>attempt.status),['failed','pending','succeeded']);
  assert.equal(run.entries[2].attempts[1].pollMatched,false);assert.equal(run.entries[2].assertions.at(-1).passed,true);
  assert.equal(run.summary.failed,0);assert.equal(run.summary.assertions.failed,0);
});

test('polling a missing response field records a pending condition and can use assertions alone',async()=>{
  for(const assertionsOnly of [false,true]){
    const {relation,step,options}=fixture('poll');let sent=0;
    step.requestPolicy.condition={enabled:!assertionsOnly,source:'response',path:'/body/state',operator:'eq',value:'ready'};
    if(assertionsOnly)step.assertions=[bodyRule('/body/state','ready')];
    const run=await runRelation(relation,{...options,execute:async()=>response(200,++sent===1?{}:{state:'ready'})});
    assert.equal(run.status,'succeeded',run.error);assert.equal(sent,2);
    assert.equal(run.entries[0].attempts[0].assertions.at(-1).actualPresent,false);
    assert.equal(run.summary.assertions.failed,0);
  }
});

test('expected negative HTTP statuses pass immediately instead of triggering retries',async()=>{
  const {relation,step,primary,options}=fixture();primary.set('status','401');step.expectedStatus='{{status}},422';let sent=0;
  const run=await runRelation(relation,{...options,execute:async()=>{sent++;return response(401,{error:'authentication required'});}});
  assert.equal(run.status,'succeeded',run.error);assert.equal(sent,1);assert.equal(run.entries[0].attempts.length,1);
  assert.equal(run.entries[0].httpStatus,401);assert.equal(run.entries[0].assertions[0].passed,true);
});

test('exhaustion applies stopOnError only after the final attempt and retains the final failure',async()=>{
  for(const stopOnError of [true,false]){
    const {relation,step,options}=fixture();relation.stopOnError=stopOnError;step.requestPolicy.maxAttempts=2;
    relation.steps.push(newStep({collectionId:'collection',itemId:'Next'}));const sent=[];
    const run=await runRelation(relation,{...options,execute:async tab=>{sent.push(tab.itemId);return response(tab.itemId==='Poll'?503:200);}});
    assert.equal(run.status,stopOnError?'failed':'completed_with_errors');assert.deepEqual(sent,stopOnError?['Poll','Poll']:['Poll','Poll','Next']);
    assert.equal(run.entries[0].attempts.length,2);assert.equal(run.summary.failed,1);assert.equal(run.summary.assertions.failed,1);
    assert.match(run.entries[0].error,/上限.*2回/);assert.match(relationRunJUnit(run),/failures="1"/);
  }
});

test('poll exhaustion keeps the final unmet condition and response visible',async()=>{
  const {relation,step,options}=fixture('poll');step.requestPolicy.maxAttempts=2;
  step.requestPolicy.condition={enabled:true,source:'response',path:'/body/state',operator:'eq',value:'ready'};
  const run=await runRelation(relation,{...options,execute:async()=>response(200,{state:'pending'})});
  assert.equal(run.status,'failed');assert.equal(run.entries[0].attempts.length,2);
  assert.equal(run.entries[0].assertions.at(-1).actual,'pending');assert.equal(run.entries[0].assertions.at(-1).passed,false);
  assert.equal(JSON.parse(run.entries[0].evidence.response.body).state,'pending');
});

test('Stop during backoff cancels the logical step without sending another attempt',async()=>{
  const {relation,step,options}=fixture();step.requestPolicy.delayMs=5000;
  const controller=new AbortController();let sent=0,child;
  const run=await runRelation(relation,{...options,signal:controller.signal,
    onProgress:state=>{if(state.current?.phase==='retry-wait')controller.abort();},
    execute:async(_tab,{signal})=>{child=signal;sent++;return response(503);}});
  assert.equal(run.status,'cancelled',run.error);assert.equal(sent,1);assert.equal(child.aborted,true);
  assert.equal(run.entries[0].status,'cancelled');assert.equal(run.entries[0].attempts.length,1);
  assert.equal(run.entries[0].evidence.response.status,503);
});

test('Stop during a request retains already-received evidence and never retries cancellation',async()=>{
  const {relation,options}=fixture(),controller=new AbortController(),received=response(200,{received:true});let sent=0;
  const run=await runRelation(relation,{...options,signal:controller.signal,execute:async(_tab,{signal})=>{
    sent++;setTimeout(()=>controller.abort(),5);
    try{await wait(10000,signal);}catch(error){error.response=received;throw error;}
  }});
  assert.equal(run.status,'cancelled',run.error);assert.equal(sent,1);assert.equal(run.entries[0].attempts[0].status,'cancelled');
  assert.equal(run.entries[0].evidence.response.body,'{"received":true}');assert.equal(run.entries[0].evidence.sent_requests[0].url,received.sent_requests[0].url);
});

test('a total deadline aborts in-flight work and also bounds the wait between attempts',async()=>{
  for(const inFlight of [true,false]){
    const {relation,step,options}=fixture();step.requestPolicy.timeoutMs=20;step.requestPolicy.delayMs=5000;
    let sent=0,child;const began=Date.now();
    const run=await runRelation(relation,{...options,execute:async(_tab,{signal})=>{sent++;child=signal;if(inFlight)await wait(10000,signal);return response(503);}});
    assert.equal(run.status,'failed',run.error);assert.match(run.error,/制限時間/);assert.equal(sent,1);assert.equal(child.aborted,true);
    assert.ok(Date.now()-began<1000,'the deadline must stop the pending request/wait');assert.equal(run.entries[0].status,'failed');
    if(inFlight)assert.equal(run.entries[0].attempts[0].status,'failed');
  }
});

test('backoff is capped and every additional HTTP attempt obeys maxExecutions',async()=>{
  const {relation,step,options}=fixture();step.requestPolicy={...step.requestPolicy,maxAttempts:4,delayMs:2,backoff:2,maxDelayMs:5};
  let sent=0;const delays=[];
  const run=await runRelation(relation,{...options,onProgress:state=>{if(state.current?.phase==='retry-wait')delays.push(state.current.nextDelayMs);},execute:async()=>response(++sent<4?503:200)});
  assert.equal(run.status,'succeeded',run.error);assert.deepEqual(delays,[2,4,5]);assert.deepEqual(run.entries[0].attempts.slice(0,3).map(attempt=>attempt.nextDelayMs),delays);
  relation.maxExecutions=1;sent=0;
  const bounded=await runRelation(relation,{...options,execute:async()=>{sent++;return response(503);}});
  assert.equal(bounded.status,'failed');assert.match(bounded.error,/最大実行数/);assert.equal(sent,1);
});

test('disabled and legacy policy preserve one-send behavior and still capture evidence',async()=>{
  for(const mode of [null,'none']){
    const {relation,options}=fixture(mode);let sent=0;
    const run=await runRelation(relation,{...options,execute:async()=>{sent++;return response(503);}});
    assert.equal(run.status,'failed');assert.equal(sent,1);assert.equal(run.entries[0].attempts,undefined);
    assert.equal(run.entries[0].evidence.response.status,503);assert.equal(run.entries[0].elapsed_ms,3);
  }
});

test('the run snapshots policy and request definitions before edits during retry',async()=>{
  const {relation,step,collection,options}=fixture();const urls=[];
  const run=await runRelation(relation,{...options,onProgress:state=>{
    if(state.current?.phase==='retry-wait'){step.requestPolicy.mode='none';step.requestPolicy.maxAttempts=1;collection.item[1].request.url='https://changed.test';}
  },execute:async tab=>{urls.push(tab.request.url);return response(urls.length===1?503:200);}});
  assert.equal(run.status,'succeeded',run.error);assert.deepEqual(urls,['https://api.test/Poll','https://api.test/Poll']);
  assert.equal(run.entries[0].requestPolicy.mode,'retry');assert.equal(run.entries[0].requestPolicy.maxAttempts,3);
});

test('policy validation refuses unbounded/malformed execution and non-HTTP retry targets',()=>{
  const {relation,step,workspace}=fixture();
  for(const change of [{mode:'infinite'},{maxAttempts:0},{maxAttempts:101},{delayMs:-1},{delayMs:60001},{maxDelayMs:Infinity},{timeoutMs:0},{timeoutMs:600001},{backoff:0.5},{backoff:NaN},{maxAttempts:'3'}]){
    assert.throws(()=>validateRequestPolicy({...newRequestPolicy('retry'),...change}),Error,JSON.stringify(change));
  }
  assert.throws(()=>validateRequestPolicy({...newRequestPolicy('poll'),condition:{enabled:false}}),/条件|検証/);
  assert.throws(()=>validateRequestPolicy({...newRequestPolicy('poll'),condition:{enabled:true,source:'response',path:'',operator:'invalid',value:''}}),/条件/);
  workspace.collections[0].item[1].request=newRequest('relation');assert.throws(()=>validateRelation(relation,workspace),/HTTP/);
  step.requestPolicy=newRequestPolicy('none');assert.doesNotThrow(()=>validateRelation(relation,workspace));
});

test('each repeated leaf owns immutable canonical evidence even if the source object is reused',async()=>{
  const {relation,step,options}=fixture(null);step.repeat=3;const shared=response();let sent=0;
  const run=await runRelation(relation,{...options,execute:async()=>{
    shared.body=JSON.stringify({case:++sent});shared.sent_requests[0].url='https://actual.test/case/'+sent;
    shared.sent_requests[0].headers[0].value=String(sent);return shared;
  }});
  shared.body='changed later';shared.sent_requests[0].headers[0].value='later';
  assert.equal(run.status,'succeeded',run.error);
  assert.deepEqual(run.entries.map(entry=>JSON.parse(entry.evidence.response.body).case),[1,2,3]);
  assert.deepEqual(run.entries.map(entry=>entry.evidence.sent_requests[0].headers[0].value),['1','2','3']);
  assert.equal(run.entries[1].evidence.sent_requests[0].url,'https://actual.test/case/2');
  assert.ok(Object.isFrozen(run.entries[0].evidence));assert.ok(Object.isFrozen(run.entries[0].evidence.response.headers[0]));
  assert.throws(()=>{run.entries[0].evidence.response.body='mutated';},TypeError);
});

test('response transformations preserve both checked values and original received HTTP evidence',async()=>{
  const {relation,options}=fixture();const original=response(422,{error:'wire'}),processed={...response(200,{state:'ready'}),sent_requests:original.sent_requests,original_response:original};
  const run=await runRelation(relation,{...options,execute:async()=>processed});
  assert.equal(run.status,'succeeded',run.error);const evidence=run.entries[0].evidence;
  assert.equal(evidence.response.status,200);assert.equal(evidence.original_response.status,422);assert.equal(evidence.sent_requests[0].response_status,422);
  original.body='mutated';assert.equal(evidence.original_response.body,'{"error":"wire"}');
});

test('bounded evidence uses explicit truncation and never duplicates binary bytes or invents transmission',()=>{
  const large=response(200);large.body='界😀'.repeat(20000);large.body_base64='duplicate bytes';large.original_response=clone(large);
  large.sent_requests[0].body_mode='text';large.sent_requests[0].body='\0'.repeat(REQUEST_EVIDENCE_LIMIT);
  const evidence=captureRequestEvidence(large);
  assert.ok(Buffer.byteLength(evidence.response.body)<=REQUEST_EVIDENCE_BODY_LIMIT);assert.ok(Buffer.byteLength(JSON.stringify(evidence))<=REQUEST_EVIDENCE_LIMIT);
  assert.equal(evidence.truncated,true);assert.ok(evidence.omissions.some(value=>value.path==='/response/body'&&value.originalBytes>value.capturedBytes));
  assert.equal(evidence.response.body_base64,undefined);assert.equal(evidence.original_response.body_base64,undefined);
  assert.equal(captureRequestEvidence({status:200,body:'legacy'}).sent_requests,null);
  assert.deepEqual(captureRequestEvidence(null,{error:Object.assign(new Error('no send'),{sent_requests:[]})}).sent_requests,[]);
  const missing=captureRequestEvidence(null,{error:new Error('not recorded')});assert.equal(missing.response,null);assert.equal(missing.sent_requests,null);
  const exhausted=response(200);exhausted.body='\0'.repeat(REQUEST_EVIDENCE_LIMIT);
  const unavailable=captureRequestEvidence(exhausted);assert.equal(unavailable.sent_requests,null);assert.ok(unavailable.omissions.some(value=>value.path==='/sent_requests'));
});

test('execution preserves received data when Stop races send completion or interrupts after-script work',async()=>{
  for(const afterHook of [false,true]){
    const {workspace,collection,primary,relation,options}=fixture(null),controller=new AbortController(),received=response(200,{already:'received'});
    const request=collection.item[1].request;
    if(afterHook)request._minipost={enabled:true,before:'',after:'return input;',timeoutMs:10000,extractions:[]};
    const run=await runRelation(relation,{...options,signal:controller.signal,execute:async tab=>executeRequest({workspace,tab,primary,signal:controller.signal,
      send:async()=>{if(!afterHook)controller.abort();return received;},
      script:async()=>{controller.abort();throw new DOMException('stopped after receive','AbortError');}})});
    assert.equal(run.status,'cancelled',run.error);assert.equal(run.entries[0].evidence.response?.body,received.body);
    assert.equal(run.entries[0].evidence.sent_requests?.[0].url,received.sent_requests[0].url);
  }
});

test('an AbortError is never retried and failed executor assertions are counted once',async()=>{
  const {relation,step,options}=fixture();let sent=0;
  const cancelled=await runRelation(relation,{...options,execute:async()=>{sent++;throw new DOMException('nested stop','AbortError');}});
  assert.equal(cancelled.status,'cancelled');assert.equal(sent,1);
  step.requestPolicy.maxAttempts=1;
  const failed=await runRelation(relation,{...options,execute:async()=>{throw Object.assign(new Error('before-hook validation'),{assertions:[{name:'before check',passed:false}]});}});
  assert.equal(failed.status,'failed');assert.equal(failed.entries[0].assertions.length,1);assert.equal(failed.summary.assertions.failed,1);
});
