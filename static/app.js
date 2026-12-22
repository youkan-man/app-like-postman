import {SCHEMA, clone, uid, rows, enabled, urlParts, displayUrl, setUrlText, setQuery, newRequest, normalizeRequest, requestType, isRelationRequest, walkItems, findItem, importPostman, exportCollection, contextFor, compileRequest} from './core.mjs';
import {initWorkbench, bindRowKeys, bindTabStrip, bindItemMenu, openItemMenu, closeItemMenu, openSurface, bindSurface} from './workbench.mjs';
import {exportWorkspace, isWorkspaceBundle, readWorkspaceBundle, mergeWorkspace} from './workspace-data.mjs';
import {MAX_WORKSPACE_BYTES} from './workspace-codec.mjs';
import {prepareWorkspaceUpload, WORKSPACE_ACCEPT} from './workspace-transfer.mjs';
import {sendThroughProxy} from './transport.mjs';
import {RevisionStore, requestKey, requestSettings, settingsIndex} from './revisions.mjs';
import {copyName, duplicateItem, duplicateCollection, duplicateEnvironment, snapshotSettings, applySettings} from './editops.mjs';
import {createCodeEditor} from './code-editor.mjs';
import {initStudio} from './studio.mjs';
import {WorkspaceStorage} from './storage.mjs';
import {RequestFiles} from './request-files.mjs';
import {confirmAction} from './confirm-dialog.mjs';
import {moveCollectionItem} from './collection-move.mjs';
import {bindCollectionDrag} from './collection-drag.mjs';
import {bindUrlMenu} from './url-menu.mjs';
import {TransferProgress, createTransferView, paintTransferView} from './transfer-progress.mjs';
import {bindVariableHover} from './variable-hover.mjs';
import {historyEntry, historyUrl, sentRequests, createHistoryView, relationStatusLabel, isRelationHistory} from './sent-history.mjs';
import {ensureRelationRequests, relationForRequest, duplicateRequest} from './relation-requests.mjs';
import {RequestSession} from './request-session.mjs';
import {copyTree, pasteTree, treeSelection} from './tree-clipboard.mjs';
import {bindListSelection} from './list-selection.mjs';
import {ensureScripts} from './scripts.mjs';
import {ensureRibbons} from './ribbons.mjs';
import {createAssertionResults} from './no-code-editor.mjs';
import {relationRunJson,relationRunJUnit,relationRunHTML} from './test-report.mjs';
import {createResponsePreview} from './response-preview.mjs';

const $ = id => document.getElementById(id);
let workbench, studio, historyView, listSelection, selectedHistoryEntry = null;
const storage = new WorkspaceStorage();
const freshTab = () => ({id: uid(), name: 'Untitled request', request: newRequest(), settings: {verify_tls: false, follow_redirects: true, timeout_ms: 30000}, dirty: false});
const initial = () => ({version: 2, collections: [], environments: [], globals: [], tabs: [], activeId: '', environmentId: '', history: [], collapsed: [], theme: 'light'});
let workspace;
let recoveryMessage = '';
let migratedRelations = false;
$('saveState').textContent = 'ローカルデータを読込中…';
try {
  workspace = await storage.load(saved => {
    readWorkspaceBundle({kind: 'minipost.workspace', version: 1, workspace: saved});
  }) || initial();
  migratedRelations = Boolean(workspace.relations?.length);
  ensureRelationRequests(workspace);
  if (!workspace.tabs.some(t => t.id === workspace.activeId)) workspace.activeId = workspace.tabs[0]?.id || '';
} catch (error) {
  migratedRelations = false;
  workspace = initial(); recoveryMessage = `保存データを読み込めませんでした。元データは上書きせず保持しています。${error.message}`;
}
for (const draft of workspace.tabs) draft.settings = requestSettings(draft.settings);
workspace.relationRuns ||= [];
ensureScripts(workspace);
ensureRibbons(workspace);
let revisionStore = new RevisionStore(workspace);
const requestSession = new RequestSession(workspace, freshTab);
const responses = new Map(), requests = new Map(), selectedFiles = new RequestFiles();
const responsePresentationApplied = new WeakSet();
let responsePreview = null;
const transfers = new TransferProgress(id => {if (active().id === id) paintTransferView($('transferProgress'), transfers.get(id));});
const navigationKey = 'minipost.navigation.v1';
const editorPageKey = 'minipost.editor.page.v1';
function normalizeNavigation(value) {
  const allowed = {
    editor: ['all','params','headers','authorization','body','settings','scripts'],
    sidebar: ['collections','environments','history','scripts','ribbons'],
    response: ['pretty','raw','headers','cookies','preview','tests']
  };
  return Object.fromEntries(Object.entries(allowed).map(([key, values]) => [key, values.includes(value?.[key]) ? value[key] : values[0]]));
}
let navigation = normalizeNavigation(null);
try {navigation = normalizeNavigation(JSON.parse(storage.getItem(navigationKey)) ?? {editor:storage.getItem(editorPageKey)});} catch {}
let pane = 'params', side = navigation.sidebar, responseView = navigation.response, selectedCollectionId = '', modalAction = null;
const sidebarSearch = {collections:'', environments:'', history:'', scripts:'', ribbons:''};
const sidebarScroll = {collections:0, environments:0, history:0, scripts:0, ribbons:0};
function saveNavigation() {
  try {storage.setItem(navigationKey, JSON.stringify({editor:editorPage, sidebar:side, response:responseView}));}
  catch {toast('表示状態を保存できません。入力内容は維持しています。');}
}
function selectPageTab(id, attribute, value, panelId) {
  for (const tab of $(id).querySelectorAll('button[role=tab]')) {
    const selected = tab.getAttribute(attribute) === value;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    if (selected) {$(panelId).setAttribute('aria-labelledby', tab.id);}
  }
  $(panelId).setAttribute('role', 'tabpanel');
}
let saveTimer, toastTimer, responseSearchTimer;
let localChangeGeneration = 0, saveSequence = 0, importInProgress = false;
let settingsDrawer = null, settingsClipboard = null, rowClipboard = null;
let saveStatus = 'ローカルに保存済み';
const active = () => requestSession.active;
const describe = value => typeof value === 'string' ? value : value?.content || '';
const element = (tag, className, text) => {const e = document.createElement(tag); if (className) e.className = className; if (text != null) e.textContent = text; return e;};
function button(text, fn, className = 'button') {const e = element('button', className, text); e.type = 'button'; e.onclick = fn; return e;}
function requestBadge(request) {
  const relation = isRelationRequest(request), label = relation ? 'リレーション' : request.method || 'GET';
  return element('span', `method-label method-${relation ? 'relation' : label}`, label);
}
function input(value, placeholder, change, type = 'text') {const e = element('input'); e.type = type; e.value = value ?? ''; e.placeholder = placeholder; e.setAttribute('aria-label', placeholder); e.spellcheck = false; e.oninput = () => change(e.value); return e;}
function select(options, value, change) {const e = element('select'); for (const [v, label] of options) {const o = element('option', '', label); o.value = v; e.append(o);} e.value = value; e.onchange = () => change(e.value); return e;}
function field(label, control) {const e = element('div', 'form-field'); control.id ||= uid(); const text = element('label', '', label); text.htmlFor = control.id; e.append(text, control); return e;}
function toast(message) {$('toast').textContent = message; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 6500);}
function setSaveStatus(message, failed = false) {
  saveStatus = message; $('saveState').textContent = message;
  const status = $('drawerSaveState');
  if (status) {status.textContent = message.replace('ローカルに', ''); status.title = message; status.classList.toggle('save-error', failed);}
}
function persist(now = false) {
  if (importInProgress) return Promise.resolve(false);
  studio?.refreshRibbon();
  localChangeGeneration += 1;
  const sequence = ++saveSequence;
  const sync = $('serverSaveState');
  if (sync?.classList.contains('saved')) {
    sync.classList.remove('saved');
    sync.textContent = 'サーバーには未反映';
  }
  clearTimeout(saveTimer); setSaveStatus('保存中…');
  const save = () => {
    let operation;
    try {revisionStore.capture(); operation = storage.save(workspace);}
    catch (error) {operation = Promise.reject(error);}
    return operation.then(() => {
      if (sequence === saveSequence && !importInProgress) setSaveStatus('ローカルに保存済み');
      return true;
    }, error => {
      if (sequence === saveSequence && !importInProgress) {
        setSaveStatus('保存できません。エクスポートしてください。', true);
        toast('ブラウザに保存できません。編集中の値は維持しています。全体エクスポートまたはサーバーへ保存してください。 ' + error.message);
      }
      return false;
    });
  };
  if (now) return save();
  saveTimer = setTimeout(save, 220);
}
// Saved requests are updated in the browser collection automatically. Server writes remain opt-in.
function touchTab(tab) {
  if (isRelationRequest(tab.request)) relationForRequest(tab.request, tab.name);
  if (requestSession.isBlank(tab)) requestSession.addDraft(tab);
  const collection = workspace.collections.find(c => c._mpId === tab.collectionId);
  const item = findItem(collection, tab.itemId)?.item;
  if (item?.request) {
    item.name = tab.name; item.request = clone(tab.request); item.settings = clone(tab.settings);
    tab.dirty = false;
  } else tab.dirty = true;
  if (item?.request || !requestSession.isTemporary(tab)) persist();
  if (active().id === tab.id) {renderSelection(); updateCounts();} renderSidebar();
}
function touch() {touchTab(active());}
function download(name, content, type = 'application/json') {
  const blob = content instanceof Blob ? content : new Blob([content], {type});
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function exportFile(name, value) {download(name, JSON.stringify(value, null, 2));}
function closeModal() {if (settingsDrawer) persist(true); closeItemMenu(false); $('modal').close(); modalAction = null; settingsDrawer = null;}
function showModal(title, content, action, submit = '保存', kind = 'dialog') {
  if (settingsDrawer) persist(true);
  settingsDrawer = null; $('cancelModal').textContent = 'キャンセル';
  delete $('modal').dataset.settingsKind; delete $('modal').dataset.settingsId;
  $('modalTools')?.replaceChildren();
  $('modalTitle').textContent = title; $('modalBody').replaceChildren(content);
  $('modalSubmit').textContent = submit; $('modalSubmit').hidden = !action;
  $('modalSubmit').disabled = false; $('modalMessage').textContent = ''; modalAction = action;
  workbench?.closeNavigation(); openSurface(kind);
}
$('modalForm').onsubmit = async event => {
  event.preventDefault(); if (!modalAction) return;
  const action = modalAction; $('modalSubmit').disabled = true;
  try {await action();} catch (error) {$('modalMessage').textContent = error.message;}
  finally {$('modalSubmit').disabled = false;}
};
$('closeModal').onclick = $('cancelModal').onclick = closeModal;
$('modal').addEventListener('cancel', () => {if (settingsDrawer) persist(true); closeItemMenu(false); modalAction = null;});
$('modal').addEventListener('close', () => {if (!$('modal').open) {if (settingsDrawer) persist(true); closeItemMenu(false); settingsDrawer = null; modalAction = null;}});
window.addEventListener('pagehide', () => persist(true));
document.addEventListener('visibilitychange', () => {if (document.visibilityState === 'hidden') persist(true);});

function chooseEnvironment(id, open = false) {
  persist(true);
  const environment = workspace.environments.find(e => e.id === id);
  workspace.environmentId = environment?.id || '';
  persist(); renderEnvironments(); renderSidebar(); updateCounts();
  studio?.environmentChosen(workspace.environmentId);
  if (open || (settingsDrawer?.kind === 'environment' && $('modal').open)) {
    const focused = document.activeElement;
    if (environment) editEnvironment(environment); else emptyEnvironmentDrawer();
    if (!open && focused?.isConnected && !$('modal').contains(focused)) focused.focus();
  }
}
function showSettings(title, box, descriptor) {
  showModal(title, box, null, '保存', 'drawer'); settingsDrawer = descriptor;
  $('modal').dataset.settingsKind = descriptor.kind; $('modal').dataset.settingsId = descriptor.id || '';
  $('cancelModal').textContent = '閉じる';
  const status = element('span', 'drawer-save-state', saveStatus.replace('ローカルに', '')); status.title = saveStatus;
  status.id = 'drawerSaveState'; status.setAttribute('role', 'status'); status.classList.toggle('save-error', saveStatus.startsWith('保存できません'));
  $('modalTools').append(status);
}
function settingsChanged(rename = false) {persist(); if (rename) {renderEnvironments(); renderSidebar();} updateCounts();}
function refreshSettingsDrawer() {
  const descriptor = settingsDrawer;
  if (!descriptor || !$('modal').open) return;
  if (descriptor.kind === 'environment') {
    const env = workspace.environments.find(e => e.id === workspace.environmentId);
    if (env) editEnvironment(env); else emptyEnvironmentDrawer();
  } else if (descriptor.kind === 'globals') editEnvironment(null, true);
  else {
    const collection = workspace.collections.find(c => c._mpId === descriptor.collectionId);
    const folder = descriptor.kind === 'folder' ? findItem(collection, descriptor.id)?.item : null;
    if (collection && (descriptor.kind !== 'folder' || folder)) editCollection(collection, folder); else closeModal();
  }
}
function emptyEnvironmentDrawer() {studio.environmentChosen(''); chooseSidebar('environments');}
function copyConfiguration(owner, kind) {settingsClipboard = snapshotSettings(owner, kind); toast('設定をコピーしました。');}
function pasteConfiguration(owner, kind) {applySettings(owner, kind, settingsClipboard); settingsChanged(true); refreshSettingsDrawer(); if(kind==='environment')studio?.refresh(); toast('設定を貼り付けました。');}
function configurationActions(owner, kind) {
  return [{label: '設定をコピー', run: () => copyConfiguration(owner, kind)}, {label: '設定を貼り付け', disabled: settingsClipboard?.kind !== kind, run: () => pasteConfiguration(owner, kind)}];
}
async function copyText(value) {
  const text = String(value ?? ''), focused = document.activeElement;
  const selection = focused && typeof focused.selectionStart === 'number' ? [focused.selectionStart, focused.selectionEnd] : null;
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
    else {
      const area = element('textarea'); area.value = text; area.style.cssText = 'position:fixed;opacity:0;left:0;top:0;';
      ($('modal').open ? $('modal') : document.body).append(area);
      try {area.select(); if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');} finally {area.remove();}
    }
    toast('コピーしました。');
  } catch {toast('クリップボードへコピーできません。入力欄で文字列を選択してコピーしてください。');}
  finally {if (focused?.isConnected) {focused.focus(); if (selection) focused.setSelectionRange(...selection);}}
}
function bindContext(target, anchor, menu) {
  anchor.setAttribute('aria-haspopup', 'menu'); anchor.onclick = event => menu(anchor, event);
  target.addEventListener('contextmenu', event => {
    if (event.target.closest('input,textarea,select,[contenteditable=true]')) return;
    event.preventDefault(); event.stopPropagation(); menu(anchor, event);
  });
  target.addEventListener('keydown', event => {
    if (event.target.closest('input,textarea,select,[contenteditable=true]')) return;
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault(); event.stopPropagation(); menu(anchor);
  });
}
function kvEditor(list, changed, options = {}) {
  const fileTabId = options.files ? active().id : null;
  const wrap = element('div', 'kv-editor'), table = element('table', 'kv-table'), head = element('tr');
  const columns = [['', 'check'], ['キー', ''], ...(options.files ? [['種類', 'type']] : []), ['値', ''], ['説明', ''], ['', 'action row-actions']];
  for (const [name, cls] of columns) head.append(element('th', cls, name));
  const thead = element('thead'); thead.append(head); table.append(thead);
  const tbody = element('tbody'); table.append(tbody);
  function paint() {
    tbody.replaceChildren();
    list.forEach((row, index) => {
      const tr = element('tr', enabled(row) ? 'kv-data-row' : 'kv-data-row disabled');
      if (options.files) tr.classList.add('kv-data-row--file');
      const checkCell = element('td', 'check kv-enabled'), check = element('input');
      check.type = 'checkbox'; check.checked = enabled(row); check.setAttribute('aria-label', `行 ${index + 1} を有効にする`);
      check.onchange = () => {row.disabled = !check.checked; delete row.enabled; tr.classList.toggle('disabled', row.disabled); changed();};
      checkCell.append(check); tr.append(checkCell);
      const keyCell = element('td', 'kv-key'); keyCell.append(input(row.key, `Key ${index + 1}`, value => {row.key = value; changed();})); tr.append(keyCell);
      if (options.files) {
        const typeCell = element('td', 'kv-type'); typeCell.append(select([['text', 'Text'], ['file', 'File']], row.type || 'text', value => {selectedFiles.remove(fileTabId, `form-${index}`); row.type = value; changed(); paint(); tbody.children[index]?.querySelector('select')?.focus({preventScroll:true});})); tr.append(typeCell);
      }
      const valueCell = element('td', 'kv-value');
      if (options.files && row.type === 'file') {
        valueCell.append(filePicker(fileTabId, `form-${index}`, row.src, true));
      } else valueCell.append(input(row.value, `Value ${index + 1}`, value => {row.value = value; changed();}, options.secret && row.type === 'secret' ? 'password' : 'text'));
      tr.append(valueCell);
      const descriptionCell = element('td', 'kv-description'); descriptionCell.append(input(describe(row.description), `Description ${index + 1}`, value => {row.description = value; changed();})); tr.append(descriptionCell);
      const actionCell = element('td', 'row-actions kv-actions');
      function editRows(at, remove, additions = []) {
        list.splice(at, remove, ...additions);
        if (options.files) selectedFiles.spliceRows(fileTabId, at, remove, additions.length);
        changed(); paint();
        // The menu trigger was replaced along with the row. Place keyboard focus
        // on the inserted/remainder row rather than dropping it onto <body>.
        const focusAt = Math.min(at, list.length - 1);
        if (focusAt >= 0) tbody.children[focusAt]?.querySelector('input[aria-label^="Key "]')?.focus({preventScroll:true});
        else wrap.querySelector('.table-add')?.focus({preventScroll:true});
      }
      const more = button('⋯', () => {}, 'icon-button row-menu'); more.setAttribute('aria-label', `行 ${index + 1} の操作`);
      const rowActions = () => [
        {label:'行をコピー', shortcut:'Ctrl+C', run:() => {rowClipboard = clone(row); toast('行をコピーしました。');}},
        {label:'行を複製', shortcut:'Ctrl+D', run:() => editRows(index + 1, 0, [clone(row)])},
        {label:'行を貼り付け', shortcut:'Ctrl+V', disabled:!rowClipboard, run:() => editRows(index + 1, 0, [clone(rowClipboard)])}
      ];
      bindRowKeys(tr, rowActions, {navigate:delta => tbody.children[index + delta]?.querySelector('.row-menu')?.focus()});
      bindContext(tr, more, (anchor, event) => openItemMenu(anchor, [
        {label: '行を挿入', run: () => editRows(index, 0, [{key:'', value:'', disabled:false}])},
        {label: '行を追加', run: () => editRows(index + 1, 0, [{key:'', value:'', disabled:false}])},
        {label: '値をコピー', run: () => copyText(row.value)},
        ...rowActions(),
        {label: enabled(row) ? '無効にする' : '有効にする', run: () => {row.disabled = enabled(row); delete row.enabled; changed(); paint(); tbody.children[index]?.querySelector('.kv-enabled input')?.focus({preventScroll:true});}},
        {label: '削除', danger: true, run: () => editRows(index, 1)}
      ], event));
      const remove = button('×', () => editRows(index, 1), 'icon-button'); remove.title = '行を削除'; remove.setAttribute('aria-label', `行 ${index + 1} を削除`);
      actionCell.append(more, remove); tr.append(actionCell); tbody.append(tr);
    });
  }
  paint(); wrap.append(table, button('＋ 行を追加', () => {list.push({key: '', value: '', disabled: false, ...(options.files ? {type: 'text'} : {})}); changed(); paint(); tbody.lastElementChild?.querySelector('input[type=text]')?.focus();}, 'table-add'));
  const paste = button('貼り付け', () => {if (!rowClipboard) {toast('先に行のメニューからコピーしてください。'); return;} list.push(clone(rowClipboard)); changed(); paint();}, 'text-button table-paste');
  paste.setAttribute('aria-label', '行を貼り付け'); wrap.append(paste);
  bindRowKeys(wrap, () => [{shortcut:'Ctrl+V', run:() => paste.click()}]);
  return wrap;
}
function caption(title, parent) {const line = element('div', 'section-caption', title); parent.append(line); return line;}
function updateCounts() {
  if (isRelationRequest(active().request) || !$('paramsCount')) return;
  const r = active().request, count = list => list.filter(enabled).filter(row => row.key).length;
  $('paramsCount').textContent = count(urlParts(r.url).query) || ''; $('headersCount').textContent = count(rows(r.header)) || '';
  $('bodyDot').textContent = r.body?.mode && r.body.mode !== 'none' ? '●' : ''; $('scriptDot').textContent = (contextFor(workspace, active()).events.length || r._minipost?.before || r._minipost?.after || r._minipost?.beforeScriptId || r._minipost?.afterScriptId || r._minipost?.extractions?.length) ? '●' : '';
}
function authEditor(owner, inherited = false, changed = () => {}) {
  const box = element('div');
  function paint() {
    box.replaceChildren(); const grid = element('div', 'field-stack');
    const options = [['inherit', 'Inherit auth from parent'], ['noauth', 'No Auth'], ['bearer', 'Bearer Token'], ['basic', 'Basic Auth'], ['apikey', 'API Key'], ['oauth2', 'OAuth 2.0 · access token']];
    const type = owner.auth?.type || 'inherit';
    if (!options.some(([value]) => value === type)) options.push([type, `${type}（送信未対応）`]);
    const typeSelect = select(options, type, value => {owner.auth = value === 'inherit' ? null : {type: value, [value]: []}; changed(); paint(); box.querySelector('select[aria-label="認証方式"]')?.focus({preventScroll:true});}); typeSelect.setAttribute('aria-label', '認証方式');
    grid.append(element('label', '', '認証方式'), typeSelect);
    const specs = {bearer: [['token', 'Token']], basic: [['username', 'Username'], ['password', 'Password']], apikey: [['key', 'Key'], ['value', 'Value'], ['in', 'Add to']], oauth2: [['accessToken', 'Access token'], ['headerPrefix', 'Header prefix']]};
    if (specs[type]) {
      const attrs = rows(owner.auth[type]);
      for (const [key, label] of specs[type]) {
        let row = attrs.find(v => v.key === key);
        const value = row?.value ?? (key === 'in' ? 'header' : key === 'headerPrefix' ? 'Bearer' : '');
        const change = v => {if (!row) {row = {key, type: 'string'}; attrs.push(row);} row.value = v; owner.auth[type] = attrs; changed();};
        const control = key === 'in' ? select([['header', 'Header'], ['query', 'Query Params']], value, change) : input(value, label, change, key === 'password' ? 'password' : 'text');
        control.setAttribute('aria-label', label); grid.append(element('label', '', label), control);
      }
    }
    box.append(grid);
  }
  paint(); return box;
}
function renderPaneSection(root, pane) {
  root.replaceChildren();
  const tab = active(), r = tab.request, context = contextFor(workspace, tab);
  const scriptWarning = context.events.some(e => e.disabled !== true);
  $('requestWarning').hidden = !scriptWarning; $('requestWarning').textContent = 'インポートしたスクリプトは未実行です。実行するコードをスクリプト欄に設定してください。';
  if (pane === 'params') {
    const u = urlParts(r.url);
    if (u.variable.length) caption('Query Params', root);
    root.append(kvEditor(u.query, () => {setQuery(r, u.query); $('url').value = displayUrl(r.url); touchTab(tab);}));
    if (u.variable.length || /\/:\w/.test(u.base)) {caption('Path Variables', root); root.append(kvEditor(u.variable, () => {r.url = {...urlParts(r.url), variable:u.variable}; touchTab(tab);}));}
  } else if (pane === 'headers') {const headers = rows(r.header); root.append(kvEditor(headers, () => {r.header = headers; touchTab(tab);}));}
  else if (pane === 'authorization') root.append(authEditor(r, true, touch));
  else if (pane === 'body') renderBody(root, tab);
  else if (pane === 'settings') {
    const settings = tab.settings ||= {verify_tls: false, follow_redirects: true, timeout_ms: 30000};
    for (const [key, label] of [['verify_tls', 'TLS証明書を検証する'], ['follow_redirects', 'リダイレクトを追従する']]) {
      const line = element('label', 'settings-line'), control = element('input'); control.type = 'checkbox'; control.checked = settings[key];
      control.onchange = () => {settings[key] = control.checked; touch(); renderRequestFooter();}; line.append(control, document.createTextNode(label)); root.append(line);
    }
    const timeout = input(settings.timeout_ms, 'Timeout ms', value => {settings.timeout_ms = Number(value); touch();}, 'number'); timeout.min = '0';
    const line = element('label', 'settings-line'); line.append('Timeout', timeout, 'ms（0 = 無制限）'); root.append(line);
  } else if (pane === 'scripts') studio.renderScripts(root, tab);
}
const editorSections = [
  ['params','クエリとパス変数'],
  ['headers','HTTP ヘッダー'],
  ['authorization','認証'],
  ['body','リクエスト本文'],
  ['settings','通信設定'],
  ['scripts','スクリプト']
];
// Disclosure preferences are presentation state, not request changes or revisions.
const sectionKey = 'minipost.sections.v1';
let expandedSections = editorSections.map(([name]) => name);
try {
  const saved = JSON.parse(storage.getItem(sectionKey));
  if (Array.isArray(saved)) expandedSections = expandedSections.filter(name => saved.includes(name));
} catch {}
let editorPage = navigation.editor, pageExpanded = true;
function applyEditorPage() {
  if (isRelationRequest(active().request)) return;
  for (const tab of $('editorTabs').querySelectorAll('[data-editor]')) {
    const selected = tab.dataset.editor === editorPage;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  $('editorContent').setAttribute('aria-labelledby', 'editor-tab-' + editorPage);
  document.documentElement.dataset.editorPage = editorPage;
  for (const section of $('editorContent').querySelectorAll('.editor-section')) {
    const single = editorPage !== 'all';
    section.hidden = single && section.dataset.pane !== editorPage;
    const expanded = single ? pageExpanded : expandedSections.includes(section.dataset.pane);
    section.querySelector('.editor-section-body').hidden = !expanded;
    section.querySelector('.editor-section-toggle').setAttribute('aria-expanded', String(expanded));
  }
}
function selectEditorPage(next) {
  if (isRelationRequest(active().request)) return;
  if (next !== 'all' && !editorSections.some(([name]) => name === next)) return;
  editorPage = next; pageExpanded = true;
  try {storage.setItem(editorPageKey, editorPage);} catch {}
  applyEditorPage(); $('editorContent').scrollTop = 0; saveNavigation();
}
function setSectionExpanded(section, expanded) {
  const fields = section.querySelector('.editor-section-body');
  section.querySelector('.editor-section-toggle').setAttribute('aria-expanded', String(expanded));
  fields.hidden = !expanded;
  if (editorPage !== 'all') pageExpanded = expanded;
  const names = new Set(expandedSections);
  if (expanded) names.add(section.dataset.pane); else names.delete(section.dataset.pane);
  expandedSections = editorSections.map(([name]) => name).filter(name => names.has(name));
  try {storage.setItem(sectionKey, JSON.stringify(expandedSections));}
  catch {toast('開閉状態を保存できません。画面上の開閉と入力内容は維持しています。');}
}
function renderPane() {
  const root = $('editorContent'), scrollTop = root.scrollTop;
  if (isRelationRequest(active().request)) {
    document.documentElement.dataset.editorPage = 'relation';
    root.removeAttribute('aria-labelledby'); root.setAttribute('aria-label', '実行手順');
    studio?.renderRelationRequest(root, active()); root.scrollTop = scrollTop;
    return;
  }
  root.removeAttribute('aria-label');
  const content = document.createDocumentFragment();
  for (const [name, title] of editorSections) {
    const section = element('section', 'editor-section'); section.dataset.pane = name;
    const heading = element('h2', 'editor-section-heading');
    heading.id = `request-section-${name}`;
    section.setAttribute('aria-labelledby', heading.id);
    const fields = element('div', 'editor-section-body'); fields.id = `request-fields-${name}`;
    const toggle = button(title, () => setSectionExpanded(section, fields.hidden), 'editor-section-toggle');
    toggle.setAttribute('aria-controls', fields.id);
    toggle.setAttribute('aria-expanded', String(expandedSections.includes(name)));
    fields.hidden = !expandedSections.includes(name);
    const indicator = {params:'paramsCount',headers:'headersCount',body:'bodyDot',scripts:'scriptDot'}[name];
    if (indicator) {const count = element('span', 'editor-section-count'); count.id = indicator; toggle.append(count);}
    heading.append(toggle);
    heading.onclick = event => {if (!toggle.contains(event.target)) toggle.click();};
    renderPaneSection(fields, name);
    section.append(heading, fields);
    content.append(section);
  }
  root.replaceChildren(content);
  applyEditorPage();
  root.scrollTop = scrollTop;
  updateCounts();
}
function refreshFileFields(tabId) {
  if (active().id === tabId) renderPaneSection($('request-fields-body'), 'body');
}
function filePicker(tabId, key, source, multiple) {
  const slot = selectedFiles.describe(tabId, key), chosen = slot?.state === 'ready' ? slot.files : null;
  const previous = Array.isArray(source) ? source.join(', ') : source;
  const label = slot?.state === 'loading' ? `読込中: ${slot.names.join(', ')}` : chosen ? chosen.map(file => file.name).join(', ') : previous ? `${previous} — 再選択` : 'ファイルを選択';
  const wrap = element('div', 'file-selection'); wrap.dataset.fileSlot = key;
  const pick = button(label, () => chooseFiles(tabId, key, multiple), 'button file-pick');
  pick.title = key === 'binary' ? '送信するバイナリファイルを選択' : `行 ${Number(key.slice(5)) + 1} のファイルを選択`;
  pick.setAttribute('aria-busy', String(slot?.state === 'loading')); wrap.append(pick);
  if (chosen) wrap.append(element('span', 'file-size', `${chosen.reduce((size,file) => size + file.size, 0).toLocaleString()} bytes`));
  if (slot?.state === 'error') wrap.append(element('span', 'file-read-error', `読込失敗: ${slot.error.message}`));
  if (slot || previous) wrap.append(button('選択を解除', () => {
    selectedFiles.remove(tabId, key);
    const tab = requestSession.get(tabId); if (!tab) return;
    if (key === 'binary') delete tab.request.body.file;
    else {tab.request.body.formdata = rows(tab.request.body.formdata); const row = tab.request.body.formdata[Number(key.slice(5))]; if (row) delete row.src;}
    touchTab(tab); refreshFileFields(tabId);
    $('request-fields-body')?.querySelector(`[data-file-slot="${key}"] .file-pick`)?.focus({preventScroll:true});
  }, 'text-button file-clear'));
  return wrap;
}
function chooseFiles(tabId, key, multiple) {
  const chooser = element('input'); chooser.type = 'file'; chooser.multiple = multiple; chooser.hidden = true;
  // Attach the input for mobile pickers. Cancellation preserves the prior selection.
  document.body.append(chooser);
  const cleanup = () => chooser.remove(); chooser.addEventListener('cancel', cleanup, {once:true});
  chooser.onchange = async () => {
    const files = [...chooser.files]; cleanup(); if (!files.length) return;
    const editor = requestSession.get(tabId); if (!editor) return;
    // Normalize the displayed row order only for an explicit file edit. Merely
    // opening imported form-data must leave the persisted request unchanged.
    if (key !== 'binary') {editor.request.body.formdata = rows(editor.request.body.formdata); touchTab(editor);}
    const pending = selectedFiles.read(tabId, key, files); refreshFileFields(tabId);
    const slot = await pending; if (!slot) return;
    const currentKey = selectedFiles.keyOf(tabId, slot), tab = requestSession.get(tabId);
    if (!tab || currentKey === undefined) return;
    if (slot.state === 'ready') {
      const names = slot.files.map(file => file.name);
      if (currentKey === 'binary') {tab.request.body ||= {}; tab.request.body.file = {src:names[0]};}
      else {const row = tab.request.body.formdata?.[Number(currentKey.slice(5))]; if (row) row.src = names;}
      touchTab(tab);
    } else toast(`ファイルを読み込めませんでした: ${slot.error.message}`);
    refreshFileFields(tabId);
  };
  chooser.click();
}
function renderBody(root, tab) {
  const body = clone(tab.request.body || {mode: 'none'}), toolbar = element('div', 'body-toolbar');
  const changed = () => {tab.request.body = body; touchTab(tab);};
  const modes = [['none', 'none'], ['formdata', 'form-data'], ['urlencoded', 'x-www-form-urlencoded'], ['raw', 'raw'], ['file', 'binary'], ['graphql', 'GraphQL']];
  const modeSelect = select(modes, body.mode || 'none', value => {
    body.mode = value; changed(); renderPane();
    $('editorContent').querySelector('select[aria-label="本文の形式"]')?.focus({preventScroll:true});
  });
  modeSelect.setAttribute('aria-label', '本文の形式'); modeSelect.title = modes.find(([value]) => value === modeSelect.value)?.[1] || ''; toolbar.append(modeSelect);
  root.append(toolbar);
  if (body.disabled) root.append(button('このBodyは無効です · 有効にする', () => {body.disabled = false; changed(); renderPane();}, 'text-button'));
  if (body.mode === 'raw') {
    body.options ||= {}; body.options.raw ||= {language: 'text'};
    const editor = createCodeEditor({value:body.raw || '', language:body.options.raw.language || 'text', label:'Raw body', onChange:value=>{body.raw=value;changed();}});
    const language = select([['text','Text'],['json','JSON'],['xml','XML'],['html','HTML'],['javascript','JavaScript']], body.options.raw.language || 'text', value=>{body.options.raw.language=value;editor.setLanguage(value);changed();});
    language.setAttribute('aria-label','本文のフォーマット');toolbar.append(language);
    toolbar.append(button('JSON整形',()=>{try{editor.setValue(JSON.stringify(JSON.parse(editor.textarea.value),null,2));}catch(error){toast(`JSON: ${error.message}`);}},'text-button'));
    root.append(editor.element);
  } else if (body.mode === 'urlencoded' || body.mode === 'formdata') {
    const key = body.mode; body[key] = rows(body[key]); root.append(kvEditor(body[key], changed, {files: key === 'formdata'}));
  } else if (body.mode === 'file') {
    root.append(filePicker(tab.id, 'binary', body.file?.src, false));
  } else if (body.mode === 'graphql') {
    body.graphql ||= {query: '', variables: '{}'};
    for (const key of ['query', 'variables']) {
      caption(key === 'query' ? 'Query' : 'Variables (JSON)', root);
      root.append(createCodeEditor({value:typeof body.graphql[key] === 'object' ? JSON.stringify(body.graphql[key],null,2) : body.graphql[key] || '',language:key === 'query' ? 'graphql' : 'json',label:`GraphQL ${key}`,onChange:value=>{body.graphql[key]=value;changed();}}).element);
    }
  }
}

// Browsing history and saved requests never adds persistent drafts.
function renderSelection() {
  const draft = active(), collection = workspace.collections.find(c => c._mpId === draft.collectionId);
  const inCollection = Boolean(findItem(collection, draft.itemId)?.item.request);
  const temporary = requestSession.isTemporary(draft) && !inCollection;
  $('requestDirty').textContent = temporary ? (requestSession.isBlank(draft) ? '' : draft.dirty ? '一時編集 · 未保存' : '一時編集') : draft.dirty ? '自動保存済み · 未登録' : '';
  $('requestDirty').title = $('requestDirty').textContent;
  $('saveDraft').hidden = !temporary || requestSession.isBlank(draft);
  $('requestHistory').hidden = temporary;
  $('saveRequest').hidden = inCollection;
}
function selectRequest(id) {
  if (!requestSession.get(id)) return;
  persist(true); requestSession.select(id); workbench?.closeNavigation();
  if ($('modal').open) closeModal();
  persist(); renderAll();
}
function isDraft(tab) {return !requestSession.savedItem(tab);}
async function discardEntries(ids) {
  const wanted = new Set(ids);
  const drafts = workspace.tabs.filter(tab => isDraft(tab) && wanted.has(`draft:${tab.id}`));
  const history = workspace.history.filter(entry => wanted.has(`history:${entry.id}`));
  if (!drafts.length && !history.length) return;
  const label = [drafts.length && `下書き ${drafts.length}件`, history.length && `実行履歴 ${history.length}件`].filter(Boolean).join('と');
  if (!await confirmAction(`${label}を削除しますか？`, {title:'選択項目を削除'})) return;
  const draftIds = drafts.filter(tab => workspace.tabs.includes(tab) && isDraft(tab)).map(tab => tab.id);
  for (const id of draftIds) {
    requests.get(id)?.abort(); requests.delete(id); responses.delete(id); selectedFiles.delete(id);
    revisionStore.remove(`draft:${id}`); studio?.forgetResponse(`draft:${id}`);
  }
  requestSession.remove(draftIds);
  workspace.history = workspace.history.filter(entry => !history.includes(entry));
  persist(); renderAll();
  toast(`${label}を削除しました。`);
}
function addTab(tab = freshTab()) {persist(true); requestSession.addDraft(tab); selectRequest(tab.id);}
function duplicateDraft(tab) {
  const name = copyName(tab.name, workspace.tabs.map(value => value.name)), id = uid();
  const from = tab.itemId ? {collectionId:tab.collectionId,itemId:tab.itemId} : {draftId:tab.id};
  addTab({...clone(tab), id, itemId:undefined, name, request:duplicateRequest(tab.request,{name,from,to:{draftId:id}}), dirty:true});
}
function keepDraft() {
  const tab = active(); if (!requestSession.isTemporary(tab) || requestSession.savedItem(tab)) return;
  tab.dirty = true; requestSession.addDraft(tab); persist(); renderAll(); toast('下書きに保存しました。');
}
function openRequest(collection, item) {
  workbench?.closeNavigation(); selectedCollectionId = collection._mpId;
  studio?.captureContext({collectionId:collection._mpId,parentId:findItem(collection,item._mpId)?.parents.at(-1)?._mpId});
  const tab = requestSession.openSaved(collection, item); selectRequest(tab.id);
}
function renderEditor() {
  const tab = active(), ctx = contextFor(workspace, tab), relation = isRelationRequest(tab.request);
  document.documentElement.dataset.requestType = requestType(tab.request);
  $('requestType').value = requestType(tab.request);
  $('requestType').disabled = requests.has(tab.id);
  $('method').hidden = $('url').hidden = $('editorTabs').hidden = relation;
  $('relationTools').hidden = !relation;
  if (relation) $('requestWarning').hidden = true;
  if (!relation) $('relationTools').replaceChildren();
  $('requestName').value = tab.name;
  $('breadcrumb').textContent = ctx.collection ? [ctx.collection.info.name, ...ctx.parents.map(p => p.name)].join(' / ') + ' /' : '';
  const method = tab.request.method || 'GET';
  if (![...$('method').options].some(o => o.value === method)) $('method').append(new Option(method, method));
  $('method').value = method; $('method').className = `method-${method}`;
  $('url').value = displayUrl(tab.request.url); renderPane(); renderRequestFooter(); studio?.refreshRibbon();
}
function renderRequestFooter() {
  const relation = isRelationRequest(active().request), busy = requests.has(active().id);
  $('requestType').disabled = busy;
  $('tlsStatus').hidden = relation;
  $('tlsStatus').textContent = `TLS verification ${active().settings?.verify_tls ? 'ON' : 'OFF'}`;
  $('send').replaceChildren();
  if (busy) $('send').append(element('span', 'spinner'), document.createTextNode('停止'));
  else $('send').append(document.createTextNode(relation ? '実行' : '送信'), element('kbd', '', /Mac/.test(navigator.platform) ? '⌘ ↵' : 'Ctrl ↵'));
  studio?.refreshRunningState();
}
function renderEnvironments() {
  $('environment').replaceChildren(new Option('No environment', ''));
  for (const env of workspace.environments) $('environment').append(new Option(env.name || '名前なしの環境', env.id));
  $('environment').value = workspace.environmentId || '';
}
// A row command always targets the focused list, never the request behind it.
let itemClipboard = null;
function paintCut() {
  const ids = new Set(itemClipboard?.cut ? itemClipboard.entries.map(entry => entry.id) : []);
  for (const row of $('sidebarContent').querySelectorAll('[data-select-id]'))
    row.classList.toggle('list-cut', ids.has(row.dataset.selectId));
}
function moveOptions() {
  return {editors:requestSession.all(), transfer(from,to) {
    revisionStore.transfer(from,to); studio.transferResponse(from,to);
  }};
}
function catalog() {
  if (side === 'environments') return workspace.environments;
  if (side === 'scripts') return workspace.scripts;
  if (side === 'ribbons') return studio.ribbonItems();
  return null;
}
function catalogSelection(ids) {
  const wanted = new Set(ids);
  return catalog().filter(item => wanted.has(side + ':' + item.id));
}
function snapshotItems(ids, cut = false) {
  if (!catalog()) return {...copyTree(workspace, ids, cut), side:'collections'};
  const entries = clone(catalogSelection(ids));
  if (!entries.length) throw new Error('コピーする項目を選択してください。');
  return {side, entries};
}
function pasteItems(clipboard, target, duplicate = false) {
  if (!clipboard || clipboard.side !== side) throw new Error('この一覧に貼り付けられる項目をコピーしてください。');
  let ids;
  if (side === 'collections') {
    if (clipboard.cut) revisionStore.capture();
    ids = pasteTree(workspace, clipboard, target, {...moveOptions(), duplicate});
    if (clipboard.cut) {
      itemClipboard = null;
      requestSession.rememberSelection();
    }
  } else {
    const list = catalog(), after = list.findIndex(item => side + ':' + item.id === target);
    const index = after < 0 ? list.length : after + 1;
    let copies;
    if (side === 'ribbons') copies = studio.pasteRibbons(clipboard.entries, index);
    else {
      const names = new Set(list.map(item => item.name));
      copies = clipboard.entries.map(source => {
        const item = {...clone(source), id:uid()};
        if (duplicate || names.has(item.name)) item.name = copyName(item.name, names);
        names.add(item.name);
        return item;
      });
      if (side === 'scripts') {
        const references = new Map(clipboard.entries.map((source, i) => [source.id, copies[i].id]));
        for (const copy of copies) for (const action of copy.actions || [])
          if (action.type === 'call' && references.has(action.moduleRef)) action.moduleRef = references.get(action.moduleRef);
      }
      list.splice(index, 0, ...copies);
    }
    ids = copies.map(item => side + ':' + item.id);
  }
  persist(true); renderEnvironments();
  if (clipboard.cut) {renderEditor(); renderResponse();}
  renderSidebar();
  const visible = new Set([...$('sidebarContent').querySelectorAll('[data-select-id]')].map(row => row.dataset.selectId));
  if (ids.some(id => !visible.has(id))) {
    $('search').value = ''; renderSidebar();
  }
  listSelection.set(ids); listSelection.focus(ids.at(-1));
  toast(ids.length + (clipboard.cut ? '件を移動しました。' : duplicate ? '件を複製しました。' : '件を貼り付けました。'));
}
async function deleteSelection(ids) {
  if (side === 'history' || ids[0]?.startsWith('draft:')) return discardEntries(ids);
  const entries = catalog() ? catalogSelection(ids) : treeSelection(workspace, ids);
  if (!entries.length) return;
  const first = entries[0].node || entries[0];
  const label = entries.length === 1 ? '「' + (first.info?.name || first.name) + '」' : '選択した' + entries.length + '件';
  const children = entries.some(entry => entry.node?.item) ? 'とその配下の項目' : '';
  if (!await confirmAction(label + children + 'を削除しますか？')) return;
  if (side === 'scripts') return studio.removeScripts(entries);
  if (side === 'ribbons') return studio.removeRibbons(entries);
  if (side === 'environments') {
    workspace.environments = workspace.environments.filter(env => !entries.includes(env));
    chooseEnvironment(entries.some(env => env.id === workspace.environmentId) ? '' : workspace.environmentId);
    return;
  }
  for (const {list,node} of entries) {
    const index = list.indexOf(node);
    if (index >= 0) list.splice(index, 1);
  }
  requestSession.syncSaved(); persist(); renderAll(); refreshSettingsDrawer();
}
function renameEntry(id) {
  const entry = catalog() ? catalogSelection([id])[0] : treeSelection(workspace, [id])[0]?.node;
  if (!entry) return;
  const owner = id.startsWith('collection:') ? entry.info : entry;
  let value = owner.name;
  const control = input(value, 'Name', text => value = text);
  showModal(entry.request ? 'リクエスト名' : '名前を変更', field('Name', control), () => {
    if (!value.trim()) throw new Error('名前を入力してください。');
    owner.name = value.trim();
    if (entry.request) relationForRequest(entry.request, owner.name);
    if (id.startsWith('item:') && entry.request) {
      for (const tab of requestSession.all()) {
        if (requestSession.savedItem(tab) !== entry) continue;
        tab.name = owner.name; relationForRequest(tab.request, owner.name);
      }
    }
    closeModal(); persist(); renderAll(); studio.refresh();
    listSelection.focus(id);
  });
  control.focus(); control.select();
}
function sidebarCommand(command, row) {
  const id = row?.dataset.selectId || '';
  const ids = id ? selectionFor(id) : listSelection.ids;
  if (command === 'cancel') {
    if (!itemClipboard?.cut) return false;
    itemClipboard = null; paintCut(); toast('切り取りを取り消しました。'); return true;
  }
  if (command === 'find') { $('search').focus(); $('search').select(); return true; }
  if (command === 'insert') {
    if (side === 'collections' && row?.dataset.collectionId) {
      const {collectionId,itemId} = row.dataset;
      const item = findItem(workspace.collections.find(c => c._mpId === collectionId), itemId);
      studio.createItem('request', {collectionId, parentId:item?.item.item ? itemId : item?.parents.at(-1)?._mpId,
        siblingId:item?.item.request ? itemId : undefined});
    } else if (side !== 'history') studio.creationMenu(row?.querySelector('.tree-open') || $('sidebarAdd'), null, true);
    return true;
  }
  if (command === 'run') {
    if (side === 'scripts' && row) studio.runScriptItem(row.dataset.scriptId);
    else if (side === 'collections' && row && !row.querySelector('.tree-arrow')) {
      row.querySelector('.tree-open').click(); sendRequest();
    }
    return true;
  }
  if (command === 'rename') {
    if (id && side !== 'history') renameEntry(id);
    return true;
  }
  try {
    if (command === 'paste') pasteItems(itemClipboard, id);
    else if (command === 'duplicate') {
      if (side === 'history' || !ids.length) return false;
      pasteItems(snapshotItems(ids), id, true);
    } else if (command === 'copy' || command === 'cut') {
      if (!ids.length || (command === 'cut' && !row?.dataset.collectionId)) return false;
      itemClipboard = snapshotItems(ids, command === 'cut'); paintCut();
      toast(itemClipboard.entries.length + (itemClipboard.cut ? '件を切り取りました。' : '件をコピーしました。'));
    } else return false;
  } catch (error) {toast(error.message);}
  return true;
}
function sidebarMenu(anchor, actions, event) {
  const row = anchor.closest('[data-select-id]');
  if (!row && anchor !== $('sidebarContent')) return openItemMenu(anchor, actions, event);
  const ids = row ? selectionFor(row.dataset.selectId) : [];
  const command = (label, key, shortcut, disabled = false) =>
    ({label, shortcut, disabled, run:() => sidebarCommand(key, row)});
  const edits = [];
  if (row?.dataset.collectionId) edits.push(command('切り取り','cut','Ctrl+X'));
  if (row) edits.push(command('コピー','copy','Ctrl+C'));
  if (side !== 'history') {
    let canPaste = itemClipboard?.side === side;
    if (canPaste && side === 'collections' && !row?.dataset.collectionId) {
      canPaste = itemClipboard.collections ? !row && !itemClipboard.cut
        : !itemClipboard.cut && itemClipboard.entries.every(entry => entry.node.request);
    }
    edits.push(command('貼り付け','paste','Ctrl+V',!canPaste));
    if (row && ids.length === 1 && !actions.some(item => item?.label === '名前を変更'))
      edits.push(command('名前を変更','rename','F2'));
  }
  if (ids.length > 1) {
    if (side !== 'history') edits.push(command('複製','duplicate','Ctrl+D'));
    const test = actions.find(item => item?.label === '選択した対象から一括試験を作成');
    if (test) edits.push(test);
    edits.push(null, {label:'選択した' + ids.length + '件を削除', shortcut:'Del', danger:true, run:() => deleteSelection(ids)});
    return openItemMenu(anchor, edits, event);
  }
  for (const action of actions) {
    if (action?.label === '名前を変更') action.shortcut = 'F2';
    if (['送信','停止','実行'].includes(action?.label)) action.shortcut = 'Ctrl+Enter';
    if (action?.label === '複製') action.shortcut = 'Ctrl+D';
    if (action?.danger && action.label.includes('削除')) action.shortcut = 'Del';
  }
  // Keep run/open as the first keyboard action. Clipboard commands stay above the fold.
  const at = row && ['送信','停止','実行','編集用に開く'].includes(actions[0]?.label) ? 1 : 0;
  actions.splice(at, 0, ...edits, null);
  openItemMenu(anchor, actions, event);
}

function selectionFor(id) {return listSelection?.has(id) ? listSelection.ids : [id];}
function announceSelection(ids = listSelection?.ids || []) {$('selectionCount').textContent = ids.length ? `${ids.length}件選択` : '';}
function renderSidebarSection() {
  if (studio?.renderSidebarSection(side)) return;
  const title = {collections: 'Collections', environments: 'Environments', history: 'History'}[side];
  document.querySelector('.sidebar').setAttribute('aria-label', title);
  $('sidebarAdd').hidden = side === 'history'; $('clearHistory').hidden = side !== 'history';
  $('sidebarAdd').setAttribute('aria-label', side === 'environments' ? '環境を作成' : 'コレクションを作成');
  $('search').placeholder = {collections: 'コレクションを検索', environments: '環境を検索', history: '履歴を検索'}[side];
  document.querySelectorAll('[data-sidebar]').forEach(b => (b.classList.toggle('active', b.dataset.sidebar === side), b.setAttribute('aria-current', b.dataset.sidebar === side ? 'true' : 'false')));
  const root = $('sidebarContent'); root.replaceChildren(); const search = $('search').value.trim().toLowerCase();
  if (side === 'environments') {
    const globalRow = element('div', 'tree-row');
    const globalsButton = button('◫  Globals', () => editEnvironment(null, true), 'tree-open'); globalsButton.id = 'globalVariables';
    const globalMore = button('⋯', () => {}, 'icon-button'); globalMore.setAttribute('aria-label', 'Globalsの操作');
    globalRow.append(globalsButton, globalMore); root.append(globalRow);
    bindContext(globalRow, globalMore, (anchor, event) => environmentMenu(null, true, anchor, event));
    workspace.environments.filter(e => e.name.toLowerCase().includes(search)).forEach(env => {
      const row = element('div', `tree-row${env.id === workspace.environmentId ? ' selected' : ''}`); row.dataset.environmentId = env.id;
      const edit = button(`◫  ${env.name || '名前なしの環境'}`, () => chooseEnvironment(env.id, true), 'tree-open'); edit.id = `env-${env.id}`; edit.setAttribute('aria-current', String(env.id === workspace.environmentId));
      const more = button('⋯', () => {}, 'icon-button'); more.setAttribute('aria-label', `${env.name || '名前なしの環境'}の操作`);
      row.append(edit, more); root.append(row); bindContext(row, more, (anchor, event) => environmentMenu(env, false, anchor, event));
    });
  } else if (side === 'history') {
    if (!workspace.history.includes(selectedHistoryEntry)) selectedHistoryEntry = workspace.history.at(-1) || null;
    for (const entry of [...workspace.history].reverse().filter(h => `${h.tab.name} ${historyUrl(h)} ${displayUrl(h.tab.request.url)}`.toLowerCase().includes(search))) {
      entry.id ||= uid();
      const row = element('div', 'history-entry'); row.dataset.selectId = `history:${entry.id}`;
      const open = button('', () => {
        selectedHistoryEntry = entry;
        for (const item of root.querySelectorAll('.history-entry')) item.setAttribute('aria-current', String(item === row));
        renderHistoryPage(); workbench.closeNavigation();
      }, 'history-open'); open.dataset.selectOpen = '';
      row.dataset.historyId = entry.id || ''; row.setAttribute('aria-current', String(selectedHistoryEntry === entry));
      const relation = isRelationHistory(entry);
      const detail = [new Date(entry.at).toLocaleString(), historyUrl(entry)].filter(Boolean).join(' · ');
      const label = element('span', 'tree-label'); label.append(element('span', 'history-name', entry.tab.name), element('span', 'history-detail', detail));
      open.title = `${entry.tab.name}\n${detail}`;
      const method = sentRequests(entry)?.[0]?.method || entry.tab.request.method;
      open.append(requestBadge(relation ? {type:'relation'} : {method}), label, element('span', 'history-code', relation ? relationStatusLabel(entry.status) : entry.status || 'ERR'));
      row.append(open);
      const menu = event => {event?.preventDefault(); sidebarMenu(open, [
        {label:'編集用に開く',run:()=>openHistoryForEdit(entry)},
        {label:relation ? '再実行' : '現在の値で再送信',run:()=>{openHistoryForEdit(entry); sendRequest();}},
        {label:selectionFor(row.dataset.selectId).length > 1 ? `選択した${selectionFor(row.dataset.selectId).length}件を削除` : '実行履歴を削除', danger:true, run:()=>discardEntries(selectionFor(row.dataset.selectId))}
      ],event);};
      row.oncontextmenu = menu;
      row.onkeydown = event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) menu(event);
      };
      root.append(row);
    }
  } else {
    function matches(item) {return item.name?.toLowerCase().includes(search) || (item.request && displayUrl(item.request.url).toLowerCase().includes(search)) || item.item?.some(matches);}
    function paintItem(collection, item, level, force = false, parentId = `collection:${collection._mpId}`) {
      if (search && !force && !matches(item)) return;
      const isFolder = Array.isArray(item.item), expanded = search || !(workspace.collapsed || []).includes(item._mpId);
      const row = element('div', `tree-row${active().itemId === item._mpId ? ' selected' : ''}`); row.dataset.collectionId = collection._mpId; row.dataset.itemId = item._mpId; row.style.paddingLeft = `${level * 13 + 4}px`;
      row.dataset.selectId = `item:${collection._mpId}:${item._mpId}`;
      row.dataset.parentId = parentId; row.dataset.selectGroup = 'tree';
      if (isRelationRequest(item.request)) row.dataset.relationId = item.request.relation.id;
      const open = button('', () => {selectedCollectionId = collection._mpId; studio?.captureContext({collectionId:collection._mpId,parentId:isFolder?item._mpId:findItem(collection,item._mpId)?.parents.at(-1)?._mpId}); if (isFolder) {toggleCollapse(item._mpId); renderSidebar(); focusTreeItem(collection._mpId, item._mpId);} else openRequest(collection, item);}, 'tree-open');
      if (isFolder) open.append(element('span', 'tree-arrow', expanded ? '▾' : '▸'), element('span', 'tree-folder', '▱'));
      else open.append(requestBadge(item.request));
      if (isFolder) open.setAttribute('aria-expanded', String(Boolean(expanded)));
      open.append(element('span', 'tree-label', item.name)); open.title = item.request && !isRelationRequest(item.request) ? displayUrl(item.request.url) : item.name; row.append(open);
      const more = button('⋯', () => {}, 'icon-button'); bindContext(row, more, (anchor, event) => isFolder ? collectionMenu(collection, item, anchor, event) : editRequestItem(collection, item, anchor, event)); more.title = `${item.name}の操作`; more.setAttribute('aria-label', `${item.name}の操作`); row.append(more); root.append(row);
      if (isFolder && expanded) item.item.forEach(child => paintItem(collection, child, level + 1, force || item.name.toLowerCase().includes(search), row.dataset.selectId));
    }
    const drafts = workspace.tabs.filter(isDraft);
    if (drafts.length) {
      root.append(element('div', 'section-caption', '下書き'));
      for (const draft of drafts.filter(t => !search || `${t.name} ${displayUrl(t.request.url)}`.toLowerCase().includes(search))) {
        const row = element('div', `tree-row${active().id === draft.id ? ' selected' : ''}`); row.dataset.draftId = draft.id; row.dataset.selectId = `draft:${draft.id}`;
        if (isRelationRequest(draft.request)) row.dataset.relationId = draft.request.relation.id;
        const open = button('', () => selectRequest(draft.id), 'tree-open'); open.dataset.selectOpen = '';
        open.append(requestBadge(draft.request), element('span', 'tree-label', draft.name)); open.title = draft.name;
        const more = button('⋯', () => {}, 'icon-button'); more.setAttribute('aria-label', `${draft.name}の下書き操作`);
        bindContext(row, more, (anchor, event) => sidebarMenu(anchor, [
          {label: requests.has(draft.id) ? '停止' : isRelationRequest(draft.request) ? '実行' : '送信', run: () => {selectRequest(draft.id); sendRequest();}},
          ...(studio?.draftActions(draft) || []),
          {label:'選択した対象から一括試験を作成',run:()=>studio.createTest({},selectionFor(row.dataset.selectId).filter(id=>id.startsWith('draft:')))},
          {label: '変更履歴', run: () => showRevisions(requestKey(workspace, draft))},
          {label: '複製', run: () => duplicateDraft(draft)},
          {label: '設定をコピー', run: () => copyConfiguration(draft, 'request')},
          {label: '設定を貼り付け', disabled: settingsClipboard?.kind !== 'request', run: () => {applySettings(draft, 'request', settingsClipboard); draft.settings = requestSettings(draft.settings); draft.dirty = true; selectedFiles.delete(draft.id); persist(); renderAll();}},
          {label: selectionFor(row.dataset.selectId).length > 1 ? `選択した${selectionFor(row.dataset.selectId).length}件を削除` : '下書きを削除', danger: true, run: () => discardEntries(selectionFor(row.dataset.selectId))}
        ], event)); row.append(open, more); root.append(row);
      }
    }
    for (const c of workspace.collections) {
      const match = c.info.name.toLowerCase().includes(search);
      if (search && !match && !c.item.some(matches)) continue;
      const row = element('div', 'tree-row'); row.dataset.collectionId = c._mpId; row.dataset.selectId = 'collection:' + c._mpId; row.dataset.selectGroup = 'tree'; row.style.marginTop = '4px';
      const expanded = search || !(workspace.collapsed || []).includes(c._mpId);
      const open = button('', () => {selectedCollectionId = c._mpId; studio?.captureContext({collectionId:c._mpId}); toggleCollapse(c._mpId); renderSidebar(); focusTreeItem(c._mpId);}, 'tree-open');
      open.append(element('span', 'tree-arrow', expanded ? '▾' : '▸'), element('span', 'tree-folder', '▤'), element('strong', 'tree-label', c.info.name)); open.setAttribute('aria-expanded', String(Boolean(expanded)));
      const more = button('⋯', () => {}, 'icon-button'); bindContext(row, more, (anchor, event) => collectionMenu(c, null, anchor, event)); more.title = `${c.info.name}の設定`; more.setAttribute('aria-label', `${c.info.name}の設定`); row.append(open, more); root.append(row);
      if (expanded) c.item.forEach(item => paintItem(c, item, 1, match));
    }
  }
  if (!root.children.length) root.append(element('div', 'sidebar-empty', search ? '一致する項目なし' : side === 'history' ? '実行履歴なし' : side === 'collections' ? 'コレクションなし' : '環境なし'));
}
function renderSidebar() {
  const root = $('sidebarContent'), previous = root.dataset.side;
  if (previous && previous !== side) {
    sidebarSearch[previous] = $('search').value;
    sidebarScroll[previous] = root.scrollTop;
    $('search').value = sidebarSearch[side];
  }
  const scrollTop = previous === side ? root.scrollTop : sidebarScroll[side];
  renderSidebarSection();
  root.dataset.side = side;
  listSelection?.refresh(); announceSelection(); paintCut();
  root.scrollTop = scrollTop;
  selectPageTab('sidebarTabs', 'data-sidebar', side, 'sidebarContent');
  $('sidebarTitle').textContent = {collections:'コレクション', environments:'環境', history:'実行履歴', scripts:'スクリプト', ribbons:'リボン'}[side];
  studio?.syncView(side);
}
function chooseSidebar(name) {
  side = name;
  renderSidebar();
  studio?.syncView(side);
  saveNavigation();
}
function renderHistoryPage() {
  if (!workspace.history.includes(selectedHistoryEntry)) selectedHistoryEntry = workspace.history.at(-1) || null;
  historyView?.render(selectedHistoryEntry);
}
function openHistoryForEdit(entry) {
  side = 'collections'; chooseEnvironment(entry.environmentId);
  const tab = requestSession.openHistory(entry); selectRequest(tab.id); saveNavigation();
}
function focusTreeItem(collectionId, itemId) {
  const line = [...$('sidebarContent').querySelectorAll('.tree-row')].find(row =>
    row.dataset.collectionId === collectionId && (itemId ? row.dataset.itemId === itemId : !row.dataset.itemId));
  line?.querySelector('.tree-open')?.focus({preventScroll:true});
}
function toggleCollapse(id) {workspace.collapsed ||= []; const at = workspace.collapsed.indexOf(id); if (at < 0) workspace.collapsed.push(id); else workspace.collapsed.splice(at, 1); persist();}
function renderAll() {renderSelection(); renderEnvironments(); renderSidebar(); renderEditor(); renderResponse();}

function canonicalRequestSnapshot(tab) {
  if(!tab?.itemId||requestSession.savedItem(tab))return tab;
  const matches=[];
  for(const collection of workspace.collections)walkItems(collection.item,item=>{if(item._mpId===tab.itemId&&item.request)matches.push(collection._mpId);});
  return matches.length===1?{...tab,collectionId:matches[0]}:tab;
}
function sessionRequestFor(tab) {
  const target=canonicalRequestSnapshot(tab);
  return requestSession.all().find(value=>value.id===target.id||(target.itemId&&value.collectionId===target.collectionId&&value.itemId===target.itemId));
}

function preserveEditingFocus() {
  const current=document.activeElement;
  if (!(current instanceof HTMLElement) || current===document.body) return ()=>{};
  const root=current.closest('#modalBody,#workspacePage,#editorContent,#sidebarContent') || document.body;
  const label=current.getAttribute('aria-label'),placeholder=current.getAttribute('placeholder');
  const matches=node=>node.tagName===current.tagName && (label?node.getAttribute('aria-label')===label:placeholder?node.getAttribute('placeholder')===placeholder:false);
  const ordinal=[...root.querySelectorAll(current.tagName)].filter(matches).indexOf(current);
  const selection={start:current.selectionStart,end:current.selectionEnd,direction:current.selectionDirection};
  const scrolls=[];
  for(let node=current;node;node=node.parentElement)if(node.id)scrolls.push({id:node.id,top:node.scrollTop,left:node.scrollLeft});
  const ownScroll={top:current.scrollTop,left:current.scrollLeft};
  return ()=>{
    if(current.isConnected)return;
    const target=(current.id&&$(current.id)) || [...root.querySelectorAll(current.tagName)].filter(matches)[ordinal];
    if(!target||target.disabled||!target.getClientRects().length)return;
    target.focus({preventScroll:true});
    if(Number.isInteger(selection.start))try{target.setSelectionRange(selection.start,selection.end,selection.direction);}catch{}
    target.scrollTop=ownScroll.top;target.scrollLeft=ownScroll.left;
    for(const entry of scrolls){const node=$(entry.id);if(node){node.scrollTop=entry.top;node.scrollLeft=entry.left;}}
  };
}

function workspaceChanged(output) {
  const flatten=value=>value?.stages?value.stages.flatMap(flatten):value?[value]:[];
  const stages=flatten(output);
  const patches=stages.flatMap(stage=>stage.workspaceWrites||[]),roots=new Set(patches.map(change=>change.path[0]));
  if (!patches.length) {const restore=preserveEditingFocus();studio?.refreshForChanges(output);restore();return;}
  const restoreFocus=preserveEditingFocus(),priorSelectedId=requestSession.selectedId;
  const changed=new Map();
  for (const stage of stages) for (const request of stage.changedRequests||[]) {
    const prior=changed.get(request.id);
    changed.set(request.id,{before:prior?prior.before:request.before,after:request.after});
  }
  const removedDrafts=[];
  for (const [reference,change] of changed) if(change.after===null) {
    if(reference.startsWith('draft:')) {
      const id=reference.slice(6);removedDrafts.push(id);
      requests.get(id)?.abort();requests.delete(id);responses.delete(id);selectedFiles.delete(id);
      revisionStore.remove(reference);studio?.forgetResponse(reference);
    } else {
      const itemId=reference.split(':')[1],matches=[];
      for(const collection of workspace.collections)walkItems(collection.item,item=>{if(item._mpId===itemId&&item.request)matches.push(`${collection._mpId}:${item._mpId}`);});
      if(matches.length===1)studio?.transferResponse(`request:${reference}`,`request:${matches[0]}`);
      else studio?.forgetResponse(`request:${reference}`);
    }
  }
  if(removedDrafts.length)requestSession.remove(removedDrafts);
  const fileShape=request=>({mode:request?.body?.mode,binary:request?.body?.binary,file:request?.body?.file,formdata:request?.body?.formdata});
  for (const tab of requestSession.all()) {
    const reference=tab.collectionId&&tab.itemId?`${tab.collectionId}:${tab.itemId}`:`draft:${tab.id}`;
    if (tab.itemId && !requestSession.savedItem(tab)) {
      const matches=[];
      for (const collection of workspace.collections) walkItems(collection.item,item=>{if(item._mpId===tab.itemId&&item.request)matches.push(collection);});
      if (matches.length===1) tab.collectionId=matches[0]._mpId;
    }
    const alteration=changed.get(reference),saved=requestSession.savedItem(tab);
    const before=alteration?.before || tab.request,after=saved?.request || alteration?.after;
    if ((alteration||saved) && (!after||JSON.stringify(fileShape(before))!==JSON.stringify(fileShape(after)))) selectedFiles.delete(tab.id);
  }
  const requestChanges=roots.has('collections')||roots.has('tabs')?requestSession.syncSaved({preserveEqual:true}):new Set();
  const current=active(),currentRef=current.collectionId&&current.itemId?`${current.collectionId}:${current.itemId}`:`draft:${current.id}`;
  const editorChanged=priorSelectedId!==current.id||requestChanges.has(current.id)||changed.has(currentRef);
  if(roots.has('theme'))setTheme();
  if(roots.has('environments')||roots.has('environmentId'))renderEnvironments();
  if([...roots].some(root=>['collections','tabs','environments','globals','scripts','relations','history','environmentId'].includes(root)))renderSidebar();
  if(editorChanged){renderSelection();renderEditor();renderResponse();}
  else if(roots.has('collections')||roots.has('globals')||roots.has('environments')||roots.has('environmentId'))updateCounts();
  const drawer=settingsDrawer;
  if(drawer&&((drawer.kind==='globals'&&roots.has('globals')) ||
      (drawer.kind==='environment'&&(roots.has('environmentId')||patches.some(change=>change.path[0]==='environments'&&(!change.path[1]||change.path[1].id===drawer.id)))) ||
      (['collection','folder'].includes(drawer.kind)&&patches.some(change=>change.path[0]==='collections'&&(!change.path[1]||change.path[1].id===drawer.collectionId)))))refreshSettingsDrawer();
  studio?.refreshForChanges(output);restoreFocus();
}

function moveTreeItem(intent) {
  revisionStore.capture();
  const result = moveCollectionItem(workspace, intent, moveOptions());
  if (!result.changed) return;
  selectedCollectionId = result.target._mpId;
  if (!result.collection) {
    const parents = intent.targetId ? findItem(result.target, intent.targetId)?.parents || [] : [];
    const reveal = new Set([result.target._mpId, ...parents.map(item=>item._mpId), ...(intent.position==='inside'&&intent.targetId?[intent.targetId]:[])]);
    workspace.collapsed = (workspace.collapsed || []).filter(id=>!reveal.has(id));
    studio.captureContext({collectionId:result.target._mpId,parentId:result.parent===result.target?undefined:result.parent?._mpId});
  }
  requestSession.rememberSelection(); persist(true); renderAll();
  focusTreeItem(result.collection?result.item._mpId:result.target._mpId,result.collection?undefined:result.item._mpId);
}

function newCollection() {
  let name = 'My Collection'; const box = field('Name', input(name, 'Collection name', value => name = value));
  showModal('New collection', box, () => {
    if (!name.trim()) throw new Error('名前を入力してください。');
    const c = {_mpId: uid(), info: {name: name.trim(), schema: SCHEMA}, item: [], variable: []}; workspace.collections.push(c); selectedCollectionId = c._mpId; side = 'collections'; studio?.captureContext({collectionId:c._mpId}); closeModal(); persist(); renderAll();
  }, '作成');
}
function folderChoices(collection) {
  const values = [['', 'コレクション直下']];
  walkItems(collection?.item, (item, parents) => {if (item.item) values.push([item._mpId, [...parents.map(p => p.name), item.name].join(' / ')]);}); return values;
}
async function saveRequest() {
  const tab = active(); const priorKey = requestKey(workspace, tab);
  if (isRelationRequest(tab.request)) relationForRequest(tab.request,tab.name);
  const current = workspace.collections.find(c => c._mpId === tab.collectionId), located = findItem(current, tab.itemId);
  if (located) {
    located.item.name = tab.name; located.item.request = clone(tab.request); located.item.settings = requestSettings(tab.settings); tab.dirty = false;
    const saved = persist(true); renderSelection(); renderSidebar(); renderRequestFooter();
    if (await saved) toast('コレクションに保存しました。'); return;
  }
  let name = tab.name, collectionId = current?._mpId || selectedCollectionId || workspace.collections[0]?._mpId || '', folderId = tab.pendingFolderId || '';
  const box = element('div'); box.append(field('Request name', input(name, 'Request name', value => name = value)));
  const options = workspace.collections.map(c => [c._mpId, c.info.name]); if (!options.length) options.push(['', 'My Collection（新規作成）']);
  const folderSelect = select(folderChoices(workspace.collections.find(c => c._mpId === collectionId)), folderId, value => folderId = value);
  const folderField = field('Folder', folderSelect); folderField.hidden = folderSelect.options.length < 2;
  const collectionSelect = select(options, collectionId, value => {
    collectionId = value; folderId = '';
    folderSelect.replaceChildren(...folderChoices(workspace.collections.find(c => c._mpId === value)).map(([id, label]) => new Option(label, id)));
    folderField.hidden = folderSelect.options.length < 2;
  });
  box.append(field('Collection', collectionSelect), folderField);
  showModal('Save request', box, async () => {
    if (!name.trim()) throw new Error('リクエスト名を入力してください。');
    let collection = workspace.collections.find(c => c._mpId === collectionId);
    if (!collection) {collection = {_mpId: uid(), info: {name: 'My Collection', schema: SCHEMA}, item: [], variable: []}; workspace.collections.push(collection);}
    const parent = findItem(collection, folderId)?.item || collection;
    if (isRelationRequest(tab.request)) relationForRequest(tab.request,name.trim());
    const item = {_mpId: uid(), name: name.trim(), request: clone(tab.request), settings: requestSettings(tab.settings)};
    parent.item.push(item); Object.assign(tab, {name: item.name, collectionId: collection._mpId, itemId: item._mpId, dirty: false}); delete tab.pendingFolderId;
    requestSession.markSaved(tab);
    revisionStore.transfer(priorKey, requestKey(workspace, tab)); studio?.transferResponse(priorKey, requestKey(workspace, tab));
    side = 'collections'; closeModal(); const saved = persist(true); renderAll(); if (await saved) toast('コレクションに保存しました。');
  });
}
function collectionMenu(collection, folder, anchor, event) {
  selectedCollectionId = collection._mpId;
  const owner = folder || collection, name = folder?.name || collection.info.name;
  const actions = [
    {label:'HTTPリクエスト',run:()=>studio.createItem('request',{collectionId:collection._mpId,parentId:folder?._mpId})},
    {label:'リレーション',run:()=>studio.createItem('relation',{collectionId:collection._mpId,parentId:folder?._mpId})},
    {label:'一括試験を作成',run:()=>studio.createTest({collectionId:collection._mpId,parentId:folder?._mpId})},
    {label:'フォルダーを追加',run:()=>studio.createItem('folder',{collectionId:collection._mpId,parentId:folder?._mpId})},
    {label: '変数・認証を編集', run: () => editCollection(collection, folder)},
    {label: '複製', run: () => {
      if (folder) {
        const parent = findItem(collection, folder._mpId)?.parents.at(-1) || collection;
        const copy = duplicateItem(folder); copy.name = copyName(folder.name, parent.item.map(i => i.name)); parent.item.push(copy);
      } else workspace.collections.push(duplicateCollection(collection, workspace.collections.map(c => c.info.name)));
      persist(); renderSidebar(); toast('複製しました。');
    }},
    {label: '変更履歴', run: () => showRevisions(folder ? `folder:${collection._mpId}:${folder._mpId}` : `collection:${collection._mpId}`)},
    ...configurationActions(owner, 'scope')
  ];
  if (!folder) actions.push({label: 'エクスポート', run: () => exportFile(`${name}.postman_collection.json`, exportCollection(collection))});
  actions.push(null, {label: '削除', danger: true, run: async () => {
    if (!await confirmAction(`「${name}」と配下の保存済みリクエストを削除しますか？`)) return;
    if (folder) {const parent = findItem(collection, folder._mpId)?.parents.at(-1) || collection; parent.item = parent.item.filter(item => item._mpId !== folder._mpId);}
    else workspace.collections = workspace.collections.filter(c => c !== collection);
    requestSession.syncSaved(); persist(); renderAll(); refreshSettingsDrawer();
  }}); sidebarMenu(anchor, actions, event);
}
function editCollection(collection, folder = null) {
  const owner = folder || collection; owner.variable = rows(owner.variable);
  const box = element('div');
  const name = input(folder ? owner.name : owner.info.name, 'Name', value => {if (folder) owner.name = value; else owner.info.name = value; settingsChanged(true);});
  const nameField = field('Name', name), nameRow = element('div', 'settings-name-row');
  const more = button('⋯', event => collectionMenu(collection, folder, event.currentTarget), 'icon-button');
  more.setAttribute('aria-label', 'この設定の操作'); nameRow.append(name, more); nameField.append(nameRow); box.append(nameField);
  caption('Variables', box); box.append(kvEditor(owner.variable, settingsChanged));
  caption('Authorization', box).title = '認証値はこのブラウザに平文で保存されます。'; box.append(authEditor(owner, false, settingsChanged));
  showSettings(folder ? 'Folder settings' : 'Collection settings', box, {kind: folder ? 'folder' : 'collection', id: owner._mpId, collectionId: collection._mpId});
}
function editRequestItem(collection, item, anchor, event) {
  const running = requestSession.all().some(tab => tab.collectionId === collection._mpId && tab.itemId === item._mpId && requests.has(tab.id));
  sidebarMenu(anchor, [
    {label: running ? '停止' : isRelationRequest(item.request) ? '実行' : '送信', run: () => {openRequest(collection, item); sendRequest();}},
    ...studio.requestActions(collection,item),
    {label: '変更履歴', run: () => showRevisions(`request:${collection._mpId}:${item._mpId}`)},
    {label: '名前を変更', run: () => renameEntry(`item:${collection._mpId}:${item._mpId}`)},
    {label: '複製', run: () => {const parent = findItem(collection, item._mpId)?.parents.at(-1) || collection; const copy = duplicateItem(item); copy.name = copyName(item.name, parent.item.map(i => i.name)); if(isRelationRequest(copy.request))relationForRequest(copy.request,copy.name); parent.item.push(copy); openRequest(collection, copy); persist();}},
    {label: '設定をコピー', run: () => copyConfiguration({request: item.request, settings: item.settings}, 'request')},
    {label: '設定を貼り付け', disabled: settingsClipboard?.kind !== 'request', run: () => {openRequest(collection, item); const tab = active(); applySettings(tab, 'request', settingsClipboard); tab.settings = requestSettings(tab.settings); selectedFiles.delete(tab.id); touch(); renderEditor();}},
    ...(!isRelationRequest(item.request) ? [{label: 'URLをコピー', run: () => copyText(displayUrl(item.request.url))}] : []),
    {label: '削除', danger: true, run: async () => {if (!await confirmAction(`「${item.name}」を削除しますか？`)) return; const parent = findItem(collection, item._mpId)?.parents.at(-1) || collection; parent.item = parent.item.filter(i => i._mpId !== item._mpId); requestSession.syncSaved(); persist(); renderAll();}}
  ], event);
}
function environmentActions(env, globals) {
  const owner = globals ? {get values() {return workspace.globals;}, set values(value) {workspace.globals = value;}} : env;
  const actions = [{label: '変数を編集', run: () => globals ? editEnvironment(null, true) : chooseEnvironment(env.id, true)}];
  if (!globals) actions.push({label: '複製', run: () => {const copy = duplicateEnvironment(env, workspace.environments.map(e => e.name)); workspace.environments.push(copy); chooseEnvironment(copy.id, true); toast('環境を複製しました。');}});
  actions.push({label: '変更履歴', run: () => showRevisions(globals ? 'globals' : `environment:${env.id}`)}, ...configurationActions(owner, 'environment'), {label: 'エクスポート', run: () => exportEnvironment(env, globals)});
  if (!globals) actions.push(null, {label: '削除', danger: true, run: async () => {
    if (!await confirmAction(`環境「${env.name}」を削除しますか？`)) return;
    workspace.environments = workspace.environments.filter(e => e.id !== env.id); chooseEnvironment(workspace.environmentId === env.id ? '' : workspace.environmentId);
  }}); return actions;
}
function environmentMenu(env, globals, anchor, event) {openItemMenu(anchor,environmentActions(env,globals),event);}
function exportEnvironment(env, globals = false) {
  const name = globals ? 'Globals' : env.name || 'Environment', values = globals ? workspace.globals : env.values;
  exportFile(`${name}.postman_${globals ? 'globals' : 'environment'}.json`, {...(globals ? {} : {id: env.id}), name, values: values.map(v => ({...v, enabled: enabled(v)})), _postman_variable_scope: globals ? 'globals' : 'environment'});
}
function editEnvironment(env, globals = false) {studio.editEnvironment(env, globals);}
function preferencesForArchive() {
  let layout = null;
  try {layout = JSON.parse(storage.getItem('minipost.layout.v1'));} catch {}
  return {layout, sections: expandedSections, navigation: {editor:editorPage, sidebar:side, response:responseView}};
}
async function commitImportedWorkspace(next, layout) {
  try {await storage.save(next, {layout, replace: true});}
  catch (error) {throw new Error('インポートを保存できませんでした。既存のワークスペースは維持しています: ' + error.message);}
}
function saveFullBackup() {
  persist(true);
  exportFile('MiniPost-full-' + new Date().toISOString().slice(0,10) + '.json', exportWorkspace(workspace, preferencesForArchive()));
}
function showArchiveImport(bundle, source = 'ファイル') {
  const parsed = readWorkspaceBundle(bundle);
  const contents = parsed.workspace;
  const box = element('div');
  const intro = element('p', 'input-condition', `${source}
コレクション ${contents.collections.length}件 · 環境 ${contents.environments.length}件 · 変数 ${contents.globals.length}件 · 実行履歴 ${contents.history.length}件`);
  intro.style.whiteSpace = 'pre-wrap';
  const warning = element('p', 'server-warning');
  const describeMode = value => warning.textContent = value === 'replace'
    ? '現在の設定・リクエスト・履歴をバックアップで置き換えます。'
    : '現在の内容を残し、バックアップの項目を追加します。';
  const mode = select([['replace','現在の内容を置き換える'],['merge','現在の内容に追加する']], 'replace', describeMode);
  mode.id = 'importMode'; describeMode(mode.value);
  box.append(intro, field('インポート方式', mode), warning);
  showModal('MiniPost 全体バックアップを取り込む', box, async () => {
    if (studio?.isRunning()) throw new Error('実行中の処理を停止してから取り込んでください。');
    if (mode.value === 'merge') revisionStore.capture();
    const next = mode.value === 'merge' ? mergeWorkspace(clone(workspace), contents) : clone(contents);
    ensureRelationRequests(next);
    if (!next.tabs.some(tab => tab.id === next.activeId)) next.activeId = next.tabs[0]?.id || '';
    // Restore must not depend on saving the old (possibly quota-exhausted) data.
    // Suppress delayed saves and response callbacks until the atomic replacement ends.
    clearTimeout(saveTimer); ++saveSequence; importInProgress = true;
    try {await commitImportedWorkspace(next, mode.value === 'replace' ? parsed.layout : null);}
    catch (error) {importInProgress = false; throw error;}
    workspace = next;
    studio?.reset();
    revisionStore = new RevisionStore(workspace);
    responses.clear(); requests.forEach(x => x.abort()); requests.clear(); selectedFiles.clear();
    closeModal();
    // Recreate layout handlers only once, after the IndexedDB transaction commits.
    window.location.reload();
  }, 'インポートして反映');
}

async function saveToServer() {
  persist(true);
  const savedGeneration = localChangeGeneration;
  const button = $('dataActions'); button.disabled = true;
  try {
    const content = exportWorkspace(workspace, preferencesForArchive(), {copy: false});
    const upload = await prepareWorkspaceUpload(content);
    const response = await fetch('/api/workspace', {method:'POST', ...upload});
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || `HTTP ${response.status}`);
    const newerLocalChanges = localChangeGeneration !== savedGeneration;
    $('serverSaveState').classList.remove('error');
    $('serverSaveState').classList.toggle('saved', !newerLocalChanges);
    $('serverSaveState').textContent = newerLocalChanges ? 'サーバーには未反映' : 'サーバー保存済み';
    toast(newerLocalChanges ? '送信開始時の内容を保存しました。保存中の変更はサーバーに未反映です。' : 'サーバーに保存しました。');
  } catch(error) {
    $('serverSaveState').classList.add('error');
    $('serverSaveState').textContent = 'サーバー保存失敗';
    toast('サーバーへ保存できません: ' + error.message);
  } finally {button.disabled = false;}
}
async function loadFromServer() {
  const button = $('dataActions'), status = $('serverSaveState');
  const previous = {text: status.textContent, className: status.className, generation: localChangeGeneration};
  button.disabled = true; button.setAttribute('aria-busy', 'true');
  status.textContent = 'サーバーから読込中…'; status.className = '';
  try {
    const response = await fetch('/api/workspace', {cache: 'no-store', headers: {Accept: WORKSPACE_ACCEPT}});
    let body;
    try {body = await response.json();}
    catch {throw new Error(`サーバーの応答がJSONではありません（HTTP ${response.status}）。`);}
    if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
    showArchiveImport(body, 'サーバー保存');
    status.textContent = previous.text; status.className = previous.className;
    if (previous.generation !== localChangeGeneration && status.classList.contains('saved')) {status.classList.remove('saved'); status.textContent = 'サーバーには未反映';}
  } catch(error) {
    status.textContent = 'サーバー読込失敗'; status.className = 'error';
    toast('サーバーから読み込めません: ' + error.message);
  } finally {button.disabled = false; button.removeAttribute('aria-busy');}
}
function importDialog(initialFiles = []) {
  let files = [...initialFiles]; const box = element('div'), drop = element('div','import-drop'), fileList = element('div','file-list');
  const picker = element('input'); picker.type = 'file'; picker.accept = '.json,application/json'; picker.multiple = true; picker.hidden = true;
  const folderPicker = element('input'); folderPicker.type = 'file'; folderPicker.multiple = true; folderPicker.setAttribute('webkitdirectory',''); folderPicker.hidden = true;
  const refreshFiles = () => fileList.textContent = files.map(f=>f.webkitRelativePath || f.name).join('\n');
  picker.onchange = () => {files = [...picker.files]; refreshFiles();};
  folderPicker.onchange = () => {files = [...folderPicker.files].filter(f => f.name.toLowerCase().endsWith('.json')); refreshFiles();};
  drop.append(button('JSONファイルを選択',()=>picker.click()),button('フォルダーを選択',()=>folderPicker.click()),picker,folderPicker,fileList);
  drop.ondragover = e => {e.preventDefault();drop.classList.add('dragover');};
  drop.ondragleave = () => drop.classList.remove('dragover');
  drop.ondrop = e => {e.preventDefault();drop.classList.remove('dragover');files=[...e.dataTransfer.files];refreshFiles();};
  const paste = element('textarea','import-paste');paste.placeholder='MiniPost 全体バックアップ / Postman JSON';paste.spellcheck=false;paste.setAttribute('aria-label','インポートJSON');
  box.append(drop,field('JSONを貼り付け',paste));refreshFiles();
  showModal('インポート',box,async()=>{
    if(files.some(file=>file.size>MAX_WORKSPACE_BYTES))throw new Error('ファイルは256 MiB以下にしてください。');
    const inputs = await Promise.all(files.map(async f => ({name:f.name,content:await f.text()})));
    if(paste.value.trim())inputs.push({name:'貼り付けJSON',content:paste.value});
    if(!inputs.length)throw new Error('JSONファイルまたはJSONテキストを指定してください。');
    if(inputs.some(i=>new TextEncoder().encode(i.content).byteLength>MAX_WORKSPACE_BYTES))throw new Error('ファイルは256 MiB以下にしてください。');
    // Validate every file before touching the current workspace.
    const parsed=inputs.map(i=>{
      try {
        const data=JSON.parse(i.content);
        return isWorkspaceBundle(data) ? {name:i.name,kind:'full',data} : {name:i.name,kind:'individual',data:importPostman(data,i.name)};
      }catch(error){throw new Error(i.name+': '+error.message);}
    });
    const full=parsed.filter(x=>x.kind==='full');
    if(full.length) {
      if(parsed.length!==1)throw new Error('全体バックアップは1ファイルずつ読み込んでください。');
      showArchiveImport(full[0].data,full[0].name);
    } else applyImports(parsed.map(x=>x.data));
  },'読み込む');
}
function applyImports(parsed) {
  const collections = parsed.flatMap(p => p.collections), environments = parsed.flatMap(p => p.environments), globals = parsed.flatMap(p => p.globals), warnings = [...new Set(parsed.flatMap(p => p.warnings))];
  workspace.collections.push(...collections); workspace.environments.push(...environments); workspace.globals.push(...globals);
  if (environments.length) workspace.environmentId = environments[0].id;
  let count = 0, first;
  for (const collection of collections) walkItems(collection.item, item => {if (item.request) {count++; first ||= {collection, item};}});
  side = 'collections'; $('search').value = '';
  if (first) openRequest(first.collection, first.item); else {persist(); renderAll();}
  persist(true);
  const box = element('div', 'import-report', `${collections.length} Collections · ${count} Requests\n${environments.length} Environments · ${globals.length} Global variables\n\n読み込みました。既存データは上書きしていません。`);
  if (warnings.length) box.append(element('div', 'warning', '\n' + warnings.join('\n')));
  showModal('インポート完了', box, closeModal, '完了');
}
function bytes(value) {return value < 1024 ? `${value} B` : value < 1048576 ? `${(value / 1024).toFixed(1)} KB` : `${(value / 1048576).toFixed(1)} MB`;}
function currentResponse() {
  const tab = active(), result = responses.get(tab.id) || studio?.responseFor(tab);
  return result || (isRelationRequest(tab.request) ? studio?.relationResponseFor(tab) : null);
}
function responseText(result, mode = responseView) {
  if (!result) return '';
  if (result.type === 'relation') return JSON.stringify(result.run, null, 2);
  if (mode === 'tests') return JSON.stringify(result.assertions || [], null, 2);
  if (result.error) return result.error;
  if (mode === 'headers') return (result.headers || []).map(h => `${h.key}: ${h.value}`).join('\n');
  if (mode === 'cookies') return (result.headers || []).filter(h => h.key.toLowerCase() === 'set-cookie').map(h => h.value).join('\n');
  if (result.body_encoding === 'base64') return `[binary · ${result.content_type || 'application/octet-stream'}]\n\n${result.body}`;
  if (mode === 'pretty') {try {return JSON.stringify(JSON.parse(result.body), null, 2);} catch {}}
  return result.body || '';
}
function codeView(text, json = false, search = '') {
  const pre = element('pre', 'response-code');
  const appendText = (target, value) => {
    if (!search) {target.append(document.createTextNode(value)); return;}
    let pos = 0; const lower = value.toLowerCase(), needle = search.toLowerCase(); let at;
    while ((at = lower.indexOf(needle, pos)) >= 0) {target.append(document.createTextNode(value.slice(pos, at)), element('mark', '', value.slice(at, at + search.length))); pos = at + search.length;}
    target.append(document.createTextNode(value.slice(pos)));
  };
  for (const line of text.split('\n')) {
    const el = element('span', 'code-line');
    if (!json) appendText(el, line);
    else {
      const tokens = /("(?:\\.|[^"\\])*"\s*:?)|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
      let pos = 0;
      for (const match of line.matchAll(tokens)) {
        appendText(el, line.slice(pos, match.index)); const value = match[0];
        const cls = value.startsWith('"') ? /:\s*$/.test(value) ? 'token-key' : 'token-string' : ['true', 'false'].includes(value) ? 'token-boolean' : value === 'null' ? 'token-null' : 'token-number';
        const token = element('span', cls); appendText(token, value); el.append(token); pos = match.index + value.length;
      }
      appendText(el, line.slice(pos));
    }
    pre.append(el);
  }
  return pre;
}
function emptyResponse(title, message) {const box = element('div', 'response-empty'); box.append(element('strong', '', title)); if (message) box.append(element('p', '', message)); return box;}
function renderResponse() {
  const root = $('responseContent'), requestId = active().id, result = currentResponse();
  const relation = result ? result.type === 'relation' : isRelationRequest(active().request);
  const receiving=requests.has(active().id);
  document.querySelector('.response-toolbar').hidden = relation;
  $('downloadResponse').textContent=relation?'結果を保存 ▾':'保存';
  $('downloadResponse').setAttribute('aria-label',relation?'試験結果を保存':'レスポンスを保存');
  for (const id of ['wrapResponse','extractResponse','responseActions']) $(id).hidden = relation;
  if (relation) {
    responsePreview = null;
    $('responseModified').hidden = $('automationError').hidden = true;
    $('responseStatus').className = 'response-status';
    $('responseStatus').textContent = result?.run ? relationStatusLabel(result.run.status) : receiving ? '実行中' : '未実行';
    if (['failed','completed_with_errors'].includes(result?.run?.status)) $('responseStatus').classList.add('error');
    else if (result?.run?.status === 'succeeded') $('responseStatus').classList.add('good');
    $('responseTime').textContent = result?.elapsed_ms != null ? `${result.elapsed_ms} ms` : '';
    $('responseSize').textContent = result?.run?.entries?.length ? `${result.run.entries.length} 処理` : '';
    document.documentElement.dataset.responseEmpty = String(!result && !receiving);
    root.removeAttribute('aria-labelledby'); root.setAttribute('aria-label','実行結果');
    studio?.renderRelationResult(root, result?.run);
    return;
  }
  root.setAttribute('aria-label','受信データ');
  const checks=result?.assertions||[],testsTab=$('response-tab-tests');
  testsTab.hidden=!checks.length;testsTab.textContent=checks.length?`検証 ${checks.filter(check=>check.passed).length}/${checks.length}`:'検証';
  if(responseView==='tests'&&!checks.length&&!receiving)responseView='pretty';
  if(result&&!receiving&&!responsePresentationApplied.has(result)){
    responsePresentationApplied.add(result);
    if(['pretty','raw','headers','cookies','preview'].includes(result.response_view)){responseView=result.response_view;saveNavigation();}
  }
  const preview=Boolean(result&&!result.error&&!receiving&&responseView==='preview'&&result.body_encoding!=='base64'&&/text\/html|image\/svg\+xml/i.test(result.content_type));
  const retainPreview=preview&&responsePreview?.requestId===requestId&&responsePreview.body===result.body&&responsePreview.contentType===result.content_type&&responsePreview.frame.parentElement===root;
  if(!retainPreview){root.replaceChildren();responsePreview=null;}
  $('extractResponse').disabled = !result || Boolean(result.error) || receiving;
  $('responseActions').disabled = !result||Boolean(result.error)||receiving;
  $('responseModified').hidden = !result?.original_response||receiving;
  $('automationError').textContent = result?.automationErrors?.join('\n') || '';
  $('automationError').hidden = !result?.automationErrors?.length;
  document.documentElement.dataset.responseEmpty = String(!result && !requests.has(active().id));
  for (const tab of $('responseTabs').querySelectorAll('[data-response]')) {
    const selected = tab.dataset.response === responseView;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  root.setAttribute('aria-labelledby', 'response-tab-' + responseView);
  $('responseStatus').className = 'response-status'; $('responseTime').textContent = ''; $('responseSize').textContent = '';
  if (requests.has(active().id)) {$('responseStatus').textContent = 'Sending…'; root.append(createTransferView(transfers.get(active().id))); return;}
  if (!result) {$('responseStatus').textContent = '未送信'; return;}
  if (result.error) {$('responseStatus').textContent = result.cancelled ? 'CANCELLED' : result.errorTitle || 'ERROR'; $('responseStatus').classList.add('error'); root.append(responseView==='tests'&&checks.length?createAssertionResults(checks):codeView(result.error)); return;}
  $('responseStatus').textContent = `${result.status} ${result.status_text || ''}`;
  $('responseStatus').classList.add(result.status < 400 ? 'good' : 'error'); $('responseTime').textContent = `${result.elapsed_ms} ms`; $('responseSize').textContent = bytes(result.size);
  const search = $('responseSearch').value;
  if (responseView === 'tests') {
    root.append(createAssertionResults(checks.filter(check=>!search||`${check.name} ${check.path} ${JSON.stringify(check.expected)} ${JSON.stringify(check.actual)} ${check.error||''}`.toLowerCase().includes(search.toLowerCase()))));
  } else if (responseView === 'headers' || responseView === 'cookies') {
    let entries = result.headers || []; if (responseView === 'cookies') entries = entries.filter(h => h.key.toLowerCase() === 'set-cookie');
    entries = entries.filter(h => `${h.key} ${h.value}`.toLowerCase().includes(search.toLowerCase()));
    if (!entries.length) {root.append(emptyResponse(responseView === 'cookies' ? 'Set-Cookieはありません' : '該当するヘッダーはありません', '')); return;}
    const table = element('table', 'kv-table kv-readonly'), head = element('tr'); head.append(element('th', '', 'キー'), element('th', '', '値')); table.append(head);
    for (const h of entries) {const tr = element('tr'); tr.append(element('td', '', h.key), element('td', '', h.value)); table.append(tr);} root.append(table);
  } else if (responseView === 'preview') {
    if (result.body_encoding === 'base64') {root.append(emptyResponse('バイナリレスポンス', result.content_type)); return;}
    if (/text\/html|image\/svg\+xml/i.test(result.content_type)) {
      if(retainPreview)return;
      const frame = createResponsePreview(result.body,{surface:root.closest('.response-panel')});root.append(frame);
      responsePreview={requestId,body:result.body,contentType:result.content_type,frame};
    } else root.append(codeView(responseText(result, 'pretty'), /json/i.test(result.content_type), search));
  } else root.append(codeView(responseText(result), responseView === 'pretty' && /json/i.test(result.content_type), search));
}
async function sendRequest(options={}) {
  const tab = active(); if (requests.has(tab.id)) {transfers.cancelling(tab.id); requests.get(tab.id).abort(); return;}
  const relation = isRelationRequest(tab.request);
  if (relation) relationForRequest(tab.request,tab.name);
  const failedRun=options?.failedRun;
  const snapshot = clone(tab), environmentId = (relation&&!snapshot.request.relation.testPlan?.enabled&&!failedRun&&snapshot.request.relation.environmentId) || workspace.environmentId, controller = new AbortController(); requests.set(tab.id, controller);
  const historyContext = {environmentId, environmentName: workspace.environments.find(env => env.id === environmentId)?.name || '', at: new Date().toISOString()};
  const transfer = relation ? null : transfers.begin(tab.id);
  if (relation) responses.set(tab.id,{type:'relation',run:{relationId:snapshot.request.relation.id,name:snapshot.name,status:'running',entries:[]}});
  else responses.delete(tab.id);
  renderRequestFooter(); renderResponse();
  try {
    const result = await studio.execute(snapshot,{signal:controller.signal,environmentId,failedRun,files:relation ? {} : selectedFiles.snapshot(tab.id,snapshot.request,controller.signal),onProgress:transfer?.update,
      onRelationProgress:run=>{if(requestSession.get(tab.id))responses.set(tab.id,{type:'relation',run});if(active().id===tab.id)renderResponse();}});
    if (requestSession.get(tab.id)) responses.set(tab.id, result);
    workspace.history.push(historyEntry(canonicalRequestSnapshot(snapshot), result, historyContext)); persist();
    if (active().id === tab.id) $('requestInfo').textContent = `${result.type === 'relation' ? 'リレーション' : snapshot.request.method} · ${new Date().toLocaleTimeString()}${result.redirects?.length ? ` · ${result.redirects.length} redirects` : ''}`;
  } catch (error) {
    const cancelled = error.name === 'AbortError';
    const result = relation ? {type:'relation',run:{...(responses.get(tab.id)?.run || {}),relationId:snapshot.request.relation.id,name:snapshot.name,status:cancelled?'cancelled':'failed',entries:responses.get(tab.id)?.run?.entries||[],error:error.message},received_at:new Date().toISOString()}
      : {error: cancelled ? '受信を中止しました。送信先ですでに開始した処理は取り消せません。' : error.message, cancelled, errorTitle: error.title,assertions:error.assertions||[]};
    if (requestSession.get(tab.id)) responses.set(tab.id,result);
    if (!cancelled || relation) {workspace.history.push(historyEntry(canonicalRequestSnapshot(snapshot), relation ? result : error, historyContext)); persist();}
  } finally {transfer?.finish(); requests.delete(tab.id); if (active().id === tab.id) {renderRequestFooter(); renderResponse();} else studio.refreshRunningState(); renderSidebar();}
}
function showRevisions(key) {
  persist(true);
  const row = settingsIndex(workspace).get(key);
  if (!row) return toast('対象の設定がありません。');
  const box = element('div', 'revision-panel'); box.dataset.revisionKey = key;
  const heading = element('div', 'revision-toolbar');
  const name = element('strong', '', row.name || '名前なし'); name.title = row.name || '名前なし'; heading.append(name);
  box.append(heading);
  const entries = workspace.revisions[key] || [];
  if (!entries.length) box.append(element('p', 'empty-state', '変更履歴はまだありません。'));
  for (const entry of [...entries].reverse()) {
    const details = element('details', 'revision-entry'), summary = element('summary', '', `${new Date(entry.at).toLocaleString()} · ${entry.reason} · ${entry.changed.join(', ')}`);
    details.append(summary, element('pre', 'revision-value', JSON.stringify(entry.value, null, 2)), button('この版を復元', async () => {
      if (!await confirmAction('この設定を選んだ版に戻しますか？現在の値は履歴に残ります。', {title:'変更履歴を復元', accept:'復元', danger:false})) return;
      revisionStore.restore(key, entry); requestSession.syncSaved(); for (const draft of requestSession.all()) if (requestKey(workspace, draft) === key) selectedFiles.delete(draft.id); persist(true); renderAll(); studio?.refresh(); showRevisions(key); toast('復元しました。');
    })); box.append(details);
  }
  showModal('変更履歴', box, null, '', 'drawer'); $('cancelModal').textContent = '閉じる';
  const exportButton = button('エクスポート', () => exportFile(`${row.name || 'settings'}.revisions.json`, {key, revisions: workspace.revisions[key] || []}));
  exportButton.setAttribute('aria-label', '履歴をエクスポート'); $('modalTools').append(exportButton);
}
$('requestHistory').onclick = () => showRevisions(requestKey(workspace, active()));
$('send').onclick = sendRequest;
$('addTab').onclick = event => studio.creationMenu(event.currentTarget,event);
$('duplicateRequest').onclick = () => duplicateDraft(active());
$('saveRequest').onclick = saveRequest;
$('saveDraft').onclick = keepDraft;
$('requestName').oninput = () => {active().name = $('requestName').value; touch();};
$('requestType').onchange = () => {
  const tab = active(), type = $('requestType').value;
  if (requests.has(tab.id)) {renderEditor();return;}
  tab.request = normalizeRequest({...newRequest(),...tab.request,type});
  if (type === 'relation') relationForRequest(tab.request,tab.name);
  touchTab(tab);renderEditor();renderResponse();
};
$('method').onchange = () => {active().request.method = $('method').value; $('method').className = `method-${$('method').value}`; touch();};
$('url').oninput = () => {setUrlText(active().request, $('url').value); touch(); renderPane();};
$('environment').onchange = () => chooseEnvironment($('environment').value);
$('search').oninput = renderSidebar;
$('import').onclick = () => importDialog();
$('dataActions').onclick = event => openItemMenu(event.currentTarget, [
  {label:'全体エクスポート',run:saveFullBackup},
  {label:'サーバーへ保存',run:saveToServer},
  {label:'サーバーから読込',run:loadFromServer}
], event);
$('importFiles').onchange = () => importDialog([...$('importFiles').files]);
$('sidebarAdd').onclick = event => studio.creationMenu(event.currentTarget,event);
$('clearHistory').onclick = async () => {if (await confirmAction('実行履歴をすべて削除しますか？')) {workspace.history = []; persist(); renderSidebar();}};
for (const tab of $('editorTabs').querySelectorAll('[data-editor]'))
  tab.onclick = () => selectEditorPage(tab.dataset.editor);
for (const tab of $('responseTabs').querySelectorAll('[data-response]'))
  tab.onclick = () => {responseView = tab.dataset.response; renderResponse(); saveNavigation();};
for (const tab of $('sidebarTabs').querySelectorAll('[data-sidebar]')) tab.onclick = () => chooseSidebar(tab.dataset.sidebar);
bindTabStrip($('editorTabs'), '[role="tab"]');
bindTabStrip($('responseTabs'), '[role="tab"]');
bindTabStrip($('sidebarTabs'), '[role="tab"]');
$('responseSearch').oninput = () => {clearTimeout(responseSearchTimer); responseSearchTimer = setTimeout(renderResponse, 180);};
$('copyResponse').onclick = async () => {const value = responseText(currentResponse()); if (!value) return toast('コピーする結果がありません。'); await copyText(value);};
$('downloadResponse').onclick = event => {
  const result = currentResponse(); if (!result) return toast('保存する結果がありません。');
  if (result.type === 'relation') {
    if(!result.run||result.run.status==='running')return toast('実行の完了後に保存できます。');
    const name=(active().name||'test-results').replace(/[\\/:*?"<>|]/g,'_');
    return openItemMenu(event.currentTarget,[
      {label:'JSON',run:()=>download(name+'.run.json',new Blob([relationRunJson(result.run)],{type:'application/json;charset=utf-8'}))},
      {label:'JUnit XML',run:()=>download(name+'.xml',new Blob([relationRunJUnit(result.run)],{type:'application/xml;charset=utf-8'}))},
      {label:'HTMLレポート',run:()=>download(name+'.report.html',new Blob([relationRunHTML(result.run)],{type:'text/html;charset=utf-8'}))}
    ]);
  }
  if(responseView==='tests'&&result.assertions?.length)return exportFile('test-results.json',result.assertions);
  if (result.error) return toast('保存する結果がありません。');
  const raw = result.body_base64 || (result.body_encoding === 'base64' ? result.body : null);
  const data = raw != null ? Uint8Array.from(atob(raw), c => c.charCodeAt(0)) : result.body;
  const suffix = /json/i.test(result.content_type) ? '.json' : /html/i.test(result.content_type) ? '.html' : result.body_encoding === 'base64' ? '.bin' : '.txt';
  download('response' + suffix, new Blob([data], {type: result.content_type || 'application/octet-stream'}));
};
function setTheme() {document.documentElement.dataset.theme = workspace.theme || 'light';}
$('theme').onclick = () => {workspace.theme = workspace.theme === 'light' ? 'dark' : 'light'; setTheme(); persist();};
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || !$('itemMenu').hidden) return;
  if (event.key === 'F6' && !event.altKey && !event.ctrlKey && !event.metaKey && !$('modal').open) {
    event.preventDefault();
    if ($('navigation').contains(event.target)) {
      workbench.closeNavigation();
      const page = side === 'collections' ? $('exchange') : side === 'history' ? $('historyPage') : $('workspacePage');
      const first = [...page.querySelectorAll('input,textarea,select,button')].find(node => !node.disabled && node.getClientRects().length);
      (first || $('toggleSidebar')).focus();
    } else {
      if ($('toggleSidebar').getAttribute('aria-expanded') !== 'true') $('toggleSidebar').click();
      listSelection.focus();
    }
    return;
  }
  if (event.target instanceof Element && event.target.closest('#customRibbon')) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {event.preventDefault();persist(true);}
    return;
  }
  if (studio?.scriptKeydown(event))return;
  if (['environments','history','scripts','ribbons'].includes(side) && (event.ctrlKey||event.metaKey) && event.key.toLowerCase()==='s' && !$('modal').open) {event.preventDefault();persist(true);return;}
  if (settingsDrawer && $('modal').open && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {event.preventDefault(); persist(true); return;}
  if ($('modal').open && ($('modal').matches(':modal') || $('modal').contains(document.activeElement))) return;
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !['environments','history','scripts','ribbons'].includes(side)) {event.preventDefault(); sendRequest();}
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {event.preventDefault(); saveRequest();}
  if (event.key === 'Escape' && requests.has(active().id)) requests.get(active().id).abort();
});
$('search').addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey) return;
  if (event.key === 'ArrowDown' || event.key === 'Enter') {
    event.preventDefault(); listSelection.focus($('sidebarContent').querySelector('[data-select-id]')?.dataset.selectId);
  }
});
workbench = initWorkbench(storage); bindItemMenu(); bindSurface();
listSelection = bindListSelection($('sidebarContent'), {onDelete:deleteSelection, onChange:announceSelection, onCommand:sidebarCommand});
historyView = createHistoryView($('historyPage'), {edit: openHistoryForEdit, copy: copyText, renderRelation:(root,run)=>studio.renderRelationResult(root,run,{highlight:false})});
studio = initStudio({
  $,element,button,input,select,field,kvEditor,openItemMenu,sidebarMenu,bindContext,showModal,closeModal,persist,toast,
  workspace:()=>workspace,active,side:()=>side,setSide:value=>{side=value;saveNavigation();},
  renderSidebar,renderAll,renderEditor,renderEnvironments,renderHistoryPage,workspaceChanged,closeNavigation:()=>workbench.closeNavigation(),
  chooseEnvironment,environmentMenu,environmentActions,exportEnvironment,showRevisions,exportFile,copyText,newCollection,openRequest,selectRequest,selectEditorPage,touch,touchTab,sendRequest,
  addDraft:(type='http',value={})=>{const tab={...freshTab(),...value,request:value.request||newRequest(type),name:value.name||(type==='relation'?'新しいリレーション':'Untitled request')};side='collections';addTab(tab);$(type==='relation'?'requestName':'url').focus();return tab;},
  ensureRibbonOwner:()=>{const tab=active();if(!requestSession.savedItem(tab)&&requestSession.isTemporary(tab))requestSession.addDraft(tab);return tab;},
  findDraft:(collectionId,itemId)=>requestSession.all().find(t=>t.collectionId===collectionId&&t.itemId===itemId),
  filesFor:(tab,signal)=>selectedFiles.snapshot(sessionRequestFor(tab)?.id,tab.request,signal),
  requestFor:sessionRequestFor,
  hasRunningRequests:()=>requests.size>0,
  hasBackgroundRequests:()=>[...requests.keys()].some(id=>id!==active().id),
  stopBackgroundRequests:()=>{for(const [id,controller] of requests)if(id!==active().id)controller.abort();},
  isRequestRunning:tab=>requestSession.all().some(t=>(t.id===tab.id||(tab.itemId&&t.collectionId===tab.collectionId&&t.itemId===tab.itemId))&&requests.has(t.id)),
  validateRequestReplacement:(tab,request,attachmentRows)=>selectedFiles.validateRows(tab.id,tab.request,request,attachmentRows),
  replaceRequest:(tab,request,attachmentRows)=>{
    selectedFiles.remapRows(tab.id,tab.request,request,attachmentRows);
    tab.request=clone(request);touchTab(tab);if(active().id===tab.id)renderEditor();
  },
  replaceResponse:(tab,response)=>{
    for(const draft of requestSession.all())if(draft.id===tab.id||(tab.itemId&&draft.collectionId===tab.collectionId&&draft.itemId===tab.itemId))responses.set(draft.id,response);
    renderResponse();
  },
  saveTab:tab=>{
    const collection=workspace.collections.find(c=>c._mpId===tab.collectionId),item=findItem(collection,tab.itemId)?.item;
    if(item){item.request=clone(tab.request);for(const draft of requestSession.all())if(draft.collectionId===tab.collectionId&&draft.itemId===tab.itemId)draft.request=clone(tab.request);}
    const editor = requestSession.get(tab.id); if (editor) {editor.request = clone(tab.request); touchTab(editor);} else persist();
    if(active().id===tab.id)renderEditor();
  },
  recordBackground:(tab,response,environmentId)=>{
    const draft=sessionRequestFor(tab);
    if(draft)responses.set(draft.id,response);
    workspace.history.push(historyEntry(canonicalRequestSnapshot(tab),response,{environmentId,environmentName:workspace.environments.find(env=>env.id===environmentId)?.name || ''}));persist();renderSidebar();renderResponse();
  }
});
// Internal editor/response pages are tabbed; only request selection itself stays tab-free.
// All-settings view retains flat spacing and heading disclosure.
setTheme(); bindCollectionDrag($('sidebarContent'),{workspace:()=>workspace,move:moveTreeItem,error:toast});
bindUrlMenu($('url'),{openMenu:openItemMenu,notify:toast,identity:()=>active().id});
bindVariableHover({workspace:()=>workspace,active,primary:()=>studio.primary.rows});
renderAll();
setSaveStatus(recoveryMessage ? '保存データの復元が必要です。' : 'ローカルに保存済み', !!recoveryMessage);
if (migratedRelations) persist(true);
storage.onPreferenceError = () => toast('表示設定を保存できません。入力内容は維持しています。');
if (recoveryMessage || storage.warning) toast(recoveryMessage || storage.warning);
fetch('/api/health').then(r => {if (!r.ok) throw new Error(); $('connectionStatus').replaceChildren(element('span', 'status-dot'), document.createTextNode('Python proxy · connected'));}).catch(() => {$('connectionStatus').textContent = 'Python proxy · 接続できません';});
