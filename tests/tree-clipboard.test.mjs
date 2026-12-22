import test from 'node:test';
import assert from 'node:assert/strict';
import {copyTree, pasteTree} from '../static/tree-clipboard.mjs';
import {newRelationRequest} from '../static/relation-requests.mjs';
import {newStep} from '../static/relations.mjs';

function fixture() {
  const http = {_mpId:'http',name:'Download',request:{method:'GET',url:'{{host}}/file'}};
  const flow = {_mpId:'flow',name:'Check',request:newRelationRequest('Check')};
  const ref = {collectionId:'src',itemId:'http'};
  const first = newStep(ref), second = newStep({collectionId:'other',itemId:'http'});
  first.onTrue = second.id; flow.request.relation.steps.push(first,second);
  flow.request._minipost = {beforeActions:[{type:'request',requestRef:'src:http'}]};
  const folder = {_mpId:'folder', name:'Folder', item:[http,flow]};
  const src = {_mpId:'src',info:{name:'Source'},item:[folder]};
  const dst = {_mpId:'dst',info:{name:'Destination'},item:[{_mpId:'root',name:'Root',item:[]}]};
  const workspace = {tabs:[],history:[],collections:[src,dst],collapsed:['dst','root']};
  return {workspace,src,dst,folder,flow,http};
}
const ids = ['item:src:flow','item:src:http'];

test('copy retains display order and snapshot values, remapping only internal references on each paste',()=>{
  const {workspace,http,flow,dst} = fixture();
  const data=copyTree(workspace,ids);
  http.request.url='changed';
  const [first,second]=pasteTree(workspace,data,'item:dst:root');
  const [a,b]=dst.item[0].item;
  assert.deepEqual([first,second],['item:dst:'+a._mpId,'item:dst:'+b._mpId]);
  assert.equal(a.request.url,'{{host}}/file');
  assert.deepEqual(workspace.collapsed,[]);
  const [internal,external]=b.request.relation.steps;
  assert.equal(internal.collectionId,'dst');assert.equal(internal.itemId,a._mpId);
  assert.equal(internal.onTrue,external.id);
  assert.equal(external.collectionId,'other');assert.equal(external.itemId,'http');
  assert.notEqual(b.request.relation.id,flow.request.relation.id);
  assert.notEqual(internal.id,flow.request.relation.steps[0].id);
  assert.equal(b.request._minipost.beforeActions[0].requestRef,'dst:'+a._mpId);
  pasteTree(workspace,data,first);
  const [original,a2,b2,tail]=dst.item[0].item;
  assert.equal(original,a);assert.equal(tail,b);
  assert.notEqual(a2._mpId,a._mpId);assert.equal(a2.name,'Download copy');
  assert.equal(b2.request.relation.steps[0].itemId,a2._mpId);
});

test('parent and descendants copy only once and keep independent collection identities',()=>{
  const {workspace,src}=fixture();
  const data=copyTree(workspace,[...ids,'item:src:folder','collection:src']);
  pasteTree(workspace,data,'collection:src');
  const copy=workspace.collections[1];
  assert.notEqual(copy._mpId,src._mpId);
  assert.ok(copy.info._postman_id);
  assert.equal(copy.item.length,1);
  const [a,b]=copy.item[0].item;
  assert.equal(b.request.relation.steps[0].collectionId,copy._mpId);
  assert.equal(b.request.relation.steps[0].itemId,a._mpId);
});

test('pasting drafts and history as saved requests never alters the source or shares relation IDs',()=>{
  const {workspace,flow,dst}=fixture();
  const tab={id:'example',name:'Draft',request:flow.request,dirty:true};
  tab.request.relation.steps=[newStep({draftId:'example'})];
  workspace.tabs.push(tab);workspace.history.push({id:'previous',tab});
  for(const id of ['draft:example','history:previous']){
    pasteTree(workspace,copyTree(workspace,[id]),'collection:dst');
    const pasted=dst.item.at(-1), step=pasted.request.relation.steps[0];
    assert.equal(step.collectionId,'dst');assert.equal(step.itemId,pasted._mpId);
    assert.equal(step.draftId,undefined);assert.equal(pasted.dirty,undefined);
    assert.equal(tab.request.relation.steps[0].draftId,'example');
  }
  const saved=copyTree(workspace,['item:dst:'+dst.item[1]._mpId]);
  pasteTree(workspace,saved,'draft:example');
  const draft=workspace.tabs[1];
  assert.equal(draft.request.relation.steps[0].draftId,draft.id);
  assert.equal(draft.itemId,undefined);assert.equal(draft.collectionId,undefined);
});

test('cut defers removal, guards descendants and stale sources, and moves live values with their revisions',()=>{
  const {workspace,src,dst,folder,http,flow}=fixture();
  workspace.revisions={'request:src:http':[{id:'rev'}]};
  workspace.activeRequest={collectionId:'src',itemId:'http'};
  const cut=copyTree(workspace,['item:src:folder',...ids],true);
  assert.throws(()=>pasteTree(workspace,cut,'item:src:http'),/配下/);
  assert.equal(src.item[0],folder);
  http.name='Edited';
  pasteTree(workspace,cut,'item:dst:root');
  assert.equal(src.item.length,0);assert.equal(dst.item[0].item[0],folder);
  assert.equal(http.name,'Edited');assert.equal(flow.request.relation.steps[0].collectionId,'dst');
  assert.equal(workspace.activeRequest.collectionId,'dst');
  assert.deepEqual(workspace.revisions,{'request:dst:http':[{id:'rev'}]});
  assert.throws(()=>pasteTree(workspace,cut,'collection:dst'),/切り取り元/);
});

test('move validates all inputs before editing and retains display order after a shared anchor',()=>{
  const {workspace,folder,dst,http,flow}=fixture();
  const data=copyTree(workspace,ids,true);
  dst.item.push({_mpId:'after',name:'Anchor',request:{method:'GET',url:''}});
  workspace.revisions={'request:dst:flow':[]};
  assert.throws(()=>pasteTree(workspace,data,'item:dst:after'),/変更履歴/);
  assert.deepEqual(folder.item,[http,flow]);
  delete workspace.revisions;
  pasteTree(workspace,data,'item:dst:after');
  assert.deepEqual(dst.item.slice(2),[http,flow]);
  assert.equal(folder.item.length,0);
});

test('an open request editor follows moved targets in its inline action hooks',()=>{
  const {workspace,flow}=fixture();
  const editor={request:structuredClone(flow.request)};
  pasteTree(workspace,copyTree(workspace,['item:src:http'],true),'collection:dst',{editors:[editor]});
  assert.equal(editor.request._minipost.beforeActions[0].requestRef,'dst:http');
  assert.equal(editor.request.relation.steps[0].collectionId,'dst');
});
