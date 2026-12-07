import test from 'node:test';
import assert from 'node:assert/strict';
import {newRequest} from '../static/core.mjs';
import {newScript,validScripts,applyScriptWrites} from '../static/scripts.mjs';
import {newRelationRequest} from '../static/relation-requests.mjs';
import {newRelationStep,newStep} from '../static/relations.mjs';
import {exportWorkspace,readWorkspaceBundle,mergeWorkspace} from '../static/workspace-data.mjs';
import {createWorkspaceModel} from '../static/workspace-api.mjs';
import {visitNoCodeScripts} from '../static/no-code-references.mjs';
import {executeScript,scriptExecutorSource} from '../static/script-worker.mjs';
import {makeScriptContext} from '../static/script-host.mjs';
import {PrimaryVariables} from '../static/runtime.mjs';

const copy=value=>structuredClone(value);
const assertion=(id='status')=>({id,name:'Status',enabled:true,source:'response',path:'/status',operator:'eq',value:'200',valueType:'number'});
const assignment=(id='token')=>({id,key:id,source:'response',path:'/body/token',value:'',valueType:'text',missing:'error'});
const requestAction=(id,requestRef)=>({id,name:id,type:'request',enabled:true,requestRef,resultVariable:''});
const snapshot=script=>{const {id,...value}=copy(script);return value;};
function fixture(){
  const script={...newScript('No-code operations',{mode:'actions'}),id:'script',actions:[
    {id:'prepare',type:'set',enabled:true,name:'Prepare',target:'primary',key:'input',source:'literal',path:'',value:'false',valueType:'boolean'},
    requestAction('saved','c:http'),requestAction('draft','draft:d'),
    {id:'extract',type:'extract',enabled:true,name:'Extract',target:'primary',...assignment()},
    {id:'check',type:'assert',enabled:true,name:'Verify',assertions:[assertion()]},
    {id:'wait',type:'wait',enabled:false,name:'Wait',delayMs:10}
  ]};
  const dataset={enabled:true,columns:['expected','value'],rows:[
    {id:'row1',name:'Success',enabled:true,values:{expected:'200',value:'a'}},
    {id:'row2',name:'Unauthorized',enabled:false,values:{expected:'401',value:'b'}}
  ]};
  const flow=newRelationRequest('Scenario',{id:'flow-model',dataset,steps:[
    {...newRelationStep('set'),id:'prepare',assignments:[{...assignment('value'),source:'literal',path:'',value:'{{value}}'}]},
    {...newStep({collectionId:'c',itemId:'http'}),id:'send',expectedStatus:'{{expected}}',assertions:[assertion()]},
    {...newRelationStep('extract'),id:'extract',assignments:[assignment()]},
    {...newRelationStep('assert'),id:'assert',assertions:[assertion()]},
    {...newRelationStep('script'),id:'script-step',scriptId:'script'}
  ]});
  return {version:2,collections:[{_mpId:'c',info:{name:'Source'},item:[
    {_mpId:'folder',name:'Folder',item:[
      {_mpId:'http',name:'HTTP',request:{...newRequest(),url:'https://source.invalid/http',_minipost:{afterScriptId:'script'}},settings:{}},
      {_mpId:'other',name:'Other',request:{...newRequest(),url:'https://source.invalid/other'},settings:{}}]},
    {_mpId:'flow',name:'Scenario',request:flow,settings:{}}]}],
    environments:[{id:'env',name:'QA',values:[]}],environmentId:'env',globals:[],tabs:[{id:'d',name:'Draft',request:{...newRequest(),url:'https://source.invalid/draft'},settings:{}}],
    scripts:[script],scriptBindings:{},scriptData:{},relations:[],relationRuns:[],history:[],collapsed:[],
    revisions:{'script:script':[{id:'revision',at:'2026-12-07T00:00:00Z',value:snapshot(script)}]},
    settingHistory:{'script:script':[{at:'2026-12-07T00:00:00Z',before:snapshot(script),after:snapshot(script)}]}};
}

test('actions, datasets, assertions and retained versions round-trip through full JSON export and read',()=>{
  const source=fixture(),before=copy(source),bundle=exportWorkspace(source,{sidebar:320});
  const restored=readWorkspaceBundle(JSON.stringify(bundle)).workspace;
  assert.deepEqual(restored,source);assert.deepEqual(source,before);assert.equal(validScripts(restored.scripts),true);
  assert.equal(restored.scripts[0].actions[3].path,'/body/token');assert.equal(restored.collections[0].item[1].request.relation.dataset.rows[1].enabled,false);
});

test('malformed retained action versions are rejected by read and merge before touching live data',()=>{
  const corruptions=[
    value=>{value.actions={bad:true};},
    value=>{value.actions=[{id:'invalid',type:'execute-code',source:'return 1;'}];},
    value=>{value.mode='unknown';},
    value=>{value.mode='actions';delete value.actions;}
  ];
  for(const [archive,field]of [['revisions','value'],['settingHistory','before'],['settingHistory','after']]){
    for(const corrupt of corruptions){
      const source=fixture();corrupt(source[archive]['script:script'][0][field]);
      assert.equal(validScripts(source.scripts),true);
      assert.throws(()=>readWorkspaceBundle(exportWorkspace(source)),undefined,archive+'/'+field);
      const destination=fixture(),before=copy(destination);
      assert.throws(()=>mergeWorkspace(destination,source),undefined,archive+'/'+field);
      assert.deepEqual(destination,before);
    }
  }
});

test('merge remaps live and restorable request actions, relation references and hooks without changing originals',()=>{
  const source=fixture(),before=copy(source),destination=fixture(),existing=copy(destination);
  mergeWorkspace(destination,source);
  assert.deepEqual(source,before);
  const importedCollection=destination.collections[1],importedHttp=importedCollection.item[0].item[0],importedFlow=importedCollection.item[1].request.relation;
  const importedScript=destination.scripts[1],importedDraft=destination.tabs[1],savedRef=importedCollection._mpId+':'+importedHttp._mpId,draftRef='draft:'+importedDraft.id;
  assert.notEqual(importedScript.id,'script');assert.notEqual(importedCollection._mpId,'c');
  assert.equal(importedScript.actions[1].requestRef,savedRef);assert.equal(importedScript.actions[2].requestRef,draftRef);
  assert.equal(importedHttp.request._minipost.afterScriptId,importedScript.id);
  assert.equal(importedFlow.steps[1].collectionId,importedCollection._mpId);assert.equal(importedFlow.steps[1].itemId,importedHttp._mpId);
  assert.equal(importedFlow.steps[4].scriptId,importedScript.id);assert.deepEqual(importedFlow.dataset,source.collections[0].item[1].request.relation.dataset);
  const key='script:'+importedScript.id;
  for(const retained of [destination.revisions[key][0].value,destination.settingHistory[key][0].before,destination.settingHistory[key][0].after]){
    assert.equal(retained.actions[1].requestRef,savedRef);assert.equal(retained.actions[2].requestRef,draftRef);
    assert.deepEqual(retained.actions[4].assertions,[assertion()]);
  }
  assert.deepEqual(destination.collections[0],existing.collections[0]);assert.deepEqual(destination.scripts[0].actions,existing.scripts[0].actions);
  assert.deepEqual(destination.revisions['script:script'][0].value.actions,existing.revisions['script:script'][0].value.actions);
  assert.deepEqual(readWorkspaceBundle(exportWorkspace(destination)).workspace,JSON.parse(JSON.stringify(destination)));
});

test('unique request name, item ID and full path aliases bind to imported requests',()=>{
  const source=fixture(),script=source.scripts[0];script.actions=[
    requestAction('by-name','HTTP'),requestAction('by-id','http'),requestAction('by-path','Source / Folder / HTTP'),requestAction('draft-name','Draft')];
  source.revisions={};source.settingHistory={};
  const destination=fixture();mergeWorkspace(destination,source);
  const imported=destination.collections[1],requestRef=imported._mpId+':'+imported.item[0].item[0]._mpId;
  assert.deepEqual(destination.scripts[1].actions.map(value=>value.requestRef),[requestRef,requestRef,requestRef,'draft:'+destination.tabs[1].id]);
});

test('missing and ambiguous imported action targets cannot bind to existing requests with the same IDs or names',()=>{
  const source=fixture(),destination=fixture();
  source.collections[0].item[0].item=source.collections[0].item[0].item.filter(value=>value._mpId!=='http');source.tabs=[];
  source.scripts[0].actions=[requestAction('missing-canonical','c:http'),requestAction('missing-draft','draft:d'),requestAction('missing-name','HTTP'),
    requestAction('missing-id','http'),requestAction('ambiguous-name','Repeated')];
  source.collections[0].item[0].item.push(
    {_mpId:'one',name:'Repeated',request:newRequest()},{_mpId:'two',name:'Repeated',request:newRequest()});
  source.revisions['script:script'][0].value=snapshot(source.scripts[0]);
  source.settingHistory['script:script'][0]={before:snapshot(source.scripts[0]),after:snapshot(source.scripts[0])};
  mergeWorkspace(destination,source);
  const api=createWorkspaceModel(destination).api,imported=destination.scripts[1],key='script:'+imported.id;
  for(const saved of [imported,destination.revisions[key][0].value,destination.settingHistory[key][0].before,destination.settingHistory[key][0].after]){
    for(const action of saved.actions){
      assert.notEqual(action.requestRef,'c:http');assert.notEqual(action.requestRef,'draft:d');assert.notEqual(action.requestRef,'HTTP');
      assert.throws(()=>api.requests.get(action.requestRef),/見つか|ありません/,action.requestRef);
    }
  }
  assert.equal(api.requests.get('c:http').request.url,'https://source.invalid/http');assert.equal(api.requests.get('draft:d').name,'Draft');
});

test('script API creates, reads, updates and deletes new action and relation schemas atomically',()=>{
  const model=createWorkspaceModel(fixture()),api=model.api;
  const actions=[{id:'verify',type:'assert',enabled:true,assertions:[assertion()]},requestAction('send','c:http')];
  const created=api.scripts.create({name:'Generated actions',mode:'actions',source:'',actions});
  assert.deepEqual(api.scripts.get(created.id).actions,actions);
  assert.equal(api.scripts.set(created.id,'actions[0].assertions[0].value','201'),'201');
  assert.equal(api.scripts.update(created.id,{mode:'javascript'}).mode,'javascript');
  api.scripts.update(created.id,{mode:'actions'});
  const definition=copy(fixture().collections[0].item[1].request.relation);delete definition.id;definition.name='Generated scenario';definition.parent='c';
  const relation=api.relations.create(definition);assert.deepEqual(api.relations.get(relation.id).dataset,definition.dataset);
  api.relations.set(relation.id,'steps[1].expectedStatus','200,401');assert.equal(api.relations.get(relation.id).steps[1].expectedStatus,'200,401');
  api.relations.update(relation.id,{dataset:{...definition.dataset,enabled:false}});assert.equal(api.relations.get(relation.id).dataset.enabled,false);
  const read=api.relations.get(relation.id);read.steps[3].assertions[0].value='999';assert.equal(api.relations.get(relation.id).steps[3].assertions[0].value,'200');
  assert.equal(api.scripts.delete(created.id),true);assert.equal(api.relations.delete(relation.id),true);
  assert.throws(()=>api.scripts.get(created.id));assert.throws(()=>api.relations.get(relation.id));
});

test('invalid action, assertion and dataset edits roll back every accompanying field',()=>{
  const model=createWorkspaceModel(fixture()),api=model.api;
  const scriptPatches=[
    {mode:'unknown'},{actions:null},{actions:[{type:'send',id:'x'}]},
    {actions:[requestAction('same','c:http'),requestAction('same','draft:d')]},
    {actions:[{id:'verify',type:'assert',assertions:[{...assertion(),operator:'execute'}]}]},
    {actions:[{id:'set',type:'set',target:'request',key:'x',source:'literal',value:'x'}]},
    {actions:[{id:'wait',type:'wait',delayMs:-1}]},
    {actions:[{id:'send',type:'request',requestRef:{id:'c:http'}}]}
  ];
  for(const patch of scriptPatches){const before=api.workspace.read();assert.throws(()=>api.scripts.update('script',{name:'Must roll back',...patch}));assert.deepEqual(api.workspace.read(),before);}
  const relationPatches=[
    {dataset:{enabled:true,columns:[],rows:'bad'}},
    {dataset:{enabled:true,columns:[42],rows:[]}},
    {dataset:{enabled:true,columns:['x'],rows:[{id:'row',name:'Row',enabled:true,values:{x:42}}]}},
    {steps:[{id:'send',type:'request',expectedStatus:200}]},
    {steps:[{id:'verify',type:'assert',assertions:[{...assertion(),valueType:'script'}]}]},
    {steps:[{id:'extract',type:'extract',assignments:[{...assignment(),missing:'ignore'}]}]}
  ];
  for(const patch of relationPatches){const before=api.workspace.read();assert.throws(()=>api.relations.update('flow-model',{name:'Must roll back',...patch}));assert.deepEqual(api.workspace.read(),before);}
});

test('API collection moves repair request actions in current and restorable scripts',()=>{
  const model=createWorkspaceModel(fixture()),api=model.api;
  const target=api.collections.create({name:'Destination'});api.folders.move('c:folder',target.id);
  const expected=target.id+':http';
  const scripts=[];visitNoCodeScripts(model.state,value=>scripts.push(value));
  assert.equal(scripts.length,4);
  for(const script of scripts){assert.equal(script.actions[1].requestRef,expected);assert.equal(script.actions[2].requestRef,'draft:d');}
  assert.equal(api.relations.get('flow-model').steps[1].collectionId,target.id);
  assert.equal(api.requests.get(expected).name,'HTTP');
});

test('invalid cross-collection move rolls back action remapping and request ownership',()=>{
  const source=fixture();source.collections.push({_mpId:'target',info:{name:'Destination'},item:[]});
  source.revisions['request:target:http']=[{value:{name:'Collision',request:newRequest()}}];
  const model=createWorkspaceModel(source),before=model.api.workspace.read();
  assert.throws(()=>model.api.requests.move('c:http','target'),/同じID/);
  assert.deepEqual(model.api.workspace.read(),before);
});

test('serialized Worker can create the new schemas and commits only after successful script completion',async()=>{
  const workspace=fixture(),primary=new PrimaryVariables();
  const source="const script=minipost.scripts.create({name:'Created by Worker',source:'',mode:'actions',actions:[{id:'check',type:'assert',assertions:[{source:'response',path:'/status',operator:'eq',value:'200',valueType:'number'}]}]});"+
    "const flow=minipost.relations.create({parent:'c',name:'Created relation',dataset:{enabled:true,columns:['status'],rows:[{id:'r',name:'Row',enabled:true,values:{status:'200'}}]},steps:[{id:'assert',type:'assert',assertions:[{source:'primary',path:'status',operator:'eq',value:'200',valueType:'text'}]}]});"+
    "return {script:script.id,flow:flow.id};";
  const evaluate=Function(scriptExecutorSource()+';return executeScript;')();
  const before=copy(workspace),output=await evaluate(source,makeScriptContext(workspace,primary));
  assert.deepEqual(workspace,before);applyScriptWrites(workspace,primary,workspace.environments[0],output);
  assert.equal(workspace.scripts.find(value=>value.id===output.result.script).mode,'actions');
  assert.equal(createWorkspaceModel(workspace).api.relations.get(output.result.flow).dataset.rows[0].values.status,'200');
  const persisted=copy(workspace);
  await assert.rejects(executeScript(source.replace('return {script:script.id,flow:flow.id};',"throw new Error('stop');"),makeScriptContext(workspace,primary)),/stop/);
  assert.deepEqual(workspace,persisted);
});
