import test from 'node:test';
import assert from 'node:assert/strict';
import {newRequest,contextFor} from '../static/core.mjs';
import {PrimaryVariables} from '../static/runtime.mjs';
import {newRelation,newStep,newRelationStep,validateRelation,runRelation,parseExpectedStatus,summarizeRelationRun} from '../static/relations.mjs';
import {newRelationRequest,validRelationDefinition} from '../static/relation-requests.mjs';
import {executeRequest} from '../static/execution.mjs';
import {createScriptRelationRunner} from '../static/script-relations.mjs';
import {exportWorkspace,readWorkspaceBundle,mergeWorkspace} from '../static/workspace-data.mjs';

const response=(status=200,body={})=>({status,headers:[],body:JSON.stringify(body),elapsed_ms:4});
const rule=(name,path,value,extra={})=>({id:name,name,enabled:true,source:'response',path,operator:'eq',value,valueType:'text',...extra});
const assignment=(key,source,value,path='')=>({id:key,key,source,path,value,valueType:'text',missing:'error'});
const step=(type,extra={})=>({...newRelationStep(type),...extra});
const dataset=(values,columns=Object.keys(values[0]||{}))=>({enabled:true,columns,rows:values.map((value,index)=>({id:'row-'+index,name:'Case '+(index+1),enabled:true,values:value}))});
function fixture(){
  const item={_mpId:'http',name:'HTTP',request:{...newRequest(),url:'https://test.invalid/echo'},settings:{}};
  const workspace={version:2,collections:[{_mpId:'c',info:{name:'API'},item:[item]}],tabs:[],globals:[{key:'global',value:'all'}],
    environments:[{id:'qa',name:'QA',values:[{key:'region',value:'jp'}]}],environmentId:'qa',history:[],relations:[],relationRuns:[],scripts:[],scriptData:{shared:7}};
  const primary=new PrimaryVariables(),relation=newRelation('API tests');
  return {workspace,item,primary,relation,request:()=>newStep({collectionId:'c',itemId:'http'}),
    options:{workspace,primary:()=>primary.snapshot(),variables:tab=>contextFor(workspace,tab||{request:newRequest()},primary.rows).vars,
      writePrimary:writes=>primary.apply(writes),capturePrimary:keys=>primary.capture(keys)}};
}

test('no-code login, typed extraction, authorization and response checks use the unified request runtime',async()=>{
  const {workspace,primary}=fixture();
  const login={_mpId:'login',name:'Login',request:{...newRequest(),method:'POST',url:'https://test.invalid/login',
    body:{mode:'raw',raw:'{"name":"{{username}}"}',options:{raw:{language:'json'}}}},settings:{}};
  const profile={_mpId:'profile',name:'Profile',request:{...newRequest(),url:'https://test.invalid/profile',
    header:[{key:'Authorization',value:'Bearer {{token}}'}]},settings:{}};
  const loginStep={...newStep({collectionId:'c',itemId:'login'}),expectedStatus:'201',
    assertions:[rule('User name','/body/name','Alice'),rule('Access','/body/active','false',{valueType:'boolean'})]};
  const flow=newRelationRequest('Account scenario',{steps:[
    step('set',{assignments:[assignment('username','literal','Alice')]}),loginStep,
    step('extract',{assignments:[assignment('token','response','','/body/token'),assignment('active','response','','/body/active'),assignment('count','response','','/body/count'),assignment('empty','response','','/body/empty')]}),
    {...newStep({collectionId:'c',itemId:'profile'}),expectedStatus:'200',assertions:[rule('Profile','/body/name','Alice')]}
  ]});
  workspace.collections[0].item.push(login,profile);const calls=[];
  const result=await executeRequest({workspace,primary,tab:{id:'flow',name:'Account scenario',request:flow,settings:{}},send:async payload=>{
    calls.push(payload);return payload.url.endsWith('/login')?response(201,{name:'Alice',token:'abc',active:false,count:0,empty:null}):response(200,{name:'Alice'});
  }});
  assert.equal(result.run.status,'succeeded',result.run.error);assert.equal(calls.length,2);
  assert.equal(calls[0].body,'{"name":"Alice"}');assert.equal(calls[1].headers.find(row=>row.key==='Authorization').value,'Bearer abc');
  assert.equal(primary.get('active'),'false');assert.equal(primary.get('count'),'0');assert.equal(primary.get('empty'),'null');
  assert.deepEqual(result.run.summary.assertions,{passed:5,failed:0,total:5});
});

test('a verification evaluates every rule and continues after failure when requested',async()=>{
  const state=fixture();state.relation.stopOnError=false;
  state.relation.steps=[state.request(),step('assert',{assertions:[
    rule('First failure','/body/id','2',{valueType:'number'}),rule('Second failure','/body/name','expected'),
    rule('Present false','/body/active','false',{valueType:'boolean'})]}),step('set',{assignments:[assignment('finished','literal','yes')]})];
  const run=await runRelation(state.relation,{...state.options,execute:async()=>response(200,{id:1,name:'actual',active:false})});
  assert.equal(run.status,'completed_with_errors');assert.equal(state.primary.get('finished'),'yes');
  assert.deepEqual(run.entries[1].assertions.map(value=>value.passed),[false,false,true]);
  assert.equal(run.entries[1].assertions[0].actual,1);assert.equal(run.entries[1].assertions[0].expected,2);
  assert.deepEqual(run.summary.assertions,{passed:1,failed:2,total:3});
  assert.deepEqual({passed:run.summary.passed,failed:run.summary.failed,total:run.summary.total},{passed:2,failed:1,total:3});
});

test('expected HTTP status supports negative API cases while preserving the old default',async()=>{
  for(const [expected,status,wanted]of [['',401,'failed'],['200,400-404',401,'succeeded'],['200,201',401,'failed'],['500-599',503,'succeeded']]){
    const state=fixture();state.relation.steps=[{...state.request(),expectedStatus:expected}];
    const run=await runRelation(state.relation,{...state.options,execute:async()=>response(status)});
    assert.equal(run.status,wanted,expected);assert.equal(run.entries[0].httpStatus,status);
    if(expected){assert.equal(run.entries[0].assertions.length,1);assert.equal(run.entries[0].assertions[0].expected,expected);assert.equal(run.entries[0].assertions[0].actual,status);}
  }
  for(const bad of ['099','600','401-400','200,','200,,201','2xx','0xC8','200 201','200-600','-200']){
    assert.throws(()=>parseExpectedStatus(bad),/HTTPステータス/,bad);
    const state=fixture();state.relation.steps=[{...state.request(),expectedStatus:bad}];let sent=0;
    await assert.rejects(runRelation(state.relation,{...state.options,execute:async()=>{sent++;return response();}}),/HTTPステータス/);assert.equal(sent,0);
  }
  assert.deepEqual(parseExpectedStatus(' 200 , 400 - 404 '),[[200,200],[400,404]]);
});

test('expected status never hides transport, hook, or structured script assertion failures',async()=>{
  for(const received of [response(401,{error:'expected'}),{...response(401),error:'Connection lost'},{...response(401),automationErrors:['Hook failed']},
    {...response(401),assertions:[{id:'hook',name:'Hook validation',passed:false,actual:1,expected:2}]}]){
    const state=fixture();state.relation.steps=[{...state.request(),expectedStatus:'401'}];
    const run=await runRelation(state.relation,{...state.options,execute:async()=>received});
    assert.equal(run.status,received.error||received.automationErrors||received.assertions?'failed':'succeeded');
  }
});

test('assignments are atomic when a later extraction is missing',async()=>{
  const state=fixture();state.primary.set('first','before');
  state.relation.steps=[state.request(),step('extract',{assignments:[assignment('first','response','','/body/id'),assignment('second','response','','/body/missing')]})];
  const run=await runRelation(state.relation,{...state.options,execute:async()=>response(200,{id:42})});
  assert.equal(run.status,'failed');assert.equal(state.primary.get('first'),'before');assert.equal(state.primary.get('second'),undefined);
  assert.match(run.entries[1].error,/抽出元/);
});

test('set and extract preserve typed values, expand variables, and honor keep, empty and remove',async()=>{
  const state=fixture();state.primary.set('keep','previous');state.primary.set('delete','old');
  state.relation.steps=[step('set',{assignments:[
    {...assignment('number','literal','7'),valueType:'number'},{...assignment('object','literal','{"x":false}'),valueType:'json'},
    {...assignment('boolean','literal','false'),valueType:'boolean'},{...assignment('nil','literal',''),valueType:'null'},
    {...assignment('delete','literal',''),remove:true}]}),
    step('extract',{assignments:[{...assignment('keep','primary','','missing'),missing:'keep'},{...assignment('empty','primary','','missing'),missing:'empty'},
      assignment('copied','primary','','object.x'),assignment('expanded','literal','value={{number}}')]})];
  const run=await runRelation(state.relation,state.options);
  assert.equal(run.status,'succeeded',run.error);
  assert.deepEqual(state.primary.snapshot(),{keep:'previous',number:'7',object:'{"x":false}',boolean:'false',nil:'null',empty:'',copied:'false',expanded:'value=7'});
});

test('bad assignment values and reserved paths are rejected before sending an earlier request',async()=>{
  for(const bad of [{...assignment('x','literal','bad'),valueType:'number'},assignment('x','response','','/body/__proto__/polluted'),{...assignment('x','literal','ok'),missing:'ignore'}]){
    const state=fixture();state.relation.steps=[state.request(),step('set',{assignments:[bad]})];let sent=0;
    await assert.rejects(runRelation(state.relation,{...state.options,execute:async()=>{sent++;return response();}}));assert.equal(sent,0);
  }
});

test('dataset cases repeat with per-row status expectations and restore all original variable rows',async()=>{
  const state=fixture();state.primary.rows=[{key:'expected',value:'disabled',disabled:true,description:'keep'}, {key:'expected',value:'original',enabled:true},{key:'other',value:'keep'}];
  const before=structuredClone(state.primary.rows),seen=[];state.relation.repeat=2;
  state.relation.dataset=dataset([{expected:'200',name:'Alice'},{expected:'418',name:'Skipped'},{expected:'401',name:'Bob'}]);
  state.relation.dataset.rows[1].enabled=false;
  state.relation.steps=[{...state.request(),expectedStatus:'{{expected}}',assertions:[rule('Name','/body/name','{{name}}')]}];
  const run=await runRelation(state.relation,{...state.options,execute:async()=>{const current=state.primary.snapshot();seen.push(current.name);return response(Number(current.expected),{name:current.name});}});
  assert.equal(run.status,'succeeded',run.error);assert.deepEqual(seen,['Alice','Bob','Alice','Bob']);assert.deepEqual(state.primary.rows,before);
  assert.deepEqual(run.entries.map(entry=>entry.caseIndex),[1,3,1,3]);assert.equal(new Set(run.cases.map(value=>value.id)).size,4);
  assert.deepEqual(run.summary.cases,{passed:4,failed:0,cancelled:0,total:4});assert.deepEqual(run.summary.assertions,{passed:8,failed:0,total:8});
});

test('invalid expanded status stops before HTTP and restores dataset variables',async()=>{
  const state=fixture();state.relation.dataset=dataset([{expected:'200,,201'}]);state.relation.steps=[{...state.request(),expectedStatus:'{{expected}}'}];let sent=0;
  const run=await runRelation(state.relation,{...state.options,execute:async()=>{sent++;return response();}});
  assert.equal(run.status,'failed');assert.equal(sent,0);assert.equal(state.primary.get('expected'),undefined);
  assert.equal(run.cases[0].status,'failed');assert.match(run.entries[0].error,/HTTPステータス/);
});

test('every dataset case resets response and script result before the first step',async()=>{
  const state=fixture();state.workspace.scripts=[{id:'script',name:'Produce',source:'return 5;'}];state.relation.dataset=dataset([{value:'a'},{value:'b'}]);
  state.relation.steps=[step('assert',{assertions:[
    rule('No stale response','/status','',{operator:'missing'}),rule('No stale result','/old','',{source:'result',operator:'missing'})]}),
    state.request(),step('script',{scriptId:'script'})];
  const run=await runRelation(state.relation,{...state.options,execute:async()=>response(),executeScript:async()=>({result:{old:true},logs:[]})});
  assert.equal(run.status,'succeeded',run.error);assert.deepEqual(run.summary.assertions,{passed:4,failed:0,total:4});
});

test('failed case continues to later data rows and records separate verdicts',async()=>{
  const state=fixture();state.relation.stopOnError=false;state.relation.dataset=dataset([{expected:'201'},{expected:'200'}]);
  state.relation.steps=[{...state.request(),expectedStatus:'{{expected}}'}];let sent=0;
  const run=await runRelation(state.relation,{...state.options,execute:async()=>{sent++;return response(200);}});
  assert.equal(run.status,'completed_with_errors');assert.equal(sent,2);assert.deepEqual(run.cases.map(value=>value.status),['failed','succeeded']);
  assert.deepEqual(run.summary.cases,{passed:1,failed:1,cancelled:0,total:2});
});

test('cancelling a data case restores duplicate and disabled variables and sends nothing later',async()=>{
  const state=fixture(),control=new AbortController();state.primary.rows=[{key:'value',value:'hidden',disabled:true},{key:'value',value:'original',enabled:true}];
  const before=structuredClone(state.primary.rows);state.relation.dataset=dataset([{value:'new'},{value:'later'}]);
  state.relation.steps=[step('wait',{delayMs:10000}),state.request()];let sent=0;
  const run=await runRelation(state.relation,{...state.options,signal:control.signal,
    onProgress:current=>{if(current.current?.type==='wait'&&current.current?.status==='running')control.abort();},
    execute:async()=>{sent++;return response();}});
  assert.equal(run.status,'cancelled');assert.equal(sent,0);assert.deepEqual(state.primary.rows,before);
  assert.equal(run.cases[0].status,'cancelled');assert.deepEqual(run.summary.cases,{passed:0,failed:0,cancelled:1,total:1});
});

test('dataset preflight rejects unusable columns and rows before effects',async()=>{
  const changes=[data=>data.columns.push(data.columns[0]),data=>data.columns[0]='',data=>data.columns[0]=' value ',data=>data.rows[0].enabled=false,
    data=>delete data.rows[0].values.value,data=>data.rows[0].values.value=42,data=>data.rows.push(structuredClone(data.rows[0]))];
  for(const change of changes){const state=fixture();state.relation.dataset=dataset([{value:'x'}]);change(state.relation.dataset);state.relation.steps=[state.request()];let sent=0;
    await assert.rejects(runRelation(state.relation,{...state.options,execute:async()=>{sent++;return response();}}));assert.equal(sent,0);}
});

test('script assertion records are retained on successful output and errors',async()=>{
  for(const failed of [false,true]){
    const state=fixture();state.workspace.scripts=[{id:'script',name:'Checks',source:'code'}];state.relation.steps=[step('script',{scriptId:'script'})];
    const assertions=[{id:'script-check',name:'Script check',passed:!failed,actual:1,expected:failed?2:1}];
    const run=await runRelation(state.relation,{...state.options,executeScript:async()=>{
      if(failed)throw Object.assign(new Error('Script assertion failed'),{assertions,logs:[{level:'error',message:'failed'}]});
      return {result:1,logs:[],assertions};
    }});
    assert.equal(run.status,failed?'failed':'succeeded');assert.deepEqual(run.entries[0].assertions,assertions);
    assert.deepEqual(run.summary.assertions,{passed:failed?0:1,failed:failed?1:0,total:1});
  }
});

test('script-invoked failed and cancelled relations retain completed checks on their exception',async()=>{
  for(const cancelled of [false,true]){
    const state=fixture(),control=new AbortController();
    state.relation.steps=[step('assert',{assertions:[rule('Environment','region',cancelled?'jp':'wrong',{source:'environment'})]})];
    if(cancelled)state.relation.steps.push(step('wait',{delayMs:10000}));
    const runner=createScriptRelationRunner();
    await assert.rejects(runner(state.relation,{workspace:state.workspace,primaryState:state.primary,signal:control.signal,
      onProgress:run=>{if(run.current?.type==='wait'&&run.current.status==='running')control.abort();}}),error=>{
      assert.equal(error.name,cancelled?'AbortError':'Error');assert.equal(error.assertions.length,1);
      assert.equal(error.assertions[0].name,'Environment');assert.equal(error.assertions[0].passed,cancelled);return true;
    });
  }
});

test('assertions can inspect environment, globals and shared script data',async()=>{
  const state=fixture();state.relation.steps=[step('assert',{assertions:[
    rule('Environment','region','jp',{source:'environment'}),rule('Globals','global','all',{source:'globals'}),
    rule('Shared','shared','7',{source:'data',valueType:'number'})]})];
  assert.equal((await runRelation(state.relation,state.options)).status,'succeeded');
});

test('summary counts nested checks once while retaining the parent call as one operation',()=>{
  const run={entries:[{status:'succeeded',assertions:[{passed:true}],relationRun:{entries:[{status:'succeeded',assertions:[{passed:true},{passed:false}]}]}}],cases:[]};
  assert.deepEqual(summarizeRelationRun(run),{passed:1,failed:0,cancelled:0,total:1,assertions:{passed:2,failed:1,total:3},cases:{passed:0,failed:0,cancelled:0,total:0}});
});

test('new steps and dataset survive full backup and merge while malformed structures are rejected',()=>{
  const state=fixture();state.relation.steps=[{...state.request(),expectedStatus:'401',assertions:[rule('Name','/body/name','value')]},
    step('set',{assignments:[assignment('name','literal','value')]}),step('extract',{assignments:[assignment('result','response','','/body')]}),step('assert')];
  state.relation.dataset=dataset([{name:'Alice'}]);
  const owner={_mpId:'flow',name:state.relation.name,request:newRelationRequest(state.relation.name,state.relation),settings:{}};
  state.workspace.collections[0].item.push(owner);
  const restored=readWorkspaceBundle(exportWorkspace(state.workspace)).workspace;
  assert.deepEqual(restored.collections[0].item[1].request.relation,state.relation);
  const target=fixture().workspace;mergeWorkspace(target,restored);const merged=target.collections[1].item[1].request.relation;
  assert.deepEqual(merged.dataset,state.relation.dataset);assert.equal(merged.steps[0].collectionId,target.collections[1]._mpId);validateRelation(merged,target);
  for(const corrupt of [value=>value.steps[1].assignments=null,value=>value.steps[3].assertions='bad',value=>value.dataset.rows[0].values=null,value=>value.dataset.columns=[42]]){
    const invalid=structuredClone(state.relation);corrupt(invalid);assert.equal(validRelationDefinition(invalid),false);
    const broken=structuredClone(state.workspace);broken.collections[0].item[1].request.relation=invalid;
    assert.throws(()=>readWorkspaceBundle(exportWorkspace(broken)));
  }
});
