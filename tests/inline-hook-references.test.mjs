import test from 'node:test';
import assert from 'node:assert/strict';
import {clone,newRequest} from '../static/core.mjs';
import {newScript} from '../static/scripts.mjs';
import {exportWorkspace,readWorkspaceBundle,mergeWorkspace} from '../static/workspace-data.mjs';
import {moveCollectionItem} from '../static/collection-move.mjs';
import {promoteDraftRequestReferences} from '../static/relation-requests.mjs';

function workspace(){
  return {version:2,collections:[{_mpId:'source',info:{name:'Source'},item:[{_mpId:'http',name:'HTTP',request:newRequest()}]},
    {_mpId:'target',info:{name:'Target'},item:[]}],tabs:[],environments:[],globals:[],history:[],relations:[],relationRuns:[],
    scripts:[],scriptBindings:{},scriptData:{},revisions:{},settingHistory:{}};
}

test('invalid inline hooks in raw and wrapped archived requests are rejected before either import path changes data',()=>{
  for(const archive of ['revisions','settingHistory'])for(const wrapped of [false,true])for(const hooks of [
    {beforeMode:'ruby'}, {beforeActions:{not:'an array'}}, {afterMode:'actions',afterActions:[{type:'call',moduleRef:'x',functionName:'',arguments:{}}]}
  ]){
    const source=workspace(),request={...newRequest(),_minipost:hooks};
    const value=wrapped?{name:'Retained',request}:request;
    source[archive]['draft:retained']=[archive==='revisions'?{value}:{before:clone(value),after:clone(value)}];
    assert.throws(()=>readWorkspaceBundle(exportWorkspace(source)),/構造/);
    const target=workspace(),before=clone(target);
    assert.throws(()=>mergeWorkspace(target,source),/変更履歴/);
    assert.deepEqual(target,before);
  }
});

test('valid incomplete inline hook drafts remain restorable',()=>{
  const source=workspace(),request={...newRequest(),_minipost:{beforeMode:'actions',beforeActions:[
    {type:'call',moduleRef:'',functionName:'',arguments:[],resultVariable:''}
  ]}};
  source.revisions['draft:retained']=[{value:{name:'Retained',request}}];
  source.settingHistory['draft:retained']=[{before:clone(request),after:clone(request)}];
  assert.deepEqual(readWorkspaceBundle(exportWorkspace(source)).workspace,source);
});

test('additional import repairs raw historical inline call and request references without rewriting argument values',()=>{
  const source=workspace();
  source.scripts=[{...newScript('Utility',{kind:'function'}),id:'utility',params:['reference'],source:'return reference;'}];
  source.scriptBindings.scope={Utility:'utility'};
  const request={...newRequest(),_minipost:{scriptBindingId:'scope',beforeMode:'actions',beforeActions:[
    {type:'call',moduleRef:'Utility',functionName:'',arguments:[{source:'literal',value:'utility',valueType:'text',path:''}]},
    {type:'request',requestRef:'source:http',resultVariable:''}
  ]}};
  source.settingHistory['draft:retained']=[{before:clone(request),after:clone(request)}];
  source.revisions['draft:retained']=[{value:clone(request)}];
  const target=workspace();target.scripts=[{...newScript('Utility',{kind:'function'}),id:'utility',params:[],source:'return "unrelated";'}];
  mergeWorkspace(target,source);
  const importedFunction=target.scripts[1],importedCollection=target.collections[2];
  const snapshots=[...Object.values(target.settingHistory).flatMap(values=>values.flatMap(value=>[value.before,value.after])),
    ...Object.values(target.revisions).flatMap(values=>values.map(value=>value.value))];
  assert.equal(snapshots.length,3);
  for(const snapshot of snapshots){
    const actions=snapshot._minipost.beforeActions;
    assert.equal(actions[0].moduleRef,importedFunction.id);assert.notEqual(actions[0].moduleRef,'utility');
    assert.equal(actions[1].requestRef,importedCollection._mpId+':'+importedCollection.item[0]._mpId);
    assert.equal(actions[0].arguments[0].value,'utility');
  }
  assert.equal(source.settingHistory['draft:retained'][0].before._minipost.beforeActions[0].moduleRef,'Utility');
});

function evidence(reference){
  return {stepId:'step',type:'request',requestRef:clone(reference),scriptId:'utility',
    input:clone(reference),result:{requestRef:clone(reference)},logs:[{level:'log',message:JSON.stringify(reference)}],
    assertions:[{passed:true,expected:clone(reference),actual:clone(reference)}]};
}

test('moving a request repairs current and nested historical result navigation, preserving actual evidence',()=>{
  const state=workspace(),first=evidence({collectionId:'source',itemId:'http'}),nested=evidence({collectionId:'source',itemId:'http'}),
    unrelated=evidence({collectionId:'source',itemId:'other'});
  state.relationRuns=[{id:'run',entries:[first,{relationRun:{id:'nested',entries:[nested,unrelated]}}]}];
  state.history=[{relation_run:clone(state.relationRuns[0])}];
  const original=clone(first),historical=state.history[0].relation_run.entries[0];
  moveCollectionItem(state,{collectionId:'source',itemId:'http',targetCollectionId:'target'});
  for(const entry of [first,nested,historical,state.history[0].relation_run.entries[1].relationRun.entries[0]]){
    assert.deepEqual(entry.requestRef,{collectionId:'target',itemId:'http'});
    for(const key of ['input','result','logs','assertions','scriptId'])assert.deepEqual(entry[key],original[key]);
  }
  assert.deepEqual(unrelated.requestRef,{collectionId:'source',itemId:'other'});
});

test('saving a draft repairs source navigation in nested run history and leaves captured values unchanged',()=>{
  const state=workspace(),entry=evidence({draftId:'temporary'}),original=clone(entry);
  state.relationRuns=[{id:'run',entries:[{relationRun:{id:'child',entries:[entry]}}]}];
  state.history=[{tab:{id:'temporary',name:'Draft',request:newRequest()},relation_run:clone(state.relationRuns[0])}];
  promoteDraftRequestReferences(state,'temporary',{collectionId:'target',itemId:'saved'});
  for(const value of [entry,state.history[0].relation_run.entries[0].relationRun.entries[0]]){
    assert.deepEqual(value.requestRef,{collectionId:'target',itemId:'saved'});
    for(const key of ['input','result','logs','assertions','scriptId'])assert.deepEqual(value[key],original[key]);
  }
  assert.equal(state.history[0].tab.collectionId,'target');assert.equal(state.history[0].tab.itemId,'saved');
});
