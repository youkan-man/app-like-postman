/** The clipboard lives in this window. Never export credentials to the OS clipboard. */
import {clone, findItem, uid, walkItems} from './core.mjs';
import {copyName, duplicateItem} from './editops.mjs';
import {planCollectionMove, moveCollectionItem} from './collection-move.mjs';
import {remapRequestRelationReferences, relationForRequest} from './relation-requests.mjs';
import {requestSettings} from './revisions.mjs';

const itemKey = (collectionId, itemId) => 'item:' + collectionId + ':' + itemId;
const referenceKey = ref => ref.draftId ? 'draft:' + ref.draftId : itemKey(ref.collectionId, ref.itemId);

// Traverse once in display order. A selected folder already includes its children.
export function treeSelection(workspace, ids) {
  const selected = new Set(ids), entries = [];
  for (const tab of workspace.tabs) {
    const id = 'draft:' + tab.id;
    if (selected.has(id)) entries.push({id, node:tab, list:workspace.tabs});
  }
  for (const collection of workspace.collections) {
    const collectionId = collection._mpId, id = 'collection:' + collectionId;
    if (selected.has(id)) {
      entries.push({id, node:collection, list:workspace.collections, collectionId});
      continue;
    }
    function visit(list) {
      for (const node of list) {
        const id = itemKey(collectionId, node._mpId);
        if (selected.has(id)) entries.push({id, node, list, collectionId, itemId:node._mpId});
        else if (node.item) visit(node.item);
      }
    }
    visit(collection.item);
  }
  for (const entry of [...workspace.history].reverse()) {
    const id = 'history:' + entry.id;
    if (selected.has(id)) entries.push({id, node:entry.tab});
  }
  return entries;
}

export function copyTree(workspace, ids, cut = false) {
  const entries = treeSelection(workspace, ids);
  if (!entries.length) throw new Error('コピーする項目を選択してください。');
  const collections = entries[0].id.startsWith('collection:');
  if (entries.some(entry => entry.id.startsWith('collection:') !== collections))
    throw new Error('コレクションとその中の項目は別々にコピーしてください。');
  if (cut && entries.some(entry => !entry.collectionId)) throw new Error('切り取りはコレクション内で使用できます。');
  return {cut, collections, entries:entries.map(({list, ...entry}) => cut ? entry : clone(entry))};
}

function destination(workspace, clipboard, target, duplicate) {
  const [kind, id, itemId] = target.split(':');
  if (clipboard.collections) {
    const anchor = workspace.collections.find(c => c._mpId === id);
    if (target && !anchor) throw new Error('コレクションの貼り付け先を選択してください。');
    return {list:workspace.collections, anchor, collection:anchor, names:workspace.collections.map(c => c.info.name)};
  }
  if (!target || kind === 'draft') {
    const anchor = workspace.tabs.find(tab => tab.id === id);
    if (clipboard.cut || clipboard.entries.some(entry => entry.node.item) || (target && !anchor))
      throw new Error('貼り付け先のコレクションかフォルダーを選択してください。');
    return {list:workspace.tabs, anchor, names:workspace.tabs.map(tab => tab.name), drafts:true};
  }
  const collection = workspace.collections.find(c => c._mpId === id);
  const location = itemId && findItem(collection, itemId);
  if (!collection || (itemId && !location)) throw new Error('貼り付け先が削除されています。');
  const parents = [collection, ...(location?.parents || [])];
  const inside = Array.isArray(location?.item.item) && !duplicate;
  if (inside) parents.push(location.item);
  const list = parents.at(-1).item;
  return {collection, list, anchor:inside ? null : location?.item, parents, names:list.map(node => node.name)};
}

function copiedNodes(clipboard, dest, duplicate) {
  const targets = new Map(), requests = [], names = new Set(dest.names);
  const copies = clipboard.entries.map(({node, collectionId, id}) => {
    let into = dest.collection?._mpId;
    const copy = duplicateItem(node, {onRekey(previous, next) {
      if (clipboard.collections && previous === collectionId) into = next._mpId;
      if (!next.request) return;
      const from = collectionId ? itemKey(collectionId, previous)
        : id.startsWith('history:') ? referenceKey(node.itemId ? node : {draftId:node.id}) : id;
      const to = dest.drafts ? {draftId:next._mpId} : {collectionId:into, itemId:next._mpId};
      targets.set(from, targets.has(from) ? null : to);
      requests.push(next);
    }});
    const title = clipboard.collections ? copy.info : copy;
    if (duplicate || names.has(title.name)) title.name = copyName(title.name, names);
    names.add(title.name);
    if (clipboard.collections) copy.info._postman_id = uid();
    else if (dest.drafts) {
      copy.id = copy._mpId; copy.dirty = true; copy.settings = requestSettings(copy.settings);
      delete copy._mpId; delete copy.itemId; delete copy.collectionId; delete copy.pendingFolderId;
    } else if (!collectionId) {
      delete copy.id; delete copy.itemId; delete copy.collectionId; delete copy.pendingFolderId; delete copy.dirty;
    }
    if (copy.request) relationForRequest(copy.request, copy.name);
    return copy;
  });
  // Scope by collection AND item. Never rewrite an outside target with a matching item ID.
  remapRequestRelationReferences({tabs:requests}, ref => {
    const target = targets.get(referenceKey(ref));
    if (!target) return;
    delete ref.draftId;
    Object.assign(ref, {collectionId:'', itemId:''}, target);
  });
  dest.list.splice(dest.anchor ? dest.list.indexOf(dest.anchor) + 1 : dest.list.length, 0, ...copies);
  return copies;
}

function moveNodes(workspace, clipboard, dest, options) {
  const {collection, anchor, parents} = dest;
  if (!collection) throw new Error('移動先の項目を選択してください。');
  const current = treeSelection(workspace, clipboard.entries.map(entry => entry.id));
  if (current.length !== clipboard.entries.length || current.some((entry,i) => entry.node !== clipboard.entries[i].node))
    throw new Error('切り取り元が変更されました。もう一度選択してください。');
  const seen = new Set();
  const folderId = parents?.length > 1 ? parents.at(-1)._mpId : undefined;
  const intents = current.map(({collectionId,itemId,node}) => {
    if (node === anchor) throw new Error('切り取り元は貼り付け先にできません。');
    const intent = {collectionId, itemId, targetCollectionId:collection._mpId,
      targetId:clipboard.collections ? undefined : anchor?._mpId || folderId,
      position:anchor ? 'after' : 'inside'};
    const plan = planCollectionMove(workspace, intent);
    for (const child of plan.nodes) {
      if (seen.has(child._mpId)) throw new Error('移動する項目のIDが重複しています。');
      seen.add(child._mpId);
    }
    return intent;
  });
  // Validate the entire batch before moving anything. Insert after a fixed anchor in reverse.
  for (const intent of anchor ? intents.reverse() : intents) moveCollectionItem(workspace, intent, options);
  return current.map(entry => entry.node);
}

export function pasteTree(workspace, clipboard, target = '', options = {}) {
  const dest = destination(workspace, clipboard, target, options.duplicate);
  if (dest.parents) {
    const checkDepth = (node, parents) => {
      if (node.item && dest.parents.length + parents.length > 40) throw new Error('フォルダーの階層は40段までです。');
    };
    walkItems(clipboard.entries.map(entry => entry.node), checkDepth);
  }
  const nodes = clipboard.cut ? moveNodes(workspace, clipboard, dest, options)
    : copiedNodes(clipboard, dest, options.duplicate);
  if (dest.parents) {
    const reveal = new Set(dest.parents.map(node => node._mpId));
    workspace.collapsed = (workspace.collapsed || []).filter(id => !reveal.has(id));
  }
  return nodes.map(node => clipboard.collections ? 'collection:' + node._mpId
    : dest.drafts ? 'draft:' + node.id : itemKey(dest.collection._mpId, node._mpId));
}
