/** Saved scripts can be edited at their point of use without changing pages. */
import {createCodeEditor} from './code-editor.mjs';
import {scriptEditorContext} from './script-editor-context.mjs';
import {createActionEditor} from './no-code-editor.mjs';
import {validateActions} from './no-code-actions.mjs';
import {responseMetadata} from './runtime.mjs';
import {scriptRequestCatalog} from './script-host.mjs';
import {SCRIPT_MODES} from './scripts.mjs';

const editors=new Set();
let observer=null;

/** Resolve the current model by ID; never write a captured or deleted object. */
export function updateSavedScriptSource(workspace,id,source,expectedSource){
  if(typeof source!=='string')throw new TypeError('コードは文字列で指定してください。');
  const script=workspace?.scripts?.find(item=>item.id===id);
  if(!script)throw new Error('スクリプトがありません。');
  if(typeof expectedSource==='string'&&script.source!==expectedSource&&script.source!==source)
    throw new Error('別の操作でコードが更新されました。最新の内容を表示します。');
  const changed=script.source!==source;if(changed)script.source=source;
  return {script,changed};
}

export function updateSavedScriptActions(workspace,id,actions,expectedActions){
  validateActions(actions);
  const script=workspace?.scripts?.find(item=>item.id===id);
  if(!script)throw new Error('スクリプトがありません。');
  const before=JSON.stringify(script.actions||[]),after=JSON.stringify(actions);
  if(typeof expectedActions==='string'&&before!==expectedActions&&before!==after)throw new Error('別の操作で手順が更新されました。最新の内容を表示します。');
  const changed=before!==after;if(changed)script.actions=structuredClone(actions);
  return {script,changed};
}

function observeEditors(){
  if(observer||typeof MutationObserver!=='function'||typeof document==='undefined')return;
  observer=new MutationObserver(()=>{
    for(const editor of editors){
      if(editor.element.isConnected)editor.mounted=true;
      else if(editor.mounted)editor.dispose();
    }
  });
  observer.observe(document.documentElement,{childList:true,subtree:true});
}

/** Refresh after model writes, imports, or revision restores. */
export function refreshEmbeddedScriptEditors(workspace){
  for(const editor of [...editors]){
    if(editor.mounted&&!editor.element.isConnected){editor.dispose();continue;}
    if(!workspace||editor.workspace()===workspace)editor.refresh();
  }
}

export function createEmbeddedScriptEditor({workspace,primary,scriptId,persist=()=>{},label='スクリプト',
  intelligenceContext,onError=()=>{}}={}){
  const w=typeof workspace==='function'?workspace:()=>workspace;
  const reference=typeof scriptId==='function'?scriptId:()=>scriptId;
  const element=document.createElement('div');element.className='embedded-script-editor';
  let boundWorkspace=w(),boundId=reference()||'',baseline='',actionsBaseline=null,available=false,disposed=false,deferred=false;
  const current=()=>w()?.scripts?.find(item=>item.id===reference());
  const modeBar=document.createElement('div'),mode=document.createElement('select'),actionHost=document.createElement('div');
  actionHost.className='embedded-script-actions';
  modeBar.className='embedded-script-mode';mode.className='script-mode-selector';mode.setAttribute('aria-label',`${label}の編集形式`);
  for(const [value,text]of SCRIPT_MODES){const option=document.createElement('option');option.value=value;option.textContent=text;mode.append(option);}
  mode.onchange=()=>{
    if(disposed||boundWorkspace!==w()||boundId!==reference()){refresh();return;}
    const script=current();if(!script)return;script.mode=mode.value;script.actions||=[];refreshEmbeddedScriptEditors(w());persist();
  };
  modeBar.append(mode);element.append(modeBar);
  const editor=createCodeEditor({value:current()?.source||'',language:current()?.mode==='python'?'python':'javascript',label,readOnly:!current(),intellisense:true,
    intelligenceContext:()=>{
      const script=current();return intelligenceContext?intelligenceContext(script):scriptEditorContext(w(),primary,{script});
    },
    onChange:source=>{
      if(disposed||!available)return;
      // A picker/model change must not redirect an old editor's input into a
      // different script. A concurrent source update must not be overwritten.
      if(boundWorkspace!==w()||boundId!==reference()){deferred=true;refresh();return;}
      try{
        const result=updateSavedScriptSource(w(),boundId,source,baseline);baseline=result.script.source;
        if(result.changed){refreshEmbeddedScriptEditors(w());persist();}
      }catch(error){deferred=true;refresh();onError(error);}
    }
  });
  element.append(editor.element);
  element.append(actionHost);
  const textarea=editor.textarea;

  function present(){
    element.dataset.scriptId=String(boundId);element.dataset.available=String(available);
    element.hidden=!available;
  }
  function actionContext(){
    const script=current(),context=intelligenceContext?intelligenceContext(script):scriptEditorContext(w(),primary,{script});
    let input;try{input=script?.inputFormat==='text'?script.input:JSON.parse(script?.input||'null');}catch{}
    return {...context,input,response:context.response??(context.rawResponse?responseMetadata(context.rawResponse):null)};
  }
  function renderActions(script,rebound){
    const serialized=JSON.stringify(script?.actions||[]);
    if(!rebound&&serialized===actionsBaseline&&actionHost.firstChild)return;
    actionsBaseline=serialized;const draft=structuredClone(script?.actions||[]),ownerWorkspace=boundWorkspace,ownerId=boundId;
    actionHost.replaceChildren(createActionEditor({actions:draft,context:actionContext,api:{requests:()=>scriptRequestCatalog(w()),scripts:()=>w()?.scripts||[]},onChange:()=>{
      if(disposed||!available)return;
      if(ownerWorkspace!==w()||ownerId!==reference()||current()?.mode!=='actions'){refresh();return;}
      try{
        const result=updateSavedScriptActions(w(),ownerId,draft,actionsBaseline);actionsBaseline=JSON.stringify(result.script.actions||[]);
        if(result.changed){refreshEmbeddedScriptEditors(w());persist();}
      }catch(error){actionsBaseline=null;refresh();onError(error);}
    }}));
  }
  function refresh(){
    if(disposed)return false;
    if(element.isConnected)controller.mounted=true;
    const nextWorkspace=w(),nextId=reference()||'',script=nextWorkspace?.scripts?.find(item=>item.id===nextId);
    const rebound=nextWorkspace!==boundWorkspace||nextId!==boundId,wasAvailable=available;
    if(editor.isComposing){deferred=true;return Boolean(script);}
    if(rebound){boundWorkspace=nextWorkspace;boundId=nextId;}
    available=Boolean(script);
    const selectedMode=script?.mode||'javascript';mode.value=selectedMode;mode.disabled=!available;element.dataset.mode=selectedMode;
    mode.querySelector('option[value="actions"]').disabled=Boolean(script?.kind&&script.kind!=='script');
    const language=selectedMode==='python'?'python':'javascript';if(editor.element.dataset.language!==language)editor.setLanguage(language);
    actionHost.hidden=selectedMode!=='actions';editor.element.hidden=selectedMode==='actions';
    if(selectedMode==='actions')renderActions(script,rebound||available!==wasAvailable);
    editor.setReadOnly(!available);
    baseline=script?.source||'';
    editor.syncValue(baseline,{resetHistory:rebound||available!==wasAvailable});deferred=false;present();return available;
  }
  const compositionEnd=()=>{if(deferred)refresh();};
  textarea.addEventListener('compositionend',compositionEnd);
  function dispose(){
    if(disposed)return;disposed=true;editors.delete(controller);textarea.removeEventListener('compositionend',compositionEnd);editor.dispose();
    if(!editors.size){observer?.disconnect();observer=null;}
  }
  const controller={element,textarea,refresh,dispose,workspace:w,mounted:false,get available(){return available;}};
  editors.add(controller);refresh();observeEditors();
  // Normal callers mount synchronously. Remember that mount so later subtree
  // replacement releases Worker/search resources even without an explicit call.
  queueMicrotask(()=>{if(!disposed&&element.isConnected)controller.mounted=true;});
  return controller;
}
