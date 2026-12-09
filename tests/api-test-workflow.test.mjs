import test from 'node:test';
import assert from 'node:assert/strict';
import {clone,newRequest} from '../static/core.mjs';
import {newScript} from '../static/scripts.mjs';
import {PrimaryVariables,requestAutomation} from '../static/runtime.mjs';
import {executeScript} from '../static/script-worker.mjs';
import {executeRequest} from '../static/execution.mjs';
import {createScriptRelationRunner} from '../static/script-relations.mjs';
import {newRelation,newRelationStep} from '../static/relations.mjs';
import {newRelationRequest} from '../static/relation-requests.mjs';
import {exportWorkspace,readWorkspaceBundle,mergeWorkspace} from '../static/workspace-data.mjs';

const literal=(value,type='text')=>({source:'literal',path:'',value:String(value),valueType:type});
const check=(path,value,type='number')=>({id:path,name:path,enabled:true,source:'response',path,operator:'eq',value:String(value),valueType:type});
const response=()=>({status:200,headers:[{key:'Content-Type',value:'application/json'}],content_type:'application/json',body:'{"count":7,"enabled":false}',body_encoding:'text',elapsed_ms:1});
function fixture(){
  const request={...newRequest(),url:'https://example.test/echo',method:'POST',body:{mode:'raw',raw:'{"count":1}'}};
  const workspace={version:2,collections:[{_mpId:'c',info:{name:'API'},item:[{_mpId:'http',name:'HTTP',request:clone(request),settings:{}}]}],
    tabs:[{id:'d',name:'Draft',request,settings:{}}],environments:[],environmentId:'',globals:[],scripts:[],scriptBindings:{},scriptData:{},history:[],relations:[],relationRuns:[],collapsed:[]};
  return {workspace,tab:workspace.tabs[0],primary:new PrimaryVariables()};
}

test('inline actions change actual transmitted content and retain typed assertion records without creating saved scripts',async()=>{
  const state=fixture(),sent=[];
  state.tab.request._minipost={beforeMode:'actions',before:'throw new Error("inactive code");',beforeActions:[
    {type:'requestEdit',part:'json',key:'/count',...literal('7','number')}
  ],afterMode:'actions',afterActions:[{type:'assert',assertions:[check('/body/count',7),check('/body/enabled','false','boolean')]}]};
  const result=await executeRequest({...state,script:executeScript,send:async payload=>{sent.push(payload);return response();}});
  assert.deepEqual(JSON.parse(sent[0].body),{count:7});assert.equal(result.assertions.length,2);
  assert.ok(result.assertions.every(value=>value.passed));assert.deepEqual(state.workspace.scripts,[]);
  assert.equal(state.tab.request.body.raw,'{"count":1}');
});

test('failed inline after-actions retain the HTTP response and all failures while rolling back staged writes',async()=>{
  const state=fixture();state.tab.request._minipost={afterMode:'actions',afterActions:[
    {type:'set',target:'data',key:'uncommitted',...literal('true','boolean')},
    {type:'assert',assertions:[check('/body/count',8),check('/body/enabled','true','boolean')]}
  ]};
  const result=await executeRequest({...state,script:executeScript,send:async()=>response()});
  assert.equal(result.status,200);assert.equal(result.assertions.filter(value=>!value.passed).length,2);
  assert.equal(result.automationErrors.length,1);assert.deepEqual(state.workspace.scriptData,{});
  assert.deepEqual(result.assertions.map(value=>[value.expected,value.actual]),[[8,7],[true,false]]);
});

test('disabled hooks and saved references override retained inline definitions without changing legacy JavaScript defaults',async()=>{
  const state=fixture(),called=[];
  assert.equal(requestAutomation(state.tab.request).beforeMode,'javascript');
  const saved={...newScript('Saved'),id:'saved',source:'vars.set("selected", "saved");'};state.workspace.scripts.push(saved);
  state.tab.request._minipost={beforeScriptId:'saved',beforeMode:'actions',beforeActions:[{type:'wait',delayMs:100000}]};
  await executeRequest({...state,script:executeScript,send:async()=>{called.push(state.primary.get('selected'));return response();}});
  assert.deepEqual(called,['saved']);
  state.tab.request._minipost.enabled=false;state.primary.apply([{key:'selected',remove:true}]);
  await executeRequest({...state,script:executeScript,send:async()=>response()});assert.equal(state.primary.get('selected'),undefined);
});

test('inline calls retain their own imported name binding, including nested library invocations',async()=>{
  const state=fixture();state.workspace.scripts=[
    {...newScript('Same',{kind:'function'}),id:'first',params:[],source:'return 1;'},
    {...newScript('Same',{kind:'function'}),id:'second',params:[],source:'return 2;'}
  ];state.workspace.scriptBindings.scope={Same:'second'};
  state.tab.request._minipost={scriptBindingId:'scope',beforeMode:'actions',beforeActions:[{type:'call',moduleRef:'Same',functionName:'',arguments:[],resultVariable:'bound'}]};
  await executeRequest({...state,script:executeScript,send:async()=>response()});assert.equal(state.primary.get('bound'),'2');
});

test('inline hooks in live requests, history and revisions remap module and request references together on import',()=>{
  const state=fixture(),source=state.workspace;
  source.scripts=[{...newScript('Utility',{kind:'function'}),id:'utility',params:[],source:'return 4;'}];
  const hooks={beforeMode:'actions',beforeActions:[{type:'call',moduleRef:'utility',functionName:'',arguments:[],resultVariable:'value'},{type:'request',requestRef:'c:http',resultVariable:''}],afterMode:'python',after:'return 0'};
  source.tabs[0].request._minipost=clone(hooks);source.collections[0].item[0].request._minipost=clone(hooks);
  source.history=[{id:'history',tab:clone(source.tabs[0])}];source.revisions={'draft:d':[{value:{name:'Draft',request:clone(source.tabs[0].request)}}]};
  assert.deepEqual(readWorkspaceBundle(exportWorkspace(source)).workspace,source);
  const target=fixture().workspace;mergeWorkspace(target,source);
  const id=target.scripts[0].id,collection=target.collections[1];
  const owners=[target.tabs[1].request,target.collections[1].item[0].request,target.history[0].tab.request,...Object.values(target.revisions).flat().map(entry=>entry.value.request)];
  for(const request of owners){assert.equal(request._minipost.beforeActions[0].moduleRef,id);assert.equal(request._minipost.beforeActions[1].requestRef,collection._mpId+':'+collection.item[0]._mpId);assert.equal(request._minipost.afterMode,'python');}
  assert.notEqual(id,'utility');assert.equal(source.tabs[0].request._minipost.beforeActions[0].moduleRef,'utility');
});

test('malformed inline hook data is rejected before import mutates existing work',()=>{
  for(const hooks of [{beforeMode:'ruby'},{beforeActions:{}},{afterActions:[{type:'unknown'}]}]){
    const source=fixture().workspace;source.tabs[0].request._minipost=hooks;
    const target=fixture().workspace,before=clone(target);assert.throws(()=>mergeWorkspace(target,source));assert.deepEqual(target,before);
  }
});

function callFixture(){
  const state=fixture();state.workspace.scripts=[
    {...newScript('Library',{kind:'module'}),id:'library',entryPoint:'defaultEntry',source:'module.exports={defaultEntry(){throw new Error("wrong entry");}, build(amount,enabled,note){console.log("build",amount);return {amount,enabled,note};}};'},
    {...newScript('Inspect',{kind:'function'}),id:'inspect',params:['value'],source:'return {zero:value.amount===0,disabled:value.enabled===false,nil:value.note===null};'}
  ];
  const relation={...newRelation('Scenario'),steps:[
    {...newRelationStep('script'),id:'build',scriptId:'library',inputFormat:'arguments',functionName:'build',arguments:[literal('0','number'),literal('false','boolean'),literal('','null')],resultVariable:'created'},
    {...newRelationStep('script'),id:'inspect-step',scriptId:'inspect',inputFormat:'arguments',arguments:[{source:'result',path:'',value:'',valueType:'text'}],resultVariable:'inspected'}
  ]};
  return {...state,relation};
}

test('relation calls use the selected public member, typed arguments and previous result without mutating the module default',async()=>{
  const {workspace,primary,relation}=callFixture(),before=clone(workspace.scripts);
  const runner=createScriptRelationRunner({script:executeScript});
  const out=await runner(relation,{workspace,primaryState:primary,captureFailure:true});
  assert.equal(out.result.status,'succeeded');assert.deepEqual(workspace.scripts,before);
  assert.deepEqual(JSON.parse(primary.get('created')),{amount:0,enabled:false,note:null});
  assert.deepEqual(JSON.parse(primary.get('inspected')),{zero:true,disabled:true,nil:true});
  const entry=out.result.entries[0];assert.equal(entry.functionName,'build');assert.equal(entry.scriptId,'library');
  assert.deepEqual(entry.input,[0,false,null]);assert.deepEqual(entry.result,{amount:0,enabled:false,note:null});assert.equal(entry.logs.length,1);
});

test('missing relation argument values fail at the responsible step without invoking it',async()=>{
  const {workspace,primary,relation}=callFixture();relation.steps[0].arguments[0]={source:'variables',path:'missing',valueType:'text'};
  const out=await createScriptRelationRunner({script:executeScript})(relation,{workspace,primaryState:primary,captureFailure:true});
  assert.equal(out.result.status,'failed');assert.match(out.result.entries[0].error,/引数 1/);assert.equal(out.result.entries.length,1);assert.equal(primary.get('created'),undefined);
});

test('a failed argument lookup clears the previous result when execution continues',async()=>{
  const {workspace,primary,relation}=callFixture();relation.stopOnError=false;
  relation.steps[1].arguments=[{source:'variables',path:'missing',valueType:'text'}];
  relation.steps.push({...newRelationStep('assert'),id:'stale-check',assertions:[{id:'stale',name:'No stale result',source:'result',path:'',operator:'missing',value:'',valueType:'text'}]});
  const out=await createScriptRelationRunner({script:executeScript})(relation,{workspace,primaryState:primary,captureFailure:true});
  assert.equal(out.result.status,'completed_with_errors');assert.equal(out.result.entries[1].status,'failed');assert.equal(out.result.entries[1].scriptId,'inspect');
  assert.equal(out.result.entries[2].assertions[0].passed,true);assert.equal(primary.get('inspected'),undefined);
});

test('import remaps captured result navigation references, including nested and historical runs',()=>{
  const source=fixture().workspace;source.scripts=[{...newScript('Utility'),id:'script',source:'return 1;'}];
  const run={id:'run',relationId:'flow',entries:[{stepId:'step',scriptId:'script',requestRef:{collectionId:'c',itemId:'http'},relationRun:{id:'child',relationId:'child-flow',entries:[{stepId:'child-step',requestRef:{draftId:'d'}}]}}]};
  source.relationRuns=[run];source.history=[{id:'history',tab:clone(source.tabs[0]),relation_run:clone(run)}];
  const target=fixture().workspace;target.scripts=[{...newScript('Unrelated'),id:'script'}];mergeWorkspace(target,source);
  for(const imported of [target.relationRuns[0],target.history[0].relation_run]){
    assert.equal(imported.entries[0].scriptId,target.scripts[1].id);assert.notEqual(imported.entries[0].scriptId,'script');
    assert.deepEqual(imported.entries[0].requestRef,{collectionId:target.collections[1]._mpId,itemId:target.collections[1].item[0]._mpId});
    assert.equal(imported.entries[0].relationRun.entries[0].requestRef.draftId,target.tabs[1].id);
  }
});

test('relation evidence bounds payloads while retaining actual execution results for later steps',async()=>{
  const {workspace,primary,relation}=callFixture();const large='x'.repeat(20000);
  relation.steps=[{...newRelationStep('script'),id:'large',scriptId:'inspect',inputFormat:'arguments',arguments:[literal(large)],resultVariable:'large'}];
  workspace.scripts[1].source='return value;';
  const out=await createScriptRelationRunner({script:executeScript})(relation,{workspace,primaryState:primary,captureFailure:true});
  const entry=out.result.entries[0];assert.equal(out.result.status,'succeeded');assert.equal(entry.inputOmitted,true);assert.equal(entry.resultOmitted,true);
  assert.equal(Object.hasOwn(entry,'input'),false);assert.equal(Object.hasOwn(entry,'result'),false);assert.equal(primary.get('large'),large);
});

test('relation callable arguments and selected member survive export, import and reference remapping',async()=>{
  const {workspace,relation}=callFixture();workspace.collections[0].item.push({_mpId:'flow',name:'Scenario',request:newRelationRequest('Scenario',relation)});
  const target=fixture().workspace;mergeWorkspace(target,readWorkspaceBundle(exportWorkspace(workspace)).workspace);
  const imported=target.collections[1].item.find(item=>item.name==='Scenario').request.relation;
  assert.equal(imported.steps[0].functionName,'build');assert.deepEqual(imported.steps[0].arguments,relation.steps[0].arguments);
  assert.notEqual(imported.steps[0].scriptId,'library');
  const out=await createScriptRelationRunner({script:executeScript})(imported,{workspace:target,primaryState:new PrimaryVariables(),captureFailure:true});assert.equal(out.result.status,'succeeded');
});
