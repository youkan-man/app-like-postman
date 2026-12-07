import test from 'node:test';
import assert from 'node:assert/strict';
import {newRequest} from '../static/core.mjs';
import {visitNoCodeScripts,remapNoCodeRequestReferences} from '../static/no-code-references.mjs';
import {moveCollectionItem} from '../static/collection-move.mjs';
import {promoteDraftRequestReferences} from '../static/relation-requests.mjs';

const script=(id,reference,extra={})=>({id,name:id,source:'return "c:http";',mode:'actions',actions:[{id:'send',type:'request',requestRef:reference,enabled:false}],...extra});

test('script traversal includes every restorable version exactly once and ignores other histories',()=>{
  const live=script('live','c:http'),old=script('old','c:http'),before=script('before','c:http'),after=script('after','c:http');
  const workspace={scripts:[live],revisions:{'script:live':[{value:old},{value:live}],'request:c:http':[{value:script('wrong','c:http')}]},
    settingHistory:{'script:live':[{before,after},{before:old}]}};
  const seen=[];visitNoCodeScripts(workspace,value=>seen.push(value));
  assert.deepEqual(seen,[live,old,before,after]);
});

test('canonical actions remap without touching named lookups, other actions, or JavaScript source',()=>{
  const live=script('live','c:http',{mode:'javascript'});live.actions.push(
    {type:'request',requestRef:'HTTP by name'},
    {type:'request',requestRef:'A:B'},
    {type:'request',requestRef:'external:http'},
    {type:'request',requestRef:'draft:temporary'},
    {type:'requestEdit',requestRef:'c:http'},
    {type:'request',requestRef:'c:http:extra'});
  const workspace={scripts:[live]};
  remapNoCodeRequestReferences(workspace,reference=>{
    if(reference.collectionId==='c')reference.collectionId='destination';
    if(reference.draftId==='temporary'){delete reference.draftId;reference.collectionId='saved';reference.itemId='saved-item';}
  });
  assert.deepEqual(live.actions.map(action=>action.requestRef),['destination:http','HTTP by name','A:B','external:http','saved:saved-item','c:http','c:http:extra']);
  assert.equal(live.source,'return "c:http";');assert.equal(live.actions[0].enabled,false);assert.equal(live.mode,'javascript');
});

test('collection moves repair live actions and their revisions and leave unrelated references alone',()=>{
  const live=script('live','c:http'),previous=script('previous','c:http'),before=script('before','c:http'),after=script('after','c:http');
  const unrelated=script('unrelated','c:other');
  const workspace={collections:[{_mpId:'c',info:{name:'Source'},item:[{_mpId:'http',name:'HTTP',request:newRequest()},{_mpId:'other',name:'Other',request:newRequest()}]},
    {_mpId:'target',info:{name:'Target'},item:[]}],scripts:[live,unrelated],revisions:{'script:live':[{value:previous}]},
    settingHistory:{'script:live':[{before,after}]},tabs:[],history:[]};
  moveCollectionItem(workspace,{collectionId:'c',itemId:'http',targetCollectionId:'target'});
  for(const value of [live,previous,before,after])assert.equal(value.actions[0].requestRef,'target:http');
  assert.equal(unrelated.actions[0].requestRef,'c:other');
  assert.equal(workspace.collections[1].item[0]._mpId,'http');
});

test('saving a draft repairs no-code actions in both current and restorable scripts',()=>{
  const live=script('live','draft:temporary'),old=script('old','draft:temporary'),before=script('before','draft:temporary'),after=script('after','draft:temporary');
  const workspace={collections:[],tabs:[],scripts:[live],revisions:{'script:live':[{value:old}]},settingHistory:{'script:live':[{before,after}]},history:[]};
  promoteDraftRequestReferences(workspace,'temporary',{collectionId:'c',itemId:'saved'});
  for(const value of [live,old,before,after])assert.equal(value.actions[0].requestRef,'c:saved');
});
