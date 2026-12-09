import test from 'node:test';
import assert from 'node:assert/strict';
import {clone,newRequest} from '../static/core.mjs';
import {newRelationRequest} from '../static/relation-requests.mjs';
import {newStep,newRelationStep,wait} from '../static/relations.mjs';
import {executeRequest} from '../static/execution.mjs';
import {createScriptRelationRunner} from '../static/script-relations.mjs';
import {makeScriptContext,createScriptHost} from '../static/script-host.mjs';
import {executeScript} from '../static/script-worker.mjs';
import {newScript,applyScriptWrites} from '../static/scripts.mjs';
import {PrimaryVariables} from '../static/runtime.mjs';

const target=itemId=>Object.assign(newStep({collectionId:'collection',itemId}),{expectedStatus:'200'});
const scriptStep=id=>({...newRelationStep('script'),scriptId:id});
const saved=(id,source)=>({...newScript(id),id,source});
const tabFor=item=>({id:'editor-'+item._mpId,collectionId:'collection',itemId:item._mpId,name:item.name,request:item.request,settings:item.settings||{}});
const row=(id,value)=>({id,name:'Case '+value,enabled:true,values:{case:value}});
function fixture(){
  const leaf={_mpId:'leaf',name:'Seed',request:{...newRequest(),url:'{{baseUrl}}/seed?case={{case}}'},settings:{}};
  const next={_mpId:'next',name:'Next',request:{...newRequest(),url:'{{baseUrl}}/next?case={{case}}'},settings:{}};
  const relation=newRelationRequest('Matrix',{id:'matrix-flow',steps:[target('leaf')],stopOnError:false,
    dataset:{enabled:true,columns:['case'],rows:[row('one','one'),row('two','two')]},
    testPlan:{enabled:true,environmentIds:['a','b'],caseIds:null}});
  const parent={_mpId:'matrix',name:'Matrix',request:relation,settings:{}};
  const workspace={version:2,collections:[{_mpId:'collection',info:{name:'API'},item:[leaf,next,parent]}],tabs:[],
    globals:[{key:'shared',value:'seed-global'}],environmentId:'a',environments:[
      {id:'a',name:'Environment A',values:[{key:'baseUrl',value:'https://a.test'},{key:'envValue',value:'seed-env-a'}]},
      {id:'b',name:'Environment B',values:[{key:'baseUrl',value:'https://b.test'},{key:'envValue',value:'seed-env-b'}]}],
    scripts:[],relations:[],relationRuns:[],history:[],scriptData:{counter:0},scriptBindings:{}};
  const primary=new PrimaryVariables();primary.rows=[{key:'scratch',value:'seed-primary',enabled:true},{key:'disabled',value:'retained',disabled:true}];
  return {workspace,primary,leaf,next,parent,relation:parent.request.relation};
}
function requestValues(payload){
  return {environment:new URL(payload.url).hostname.split('.')[0],case:Object.fromEntries((payload.query||[]).map(value=>[value.key,value.value])).case,path:new URL(payload.url).pathname};
}
function response(payload,status=200){
  const values=requestValues(payload),body={...values,receipt:values.environment+':'+values.case};
  const url=payload.url+((payload.query||[]).length?'?'+new URLSearchParams(payload.query.map(value=>[value.key,value.value])):'');
  return {status,headers:[{key:'content-type',value:'application/json'}],body:JSON.stringify(body),body_encoding:'text',content_type:'application/json',elapsed_ms:2,
    sent_requests:[{method:payload.method,url,headers:clone(payload.headers||[]),body_mode:payload.body===null?'none':'text',body:payload.body,transmission:'sent',response_status:status}]};
}

test('environment × dataset cases isolate all mutable scopes and response caches while sharing state within each case',async()=>{
  const state=fixture(),{workspace,primary,leaf,next,relation}=state;
  leaf.request._minipost={enabled:true,before:`
    if(vars.get('scratch')!=='seed-primary'||pm.globals.get('shared')!=='seed-global'||store.get('counter')!==0)throw new Error('case state leaked');
    if(!pm.environment.get('envValue').startsWith('seed-env-'))throw new Error('environment state leaked');
    if((await minipost.responses.list()).length)throw new Error('response cache leaked');
    const value=vars.get('case');vars.set('scratch','primary-'+value);pm.globals.set('shared','global-'+value);
    pm.environment.set('envValue','environment-'+value);store.set('counter',1);
  `,after:`vars.set('receipt',response.json().receipt);store.set('counter',store.get('counter')+1);`};
  workspace.scripts=[saved('inspect',`
    const values=await minipost.responses.list(),cached=await minipost.responses.get('Seed');
    return {primary:vars.get('scratch'),global:pm.globals.get('shared'),environment:pm.environment.get('envValue'),
      counter:store.get('counter'),receipt:vars.get('receipt'),cached:cached.response.body,cacheCount:values.length};
  `)];
  next.request.header=[{key:'x-primary',value:'{{scratch}}'},{key:'x-global',value:'{{shared}}'},{key:'x-environment',value:'{{envValue}}'},{key:'x-receipt',value:'{{receipt}}'}];
  relation.steps=[target('leaf'),scriptStep('inspect'),target('next')];
  const before=clone(workspace),primaryBefore=clone(primary.rows),sent=[],outsideResponses=[{id:'stale',name:'Seed',response:{body:{receipt:'old page'}}}],published=[],updates=[];
  const output=await executeRequest({...state,tab:tabFor(state.parent),script:executeScript,
    getResponses:()=>outsideResponses,onResponse:(...values)=>published.push(values),onVariables:value=>updates.push(value),
    send:async payload=>{sent.push(clone(payload));return response(payload);}});
  assert.equal(output.run.status,'succeeded',output.run.error);assert.equal(output.run.cases.length,4);assert.equal(sent.length,8);
  const observed=output.run.entries.filter(entry=>entry.scriptId==='inspect');assert.equal(observed.length,4);
  for(const entry of observed){
    const value=entry.caseName.slice(5),environment=entry.environmentId;
    assert.deepEqual(entry.result,{primary:'primary-'+value,global:'global-'+value,environment:'environment-'+value,counter:2,receipt:environment+':'+value,
      cached:{environment,case:value,path:'/seed',receipt:environment+':'+value},cacheCount:1});
  }
  for(const payload of sent.filter(value=>requestValues(value).path==='/next')){
    const values=requestValues(payload),headers=Object.fromEntries(payload.headers.map(value=>[value.key,value.value]));
    assert.equal(headers['x-primary'],'primary-'+values.case);assert.equal(headers['x-global'],'global-'+values.case);
    assert.equal(headers['x-environment'],'environment-'+values.case);assert.equal(headers['x-receipt'],values.environment+':'+values.case);
  }
  assert.deepEqual(primary.rows,primaryBefore);assert.deepEqual(workspace.globals,before.globals);assert.deepEqual(workspace.environments,before.environments);
  assert.deepEqual(workspace.scriptData,before.scriptData);assert.deepEqual(workspace.collections,before.collections);assert.equal(workspace.environmentId,'a');
  assert.equal(workspace.relationRuns.length,1);assert.equal(workspace.relationRuns[0].id,output.run.id);
  assert.deepEqual(published,[]);assert.deepEqual(updates,[true]);assert.equal(outsideResponses[0].response.body.receipt,'old page');
});

test('the selected case environment overrides pinned nested relations and their nested plan through direct and scripted calls',async()=>{
  const state=fixture(),{workspace,relation,leaf}=state;
  relation.dataset.enabled=false;leaf.request.url='{{baseUrl}}/seed';
  const child={_mpId:'child',name:'Pinned child',request:newRelationRequest('Pinned child',{id:'child-flow',environmentId:'a',steps:[target('leaf')],
    testPlan:{enabled:true,environmentIds:['a','b'],caseIds:null}})};
  workspace.collections[0].item.push(child);
  workspace.scripts=[saved('call-child',`return await minipost.requests.send('collection:child',{environmentId:'a'});`)];
  const nested=target('child');nested.expectedStatus='';relation.steps=[nested,scriptStep('call-child')];const sent=[];
  const output=await executeRequest({...state,tab:tabFor(state.parent),script:executeScript,send:async payload=>{sent.push(payload.url);return response(payload);}});
  assert.equal(output.run.status,'succeeded',output.run.error);assert.equal(output.run.cases.length,2);
  assert.deepEqual(sent,['https://a.test/seed','https://a.test/seed','https://b.test/seed','https://b.test/seed']);
  const childRuns=output.run.entries.filter(entry=>entry.relationRun).map(entry=>entry.relationRun);
  assert.deepEqual(childRuns.map(run=>run.environmentId),['a','b']);assert.ok(childRuns.every(run=>!run.testPlan));
  assert.equal(child.request.relation.environmentId,'a');assert.equal(child.request.relation.testPlan.enabled,true);
});

test('current environment, primary, dataset, and owner scope are captured before awaiting attachments',async()=>{
  const state=fixture(),{workspace,primary,relation,leaf,parent}=state;
  relation.testPlan.environmentIds=[''];relation.testPlan.caseIds=['one'];relation.environmentId='b';
  leaf.request.body={mode:'file'};
  parent.request.url={raw:'',query:[],variable:[{key:'ownerValue',value:'captured-owner'}]};
  workspace.scripts=[saved('snapshot',`return {base:pm.environment.get('baseUrl'),primary:vars.get('scratch'),case:vars.get('case'),owner:vars.get('ownerValue')};`)];
  relation.steps=[scriptStep('snapshot'),target('leaf')];
  let release,started;const pending=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;});const sent=[];
  const task=executeRequest({...state,tab:tabFor(parent),script:executeScript,
    filesFor:async()=>{started();await pending;return {binary:[{name:'capture.txt',type:'text/plain',data:'YQ=='}]};},
    send:async payload=>{sent.push(payload);return response(payload);}});
  await entered;workspace.environmentId='b';workspace.environments[0].name='Edited A';workspace.environments[0].values[0].value='https://edited-a.test';
  primary.set('scratch','edited-primary');relation.dataset.rows[0].values.case='edited-case';parent.request.url.variable[0].value='edited-owner';release();
  const output=await task;
  assert.equal(output.run.status,'succeeded',output.run.error);assert.equal(output.run.testPlan.currentEnvironmentId,'a');
  assert.equal(output.run.cases[0].environmentName,'Environment A');assert.equal(sent[0].url,'https://a.test/seed');
  assert.deepEqual(output.run.entries[0].result,{base:'https://a.test',primary:'seed-primary',case:'one',owner:'captured-owner'});
  assert.equal(primary.get('scratch'),'edited-primary');assert.equal(workspace.environmentId,'b');
});

test('failed-only execution reruns exact failed environment/row pairs with the repaired latest definitions',async()=>{
  const state=fixture(),{relation,leaf}=state;const firstCalls=[];
  const first=await executeRequest({...state,tab:tabFor(state.parent),send:async payload=>{
    const value=requestValues(payload);firstCalls.push([value.environment,value.case]);
    return response(payload,value.environment==='a'&&value.case==='one'||value.environment==='b'&&value.case==='two'?422:200);
  }});
  assert.equal(first.run.status,'completed_with_errors');assert.deepEqual(firstCalls,[['a','one'],['a','two'],['b','one'],['b','two']]);
  assert.deepEqual(first.run.cases.map(value=>value.status),['failed','succeeded','succeeded','failed']);
  leaf.request.header=[{key:'x-fixed',value:'latest'}];relation.dataset.rows[0].values.case='one-fixed';relation.dataset.rows[1].values.case='two-fixed';
  relation.testPlan.environmentIds=['a'];relation.testPlan.caseIds=['one'];const repeated=[];
  const second=await executeRequest({...state,tab:tabFor(state.parent),failedRun:first.run,send:async payload=>{repeated.push(requestValues(payload));assert.equal(payload.headers[0].value,'latest');return response(payload);}});
  assert.equal(second.run.status,'succeeded',second.run.error);assert.deepEqual(repeated.map(value=>[value.environment,value.case]),[['a','one-fixed'],['b','two-fixed']]);
  assert.equal(second.run.retryParentRunId,first.run.id);assert.equal(second.run.testPlan.attempt,2);assert.notEqual(second.run.id,first.run.id);
  assert.deepEqual(second.run.cases.map(value=>[value.environmentId,value.datasetCaseId]),[['a','one'],['b','two']]);
  assert.equal(first.run.entries[0].evidence.response.status,422);assert.equal(first.run.entries[0].evidence.sent_requests[0].headers.length,0);
});

test('Stop keeps the returned HTTP evidence of its case and skips every remaining case',async()=>{
  for(const afterHook of [false,true]){
    const state=fixture(),controller=new AbortController(),{leaf,workspace,primary}=state;let sent=0;
    if(afterHook)leaf.request._minipost={enabled:true,before:`vars.set('scratch','case-only');pm.globals.set('shared','case-only');store.set('counter',99);`,after:`await tools.flow.delay(10000);`};
    const original=clone(workspace),primaryBefore=clone(primary.rows);
    const output=await executeRequest({...state,tab:tabFor(state.parent),signal:controller.signal,script:executeScript,send:async payload=>{
      sent++;if(afterHook)setTimeout(()=>controller.abort(),0);else controller.abort();return response(payload);
    }});
    assert.equal(output.run.status,'cancelled',output.run.error);assert.equal(sent,1);
    assert.deepEqual(output.run.cases.map(value=>value.status),['cancelled','skipped','skipped','skipped']);
    assert.equal(output.run.entries[0].status,'cancelled');assert.equal(output.run.entries[0].evidence.response.status,200);
    assert.equal(JSON.parse(output.run.entries[0].evidence.response.body).receipt,'a:one');
    assert.equal(output.run.entries[0].evidence.sent_requests[0].url,'https://a.test/seed?case=one');
    assert.deepEqual(primary.rows,primaryBefore);assert.deepEqual(workspace.globals,original.globals);assert.deepEqual(workspace.scriptData,original.scriptData);
  }
});

test('a failing hook stays inside its case and later cases start from their clean initial state',async()=>{
  const state=fixture(),{leaf,workspace,primary}=state;
  leaf.request._minipost={enabled:true,before:`
    if(vars.get('scratch')!=='seed-primary'||store.get('counter')!==0)throw new Error('case leak');
    vars.set('scratch','private-case');store.set('counter',1);
  `,after:`if(vars.get('case')==='one'){pm.environment.set('failed','private');pm.globals.set('failed','private');store.set('failed',true);throw new Error('invalid case one');}`};
  const before=clone(workspace),primaryBefore=clone(primary.rows),sent=[];
  const output=await executeRequest({...state,tab:tabFor(state.parent),script:executeScript,send:async payload=>{sent.push(requestValues(payload));return response(payload);}});
  assert.equal(output.run.status,'completed_with_errors');assert.equal(sent.length,4);
  assert.deepEqual(output.run.cases.map(value=>value.status),['failed','succeeded','failed','succeeded']);
  assert.ok(output.run.entries.filter(value=>value.status==='failed').every(value=>value.error.includes('invalid case one')));
  assert.deepEqual(primary.rows,primaryBefore);assert.deepEqual(workspace.globals,before.globals);assert.deepEqual(workspace.environments,before.environments);assert.deepEqual(workspace.scriptData,before.scriptData);
});

test('a script-invoked test plan preserves caller pending state without returning case hook writes',async()=>{
  const state=fixture(),{workspace,primary,leaf}=state;
  leaf.request._minipost={before:`
    if(vars.get('caller')!=='pending'||store.get('caller')!=='pending')throw new Error('caller state missing');
    vars.set('caseWrite','private');pm.globals.set('caseWrite','private');store.set('caseWrite',true);
  `};
  const runRelation=createScriptRelationRunner({script:executeScript,send:async payload=>response(payload)});
  const host=createScriptHost({...state,runRelation,send:async payload=>response(payload)});
  const output=await executeScript(`
    vars.set('caller','pending');store.set('caller','pending');
    const response=await minipost.requests.send('collection:matrix');
    return {status:response.run.status,caller:vars.get('caller'),stored:store.get('caller'),caseWrite:vars.has('caseWrite'),globalWrite:pm.globals.has('caseWrite'),storedWrite:store.has('caseWrite')};
  `,makeScriptContext(workspace,primary),{onCall:host});
  assert.deepEqual(output.result,{status:'succeeded',caller:'pending',stored:'pending',caseWrite:false,globalWrite:false,storedWrite:false});
  applyScriptWrites(workspace,primary,workspace.environments[0],output);
  assert.equal(primary.get('caller'),'pending');assert.equal(workspace.scriptData.caller,'pending');assert.equal(primary.get('caseWrite'),undefined);assert.equal(workspace.scriptData.caseWrite,undefined);
});

test('a script-invoked current-environment plan ignores a different or stale saved relation pin',async()=>{
  for(const pin of ['b','removed-environment']){
    const state=fixture(),{workspace,primary,relation}=state;relation.environmentId=pin;relation.testPlan.environmentIds=[''];relation.testPlan.caseIds=['one'];
    const sent=[],send=async payload=>{sent.push(payload.url);return response(payload);};
    const runRelation=createScriptRelationRunner({script:executeScript,send}),host=createScriptHost({...state,environmentId:'a',runRelation,send});
    const output=await executeScript(`const result=await minipost.requests.send('collection:matrix');return {status:result.run.status,environment:result.run.environmentId,current:result.run.testPlan.currentEnvironmentId};`,
      makeScriptContext(workspace,primary,{environmentId:'a'}),{onCall:host});
    assert.deepEqual(output.result,{status:'succeeded',environment:'a',current:'a'});assert.deepEqual(sent,['https://a.test/seed']);
    assert.equal(relation.environmentId,pin);assert.equal(workspace.environmentId,'a');
  }
});

test('case-selected environments reach workspace reads, stale nested pins and explicit scripted HTTP options',async()=>{
  const state=fixture(),{workspace,relation}=state;relation.testPlan.caseIds=['one'];
  const child={_mpId:'stale-child',name:'Stale child',request:newRelationRequest('Stale child',{id:'stale-child-flow',environmentId:'removed-environment',steps:[target('leaf')]})};
  workspace.collections[0].item.push(child);
  workspace.scripts=[saved('forced-environment',`
    const current=await minipost.workspace.read();
    const nested=await minipost.requests.send('collection:stale-child',{environmentId:'removed-explicit'});
    const direct=await minipost.requests.send('collection:leaf',{environmentId:'removed-explicit'});
    return {workspace:current.environmentId,nested:nested.run.environmentId,direct:direct.body.environment};
  `)];
  relation.steps=[scriptStep('forced-environment')];const sent=[];
  const output=await executeRequest({...state,tab:tabFor(state.parent),script:executeScript,send:async payload=>{sent.push(payload.url);return response(payload);}});
  assert.equal(output.run.status,'succeeded',output.run.error);
  assert.deepEqual(output.run.entries.map(entry=>entry.result),[{workspace:'a',nested:'a',direct:'a'},{workspace:'b',nested:'b',direct:'b'}]);
  assert.deepEqual(sent,['https://a.test/seed','https://a.test/seed','https://b.test/seed','https://b.test/seed']);
  assert.equal(workspace.environmentId,'a');assert.equal(child.request.relation.environmentId,'removed-environment');
});

test('ordinary script sends continue to honor explicit environment options outside a test plan',async()=>{
  const state=fixture(),{workspace,primary}=state;primary.set('case','manual');const sent=[];
  const host=createScriptHost({...state,environmentId:'a',send:async payload=>{sent.push(payload.url);return response(payload);}});
  const output=await executeScript(`return (await minipost.requests.send('collection:leaf',{environmentId:'b'})).body.environment;`,makeScriptContext(workspace,primary,{environmentId:'a'}),{onCall:host});
  assert.equal(output.result,'b');assert.deepEqual(sent,['https://b.test/seed']);assert.equal(workspace.environmentId,'a');
});

test('unused upload drafts cannot delay or reject selected GET cases and their waiting captures are cancelled',async()=>{
  for(const pending of [false,true]){
    const state=fixture(),{workspace}=state;let reads=0,sends=0,cleaned=false;
    workspace.tabs.push({id:'unused-upload',name:'Unused upload',request:{...newRequest(),url:'https://unused.test',body:{mode:'file'}}});
    const output=await executeRequest({...state,tab:tabFor(state.parent),filesFor:async(tab,signal)=>{
      reads++;assert.equal(tab.id,'unused-upload');
      if(pending){try{await wait(10000,signal);}finally{cleaned=true;}}
      throw new Error('unused attachment failure');
    },send:async payload=>{sends++;return response(payload);}});
    assert.equal(output.run.status,'succeeded',output.run.error);assert.equal(reads,1);assert.equal(sends,4);
    await Promise.resolve();if(pending)assert.equal(cleaned,true);
  }
});

test('used attachment selection is captured once before asynchronous steps and is reused across independent cases',async()=>{
  const state=fixture(),{leaf}=state;leaf.request.body={mode:'file'};let selection='b2xk',reads=0;const sent=[];
  const output=await executeRequest({...state,tab:tabFor(state.parent),filesFor:async()=>{
    reads++;const captured=selection;await wait(5);return {binary:[{name:'original.txt',type:'text/plain',data:captured}]};
  },onRelationProgress:()=>{selection='bmV3';},send:async payload=>{sent.push(payload.body_base64);return response(payload);}});
  assert.equal(output.run.status,'succeeded',output.run.error);assert.equal(reads,1);assert.deepEqual(sent,['b2xk','b2xk','b2xk','b2xk']);
});

test('a used attachment failure is recorded in its cases while unselected cases are not executed',async()=>{
  const state=fixture(),{relation,leaf}=state;leaf.request.body={mode:'file'};relation.testPlan.caseIds=['one'];let sends=0;
  const output=await executeRequest({...state,tab:tabFor(state.parent),filesFor:async()=>{throw new Error('selected file unreadable');},send:async payload=>{sends++;return response(payload);}});
  assert.equal(output.run.status,'completed_with_errors');assert.equal(output.run.cases.length,2);assert.equal(sends,0);
  assert.ok(output.run.entries.every(entry=>entry.status==='failed'&&entry.error==='selected file unreadable'));
});

test('failed-pair rerun remains available after the ordinary plan is disabled with empty draft selections',async()=>{
  const state=fixture(),{relation}=state;relation.testPlan.environmentIds=['a'];relation.testPlan.caseIds=['one'];
  const first=await executeRequest({...state,tab:tabFor(state.parent),send:async payload=>response(payload,422)});
  assert.equal(first.run.cases[0].status,'failed');relation.testPlan={enabled:false,environmentIds:[],caseIds:[]};const sent=[];
  const second=await executeRequest({...state,tab:tabFor(state.parent),failedRun:first.run,send:async payload=>{sent.push(requestValues(payload));return response(payload);}});
  assert.equal(second.run.status,'succeeded',second.run.error);assert.deepEqual(sent.map(value=>[value.environment,value.case]),[['a','one']]);
  assert.equal(second.run.retryParentRunId,first.run.id);assert.equal(relation.testPlan.enabled,false);assert.deepEqual(relation.testPlan.environmentIds,[]);
});
