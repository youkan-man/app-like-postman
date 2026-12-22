/** Standalone script editing, input and results. No selected request is required. */
import {clone} from './core.mjs';
import {newScript,ensureScripts,parseScriptInput,applyScriptWrites,validScriptData,SCRIPT_MODES,SCRIPT_KINDS} from './scripts.mjs';
import {validateScriptLibraryFields} from './script-libraries.mjs';
import {createCodeEditor} from './code-editor.mjs';
import * as scriptRuntime from './script-runner.mjs';
import {makeScriptContext,createScriptHost,formatScriptValue,scriptRequestCatalog} from './script-host.mjs';
import {scriptEditorContext} from './script-editor-context.mjs';
import {confirmAction} from './confirm-dialog.mjs';
import {SCRIPT_API_SECTIONS,searchScriptAPI} from './script-api-reference.mjs';
import {createActionEditor,createAssertionResults,createCallableEditor} from './no-code-editor.mjs';
const {runScript}=scriptRuntime;

// The named fields are another editor for the existing JSON input. Keep text
// literal (including {{braces}}), and preserve negative zero in nested values.
function inputJSON(value){
  if(value===null)return 'null';
  if(typeof value==='number')return Object.is(value,-0)?'-0':JSON.stringify(value);
  if(Array.isArray(value))return '['+value.map(inputJSON).join(',')+']';
  if(typeof value==='object')return '{'+Object.entries(value).map(([key,item])=>JSON.stringify(key)+':'+inputJSON(item)).join(',')+'}';
  return JSON.stringify(value);
}
function argumentFields(script){
  if(script.inputFormat!=='json')return null;
  try{
    const values=JSON.parse(script.input);if(!Array.isArray(values)||!validScriptData({values}))return null;
    return values.map(value=>({source:'literal',path:'',valueType:value===null?'null':typeof value==='number'?'number':typeof value==='boolean'?'boolean':typeof value==='string'?'text':'json',value:value===null?'':typeof value==='string'?value:inputJSON(value)}));
  }catch{return null;}
}
function argumentInput(fields){
  return '['+fields.map((field,index)=>{
    const text=String(field.value??'');
    if(field.valueType==='null')return 'null';
    if(field.valueType==='boolean'){
      if(!['true','false'].includes(text))throw new Error(`引数 ${index+1}: true または false を選択してください。`);
      return text;
    }
    if(field.valueType==='number'){
      if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text.trim())||!Number.isFinite(Number(text)))throw new Error(`引数 ${index+1}: 数値を入力してください。`);
      return inputJSON(Number(text));
    }
    if(field.valueType==='json'){
      let value;try{value=JSON.parse(text);}catch{throw new Error(`引数 ${index+1}: JSONの形式を確認してください。`);}
      if(!validScriptData({value}))throw new Error(`引数 ${index+1}: JSONで表せる値を入力してください。`);
      return inputJSON(value);
    }
    return JSON.stringify(text);
  }).join(',')+']';
}

export function initScriptWorkspace(api) {
  const {$,element:el,button:btn,input,select,field,openItemMenu,bindContext,showModal,closeModal,persist,toast,primary}=api;
  const w=api.workspace,results=new Map(),controllers=new Map(),inputStates=new Map(),inputViews=new Map();
  let selectedId='',paintedId='',logFrame=0,clockTimer=0,returnTarget=null;
  try{for(const [id,view]of Object.entries(JSON.parse(sessionStorage.getItem('minipost.script-input-views.v1')||'{}')))if(['fields','raw'].includes(view))inputViews.set(id,view);}catch{}
  const current=()=>w().scripts.find(script=>script.id===selectedId);
  const changed=()=>persist();
  function selected(){ensureScripts(w());if(!current())selectedId=w().scripts[0]?.id||'';return current();}
  function open(id,{returnTo,returnLabel}={}){returnTarget=typeof returnTo==='function'?{run:returnTo,label:returnLabel||'呼び出し元'}:null;selectedId=id;paintedId='';api.openScripts();}
  function rememberInputView(id,view){inputViews.set(id,view);try{sessionStorage.setItem('minipost.script-input-views.v1',JSON.stringify(Object.fromEntries(inputViews)));}catch{}}
  function create(afterId=null,source='',suggestedName='新しいスクリプト',onCreate=null,options={}){
    let name=suggestedName,mode=SCRIPT_MODES.some(([id])=>id===options.mode)?options.mode:source?'javascript':'actions',kind='script';
    const box=el('div'),modeSelect=select(SCRIPT_MODES,mode,value=>mode=value);
    const kindSelect=select(SCRIPT_KINDS,kind,value=>{kind=value;const actionOption=modeSelect.querySelector('option[value="actions"]');actionOption.disabled=kind!=='script';if(kind!=='script'&&mode==='actions'){mode='javascript';modeSelect.value=mode;}});
    kindSelect.setAttribute('aria-label','作成する種類');modeSelect.setAttribute('aria-label','編集形式');
    box.append(field('スクリプト名',input(name,'スクリプト名',value=>name=value)),field('種類',kindSelect),field('編集形式',modeSelect));
    showModal('スクリプトを作成',box,()=>{
      if(!name.trim())throw new Error('スクリプト名を入力してください。');
      const script=newScript(name.trim(),{mode,kind});script.source=source;if(Array.isArray(options.actions))script.actions=clone(options.actions);
      if(kind==='function'){script.params=['value'];script.input='[null]';if(!source)script.source=mode==='python'?'return value':'return value;';}
      if(kind==='module'){script.entryPoint='identity';script.input='[null]';if(!source)script.source=mode==='python'?'def identity(value):\n    return value\n':'exports.identity = value => value;';}
      const at=w().scripts.findIndex(item=>item.id===afterId);
      w().scripts.splice(at>=0?at+1:w().scripts.length,0,script);
      changed();closeModal();onCreate?.(script);if(options.open!==false)open(script.id,options);else api.renderSidebar();
    },'作成');
  }
  function duplicate(script){const copy={...clone(script),id:newScript().id,name:`${script.name} copy`};w().scripts.splice(w().scripts.indexOf(script)+1,0,copy);changed();open(copy.id);}
  async function remove(script){
    if(!await confirmAction(`「${script.name}」を削除しますか？`))return;
    removeScripts([script]);
  }
  function removeScripts(entries){
    for(const script of entries){
      controllers.get(script.id)?.abort();delete w().revisions?.[`script:${script.id}`];
      results.delete(script.id);inputStates.delete(script.id);inputViews.delete(script.id);
    }
    w().scripts=w().scripts.filter(item=>!entries.includes(item));
    changed();paintedId='';api.renderSidebar();render(true);
  }
  function settings(script){
    let timeout=script.timeoutMs;
    const control=input(timeout,'スクリプト制限時間',value=>timeout=Number(value),'number');control.min='0';control.step='1';
    const box=field('制限時間 ms（0=無制限）',control);
    showModal('実行設定',box,()=>{
      if(!Number.isFinite(timeout)||timeout<0)throw new Error('0以上の数値を入力してください。');
      script.timeoutMs=timeout;changed();closeModal();
    },'保存');
  }
  function downloadText(name,text,type='text/plain;charset=utf-8'){
    const url=URL.createObjectURL(new Blob([text],{type})),link=el('a');link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  function importSource(script){
    const file=el('input');file.type='file';file.accept='.js,.py,.txt,text/javascript,text/x-python,text/plain';
    const workspace=w(),source=script.source;
    file.onchange=async()=>{
      const selectedFile=file.files?.[0];if(!selectedFile)return;
      try{
        const value=await selectedFile.text(),target=w().scripts.find(item=>item.id===script.id);
        if(w()!==workspace||!target||target.source!==source)throw new Error('コードが変更されたため読み込めませんでした。もう一度ファイルを選択してください。');
        target.source=value;target.mode=/\.py$/i.test(selectedFile.name)?'python':/\.m?js$/i.test(selectedFile.name)?'javascript':target.mode==='python'?'python':'javascript';changed();const back=current()?.id===target.id?returnTarget:null;open(target.id,{returnTo:back?.run,returnLabel:back?.label});
      }catch(error){toast(error.message);}
    };file.click();
  }
  function menu(script){return [
    {label:'実行',disabled:controllers.has(script.id),run:()=>{if(current()?.id!==script.id||api.side()!=='scripts')open(script.id);run(script);}},
    ...(controllers.has(script.id)?[{label:'停止',run:()=>controllers.get(script.id)?.abort()}]:[]),
    {label:'実行設定',run:()=>settings(script)},
    {label:'変更履歴',run:()=>api.showRevisions(`script:${script.id}`)},
    {label:'IDをコピー',run:()=>api.copyText(script.id)},
    {label:'コードを読み込む',run:()=>importSource(script)},
    script.mode==='actions'?{label:'操作を書き出す',run:()=>downloadText(`${script.name}.json`,JSON.stringify({kind:'minipost.actions',version:1,actions:script.actions||[]},null,2),'application/json;charset=utf-8')}:{label:'コードを書き出す',run:()=>downloadText(`${script.name}.${script.mode==='python'?'py':'js'}`,script.source,script.mode==='python'?'text/x-python;charset=utf-8':'text/javascript;charset=utf-8')},
    {label:'複製',run:()=>duplicate(script)},
    {label:'スクリプトを追加',run:()=>create(script.id)},
    {label:'削除',danger:true,run:()=>remove(script)}
  ];}
  function sidebar(){
    selected();const root=$('sidebarContent'),query=$('search').value.toLowerCase();root.replaceChildren();
    $('sidebarAdd').hidden=false;$('clearHistory').hidden=true;$('search').placeholder='スクリプトを検索';$('sidebarAdd').setAttribute('aria-label','スクリプトを追加');
    for(const script of w().scripts.filter(item=>item.name.toLowerCase().includes(query))){
      const row=el('div',`tree-row${script.id===selectedId?' selected':''}`);row.dataset.scriptId=script.id;row.dataset.selectId='scripts:'+script.id;
      const name=btn(script.name,()=>open(script.id),'tree-open'),more=btn('⋯',()=>{},'icon-button');name.title=script.name;more.setAttribute('aria-label',`${script.name}の操作`);
      const type=el('span','script-definition-badge',script.kind==='function'?'ƒ':script.kind==='module'?'M':script.mode==='python'?'Py':'');type.title=`${SCRIPT_KINDS.find(([id])=>id===(script.kind||'script'))?.[1]||'スクリプト'} · ${script.mode==='python'?'Python':script.mode==='actions'?'操作':'JavaScript'}`;type.hidden=!type.textContent;
      row.append(type,name,more);bindContext(row,more,(anchor,event)=>api.sidebarMenu(anchor,menu(script),event));root.append(row);
    }
    if(!root.children.length)root.append(el('p','sidebar-empty',query?'一致する項目なし':'スクリプトはありません'));
  }
  function reference(){
    const box=el('div','script-reference'),toolbar=el('div','script-reference-toolbar'),results=el('div','script-reference-results');
    let query='',category='';
    const search=input('','APIを検索',value=>{query=value;paint();},'search');search.id='scriptApiSearch';search.placeholder='API名や目的で検索';
    const categories=select([['','すべてのカテゴリ'],...SCRIPT_API_SECTIONS.map(section=>[section.id,section.title])],'',value=>{category=value;paint();});
    categories.id='scriptApiCategory';categories.setAttribute('aria-label','APIカテゴリ');
    const count=el('p','script-reference-count');count.id='scriptApiCount';count.setAttribute('role','status');count.setAttribute('aria-live','polite');
    results.id='scriptApiResults';toolbar.append(field('検索',search),field('カテゴリ',categories));box.append(toolbar,count,results);
    function paint(){
      const sections=searchScriptAPI(query,category);results.replaceChildren();
      count.textContent=`${sections.reduce((total,section)=>total+section.entries.length,0)}件`;
      for(const section of sections){
        const group=el('section','script-api-section');group.dataset.category=section.id;group.append(el('h3','',section.title));
        const list=el('dl');for(const [name,description]of section.entries){const entry=el('div','script-api-entry');entry.append(el('dt','',name),el('dd','',description));list.append(entry);}group.append(list);results.append(group);
      }
      if(!sections.length)results.append(el('p','script-reference-empty','一致するAPIはありません'));
    }
    paint();showModal('スクリプトAPI',box,null);search.focus();
  }
  function sharedData(){
    let text=JSON.stringify(w().scriptData,null,2);
    const editor=createCodeEditor({value:text,language:'json',label:'スクリプト共有データ',onChange:value=>text=value});
    showModal('共有データ',editor.element,()=>{
      if(controllers.size)throw new Error('実行中のスクリプトを停止してから変更してください。');
      let data;try{data=JSON.parse(text);}catch{throw new Error('JSONの形式を確認してください。');}
      if(!validScriptData(data))throw new Error('共有データはJSONオブジェクトで指定してください。');
      w().scriptData=data;changed();closeModal();
    },'保存');
  }
  function render(force=false){
    const script=selected(),page=$('workspacePage');
    if(!force&&paintedId===(script?.id||'empty')&&page.querySelector('.scripts-page')){paintResult();return;}
    paintedId=script?.id||'empty';page.replaceChildren();
    const body=el('div','scripts-page');page.append(body);
    if(!script){const empty=el('div','workspace-empty');empty.append(el('h1','','スクリプト'),btn('スクリプトを作成',()=>create(),'button primary'));body.append(empty);return;}
    scriptRuntime.prepareScriptRuntime?.({python:script.mode==='python'})?.catch(()=>{});
    const heading=el('div','standalone-script-heading');
    if(returnTarget){const target=returnTarget,back=btn('← 呼び出し元',()=>{returnTarget=null;target.run();},'button script-return');back.title=target.label;back.setAttribute('aria-label','呼び出し元に戻る');heading.append(back);}
    const name=input(script.name,'スクリプト名',value=>{script.name=value;changed();api.renderSidebar();});name.className='standalone-script-name';
    const mode=select(SCRIPT_MODES.filter(([id])=>id!=='actions'||!script.kind||script.kind==='script'),script.mode||'javascript',value=>{script.mode=value;script.actions||=[];changed();render(true);});mode.className='script-mode-selector';mode.setAttribute('aria-label','スクリプトの編集形式');
    const runButton=btn('実行',()=>run(script),'button primary');runButton.id='runStandaloneScript';runButton.title='実行（Ctrl / ⌘ + Enter）';
    const stop=btn('停止',()=>controllers.get(script.id)?.abort(),'button');stop.id='stopStandaloneScript';
    const state=el('span','standalone-script-status');state.id='standaloneScriptStatus';state.setAttribute('role','status');
    const timing=el('span','standalone-script-timing'),duration=el('span','standalone-script-duration'),phase=el('span','standalone-script-phase');phase.id='standaloneScriptPhase';duration.id='standaloneScriptDuration';duration.setAttribute('aria-label','実行時間');duration.title='実行開始から完了まで';timing.append(state,phase,duration);
    const actions=btn('⋯',event=>openItemMenu(event.currentTarget,[...menu(script),null,{label:'共有データ',run:sharedData},{label:'APIリファレンス',run:reference}]),'icon-button');actions.setAttribute('aria-label','スクリプトの操作');
    heading.append(name,mode,timing,runButton,stop,actions);body.append(heading);
    let refreshInput=()=>{};
    const definition=el('div','script-definition-settings'),kind=select(SCRIPT_KINDS,script.kind||'script',value=>{
      script.kind=value;inputStates.delete(script.id);if(value!=='script'&&script.mode==='actions')script.mode='javascript';if(value==='function')script.params||=[];if(value==='module')script.entryPoint||='';changed();render(true);api.renderSidebar();
    });kind.setAttribute('aria-label','スクリプトの種類');definition.append(field('種類',kind));
    if(script.kind==='function'){
      const params=input((script.params||[]).join(', '),'関数の引数名',value=>{
        const next=value.split(',').map(name=>name.trim()).filter(Boolean);
        try{validateScriptLibraryFields({...script,params:next});params.setCustomValidity('');params.removeAttribute('aria-invalid');script.params=next;changed();refreshInput();}
        catch(error){params.setCustomValidity(error.message);params.setAttribute('aria-invalid','true');}
      });params.placeholder='value, options';definition.append(field('引数名（カンマ区切り）',params));
    }
    body.append(definition);
    const grid=el('div','standalone-script-grid'),code=el('section','standalone-script-code');
    grid.dataset.mode=script.mode||'javascript';grid.dataset.kind=script.kind||'script';
    if(script.mode==='actions')code.append(createActionEditor({actions:script.actions||=[],onChange:changed,
      context:()=>{let payload;try{payload=parseScriptInput(script);}catch{}return makeScriptContext(w(),primary,{input:payload,scriptId:script.id,ribbonOwner:api.active?.()});},
      api:{requests:()=>scriptRequestCatalog(w()),scripts:()=>w().scripts,openScript:open}}));
    else{const sourceEditor=createCodeEditor({value:script.source,language:script.mode==='python'?'python':'javascript',intellisense:true,intelligenceContext:()=>scriptEditorContext(w(),primary,{script,ribbonOwner:api.active?.()}),label:'スクリプトのコード',onChange:value=>{script.source=value;changed();}}).element;sourceEditor.addEventListener('focusout',()=>requestAnimationFrame(()=>{if(!sourceEditor.contains(document.activeElement))refreshInput();}));code.append(sourceEditor);}
    const io=el('div','standalone-script-io'),inputSection=el('section','script-input-section'),inputHeading=el('div','script-section-heading');
    const callable=script.kind==='function'||script.kind==='module',raw=el('div','script-input-raw'),argumentHost=el('div','script-input-arguments'),inputError=el('p','script-input-error');inputError.hidden=true;inputError.setAttribute('role','alert');
    let editor,callableEditor,viewSelect,inputState;
    if(callable){
      inputState=inputStates.get(script.id);
      if(!inputState||inputState.kind!==script.kind||inputState.input!==script.input||inputState.inputFormat!==script.inputFormat||inputState.entryPoint!==(script.entryPoint||'')){
        const fields=argumentFields(script);
        inputState={kind:script.kind,input:script.input,inputFormat:script.inputFormat,entryPoint:script.entryPoint||'',view:fields&&inputViews.get(script.id)!=='raw'?'fields':'raw',call:{moduleRef:script.id,functionName:script.entryPoint||'',arguments:fields||[]},fieldError:'',entryError:''};inputStates.set(script.id,inputState);
      }
    }
    const inputMessage=message=>{inputError.textContent=message;inputError.hidden=!message;};
    const rememberInput=()=>{if(inputState){inputState.input=script.input;inputState.inputFormat=script.inputFormat;inputState.entryPoint=script.entryPoint||'';}};
    const fitInput=()=>editor?.element.style.setProperty('--script-input-lines',String(Math.max(3,String(script.input).split('\n').length)));
    editor=createCodeEditor({value:script.input,language:script.inputFormat==='json'?'json':'text',label:'スクリプトの入力',onChange:value=>{script.input=value;if(inputState){inputState.fieldError='';inputState.call.arguments=argumentFields(script)||[];rememberInput();}fitInput();inputMessage('');changed();}});fitInput();raw.append(editor.element);
    // Synchronize the alternate editor without focusing it or sending another
    // user-input event that would replace the live argument objects.
    const setInputEditor=value=>editor.syncValue(value);
    const format=select([['json','JSON'],['text','テキスト']],script.inputFormat,value=>{script.inputFormat=value;editor.setLanguage(value);if(inputState){inputState.fieldError='';inputState.call.arguments=argumentFields(script)||[];rememberInput();}inputMessage('');changed();});format.setAttribute('aria-label','入力形式');
    function paintInput(){
      const fields=callable&&inputState.view==='fields',listOnly=script.kind==='module'&&!inputState.call.functionName;
      raw.hidden=fields||listOnly;format.hidden=fields||listOnly;if(viewSelect){viewSelect.value=inputState.view;viewSelect.hidden=listOnly;}
      inputMessage(!callable?'':listOnly?inputState.entryError:inputState.entryError||inputState.fieldError);
      inputSection.dataset.view=fields?'fields':'raw';
    }
    function updateFromFields(){
      const call=inputState.call;
      try{
        if(script.kind==='module')validateScriptLibraryFields({...script,entryPoint:call.functionName});
        inputState.entryError='';if(script.kind==='module'&&script.entryPoint!==call.functionName){script.entryPoint=call.functionName;rememberInput();changed();}
      }catch(error){inputState.entryError=error.message;}
      if(inputState.view==='fields'){
        try{const value=argumentInput(call.arguments);inputState.fieldError='';if(script.input!==value||script.inputFormat!=='json'){script.input=value;script.inputFormat='json';setInputEditor(value);editor.setLanguage('json');format.value='json';fitInput();rememberInput();changed();}}
        catch(error){inputState.fieldError=error.message;}
      }
      paintInput();
    }
    if(callable){
      viewSelect=select([['fields','引数を指定'],['raw','JSON / テキスト']],inputState.view,next=>{
        if(next==='fields'){
          const fields=argumentFields(script);
          if(!fields){viewSelect.value='raw';inputMessage('引数を指定するにはJSON配列を入力してください。現在の入力は保持しています。');return;}
          inputState.call.arguments=fields;
        }else if(inputState.fieldError){viewSelect.value='fields';inputMessage(inputState.fieldError);inputSection.querySelector('[aria-invalid="true"]')?.focus();return;}
        inputState.view=next;inputState.fieldError='';rememberInputView(script.id,next);callableEditor.refresh();paintInput();
      });viewSelect.setAttribute('aria-label','引数の編集方法');
      callableEditor=createCallableEditor({call:inputState.call,onChange:updateFromFields,api:{scripts:()=>w().scripts},label:'単体実行',showTarget:false,showResult:false,showArguments:()=>inputState.view==='fields',sources:['literal'],allowTemplates:false,emptyFunctionLabel:'公開一覧を表示'});
      argumentHost.append(callableEditor);
      refreshInput=()=>{if(argumentHost.isConnected){callableEditor.refresh();paintInput();}};
    }
    const useRawInput=()=>{if(inputState){inputState.view='raw';inputState.fieldError='';inputState.call.arguments=argumentFields(script)||[];rememberInput();rememberInputView(script.id,'raw');callableEditor.refresh();}paintInput();};
    const file=el('input');file.type='file';file.hidden=true;file.setAttribute('aria-label','入力ファイル');
    file.onchange=async()=>{const selectedFile=file.files?.[0];if(!selectedFile)return;try{const text=await selectedFile.text();script.input=text;setInputEditor(text);fitInput();useRawInput();changed();}catch(error){toast(error.message);}finally{file.value='';}};
    const inputMore=btn('⋯',event=>openItemMenu(event.currentTarget,[{label:'ファイルから入力',run:()=>file.click()},{label:'入力をコピー',run:()=>api.copyText(script.input)}]),'icon-button');inputMore.setAttribute('aria-label','入力の操作');
    inputHeading.append(el('h2','',callable?'引数':'入力'));if(viewSelect)inputHeading.append(viewSelect);inputHeading.append(format,inputMore);inputSection.append(inputHeading,argumentHost,raw,inputError,file);paintInput();
    const output=el('section','script-output'),outputHeading=el('div','script-section-heading');
    const outputMore=btn('⋯',event=>openItemMenu(event.currentTarget,[
      {label:'結果をコピー',disabled:!results.has(script.id),run:()=>api.copyText($('standaloneScriptResult').textContent)},
      {label:'結果を保存',disabled:results.get(script.id)?.state!=='success',run:()=>{const result=results.get(script.id)?.result;downloadText(`${script.name}.${typeof result==='string'?'txt':'json'}`,formatScriptValue(result));}},
      {label:'結果を入力に使う',disabled:results.get(script.id)?.state!=='success'||!validScriptData({value:results.get(script.id)?.result}),run:()=>{const result=results.get(script.id).result;script.inputFormat=typeof result==='string'?'text':'json';script.input=formatScriptValue(result);format.value=script.inputFormat;editor.setLanguage(script.inputFormat);setInputEditor(script.input);fitInput();useRawInput();changed();}}
    ]),'icon-button');outputMore.setAttribute('aria-label','結果の操作');
    outputHeading.append(el('h2','','結果'),outputMore);
    const result=el('pre','standalone-script-result');result.id='standaloneScriptResult';result.tabIndex=0;output.append(outputHeading,result);
    const logSection=el('section','script-log-section'),logHeading=el('div','script-section-heading'),log=el('pre','standalone-script-log');log.id='standaloneScriptLog';log.tabIndex=0;
    logHeading.append(el('h2','','ログ'),btn('コピー',()=>api.copyText(log.textContent),'text-button'));logSection.append(logHeading,log);
    const checks=el('section','script-check-results');checks.id='standaloneScriptChecks';
    io.append(inputSection,output,checks,logSection);grid.append(code,io);body.append(grid);paintResult();
  }
  function paintResult(){
    if(api.side()!=='scripts')return;
    const script=current(),status=$('standaloneScriptStatus');if(!script||!status)return;
    const entry=results.get(script.id)||{state:'idle',logs:[]};
    status.dataset.state=entry.state;status.textContent={idle:'未実行',running:'実行中',success:'完了',error:'エラー',stopped:'停止'}[entry.state];
    const phase=$('standaloneScriptPhase');phase.textContent=entry.state==='running'&&entry.phase==='preparing'?'準備中':'';phase.hidden=!phase.textContent;paintElapsed();
    $('runStandaloneScript').hidden=entry.state==='running';$('stopStandaloneScript').hidden=entry.state!=='running';
    const updateText=(node,value,followTail=false)=>{
      const previous=node.textContent;if(previous===value)return;
      const top=node.scrollTop,left=node.scrollLeft,atBottom=node.scrollHeight-node.clientHeight-top<=1;
      // Append to the same text node while a script streams output. Replacing
      // that node discards the reader's selection even when its offsets match.
      if(previous&&value.startsWith(previous)&&node.childNodes.length===1&&node.firstChild.nodeType===3)node.firstChild.appendData(value.slice(previous.length));
      else node.textContent=value;
      node.scrollTop=followTail&&atBottom?node.scrollHeight:top;node.scrollLeft=left;
    };
    const result=$('standaloneScriptResult');updateText(result,entry.error|| (entry.state==='success'?formatScriptValue(entry.result):''));
    result.closest('.script-output').hidden=entry.state!=='success'&&!entry.error;
    const log=$('standaloneScriptLog');
    log.closest('.script-log-section').hidden=!entry.logs.length;
    updateText(log,entry.logs.map(line=>`${line.level==='warn'?'WARN ':line.level==='error'?'ERROR ':''}${line.message}`).join('\n'),true);
    const checks=$('standaloneScriptChecks');checks.hidden=!entry.assertions?.length;
    const view=checks.firstElementChild;
    if(view?.updateAssertions)view.updateAssertions(entry.assertions||[]);
    else checks.replaceChildren(createAssertionResults(entry.assertions||[]));
  }
  function paintElapsed(){
    if(api.side()!=='scripts')return;
    const duration=$('standaloneScriptDuration'),entry=results.get(selectedId);if(!duration)return;
    duration.hidden=entry?.startedAt===undefined;if(duration.hidden)return;
    const elapsed=entry.durationMs??Math.max(0,performance.now()-entry.startedAt);
    duration.textContent=elapsed<1000?`${Math.round(elapsed)} ms`:`${(elapsed/1000).toFixed(1)} s`;
  }
  function updateClock(){
    if(controllers.size&&!clockTimer)clockTimer=setInterval(paintElapsed,100);
    if(!controllers.size&&clockTimer){clearInterval(clockTimer);clockTimer=0;}
  }
  function scheduleLog(){if(logFrame)return;logFrame=requestAnimationFrame(()=>{logFrame=0;paintResult();});}
  async function run(script=current()){
    if(!script||controllers.has(script.id))return;
    const listOnly=script.kind==='module'&&!script.entryPoint;
    if(current()?.id===script.id){
      const invalid=[...($('workspacePage')?.querySelectorAll('.script-definition-settings input:invalid,.script-input-section input:invalid,.script-input-section select:invalid')||[])].find(control=>control.getClientRects().length);
      if(invalid){invalid.reportValidity();invalid.focus();return;}
      const state=inputStates.get(script.id),message=state?.entryError||(!listOnly&&state?.view==='fields'?state.fieldError:'');
      if(message){toast(message);$('workspacePage')?.querySelector('.script-input-section [aria-invalid="true"]')?.focus();return;}
    }
    const record={state:'running',logs:[],assertions:[],result:undefined,error:'',startedAt:performance.now(),phase:'preparing'};results.set(script.id,record);
    const control=new AbortController();controllers.set(script.id,control);updateClock();api.runningChanged();paintResult();
    const target=w(),environmentId=target.environmentId,environment=target.environments.find(env=>env.id===environmentId);
    try{
      const payload=listOnly?null:parseScriptInput(script),snapshot=clone(script);
      const ribbonOwner=api.active?.();
      const context=makeScriptContext(target,primary,{input:payload,scriptId:script.id,environmentId,ribbonOwner});
      const host=createScriptHost({workspace:target,primary,environmentId,filesFor:api.filesFor,getResponses:api.getResponses,runRelation:api.runScriptRelation,onResponse:api.recordResponse});
      const output=await runScript(snapshot.source,context,{signal:control.signal,timeoutMs:snapshot.timeoutMs,onPhase:({phase})=>{record.phase=phase;paintResult();},onCall:host,onLog:line=>{record.logs.push(line);scheduleLog();},onAssertion:row=>{record.assertions.push(row);scheduleLog();}});
      if(control.signal.aborted)throw new DOMException('スクリプトを停止しました。','AbortError');
      if(w()!==target)throw new Error('ワークスペースが変更されたため、処理結果を反映できません。');
      const saved=applyScriptWrites(target,primary,environment,output);if(saved)persist();
      record.state='success';record.result=output.result;record.logs=output.logs || record.logs;record.assertions=output.assertions||record.assertions;
      api.workspaceChanged?.(output);
    }catch(error){record.state=error.name==='AbortError'?'stopped':'error';record.error=error.message;if(error.logs?.length)record.logs=error.logs;if(error.assertions)record.assertions=error.assertions;}
    finally{record.durationMs=Math.max(0,performance.now()-record.startedAt);controllers.delete(script.id);updateClock();api.runningChanged();paintResult();}
  }
  function keydown(event){
    if(api.side()!=='scripts'||$('modal').open)return false;
    if((event.ctrlKey||event.metaKey)&&event.key==='Enter'){event.preventDefault();run();return true;}
    if(event.key==='Escape'&&controllers.has(selectedId)){event.preventDefault();controllers.get(selectedId).abort();return true;}
    return false;
  }
  function refreshForChanges(output){
    const flatten=value=>value?.stages?value.stages.flatMap(flatten):value?[value]:[];
    const changed=flatten(output).some(stage=>(stage.workspaceWrites||[]).some(change=>change.path[0]==='scripts'&&(change.kind!=='order'||change.path.length>1)&&(!change.path[1]||change.path[1].id===selectedId)));
    if(changed){paintedId='';render(true);}else paintResult();
  }
  ensureScripts(w());
  return {open,create,sidebar,render,run,removeScripts,keydown,reference,sharedData,refreshForChanges,isRunning:()=>controllers.size>0,
    stop(){for(const control of controllers.values())control.abort();},
    reset(){selectedId='';paintedId='';returnTarget=null;results.clear();inputStates.clear();ensureScripts(w());},invalidate(){paintedId='';}};
}
