/** Form editors shared by scripts, request hooks and relation test steps. */
import {bindRowKeys, openItemMenu} from './workbench.mjs';
import {ASSERTION_OPERATORS,VALUE_SOURCES,VALUE_TYPES,resolveValue} from './test-assertions.mjs';
import {callableMembers,callableSignature,prepareCallArguments,argumentValue,loadCallableCatalog} from './script-callables.mjs';
import {validateScriptLibraryFields} from './script-libraries.mjs';

const uid=()=>globalThis.crypto?.randomUUID?.()||`action-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const sourceNames=new Map(VALUE_SOURCES);
const node=(tag,className='',text)=>{const element=document.createElement(tag);element.className=className;if(text!==undefined)element.textContent=text;return element;};
const input=(value,label,changed)=>{const element=node('input');element.type='text';element.value=value??'';element.setAttribute('aria-label',label);element.title=label;element.oninput=()=>changed(element.value);return element;};
const select=(options,value,label,changed)=>{const element=node('select');element.setAttribute('aria-label',label);element.title=label;for(const [id,text]of options){const option=node('option','',text);option.value=id;element.append(option);}element.value=value;element.onchange=()=>changed(element.value);return element;};
const button=(text,label,run)=>{const element=node('button','nc-button',text);element.type='button';element.setAttribute('aria-label',label);element.title=label;element.onclick=run;return element;};
const field=(text,control,className='')=>{const label=node('label',`nc-field ${className}`);label.append(node('span','nc-field-label',text),control);return label;};
const checkbox=(value,label,changed)=>{const element=node('input','nc-enabled');element.type='checkbox';element.checked=value;element.setAttribute('aria-label',label);element.title=label;element.onchange=()=>changed(element.checked);return element;};
const contextValue=context=>typeof context==='function'?context():context||{};
const display=value=>value===undefined?'—':typeof value==='string'?value:JSON.stringify(value);

// Catalogs arrive asynchronously. Repainting a form must not steal the caret
// from a value that the user has already started editing.
function preserveFormFocus(root) {
  const active=document.activeElement;
  if(!root.contains(active))return ()=>{};
  const label=active.getAttribute('aria-label'),tag=active.tagName;
  let start,end,direction;
  try{start=active.selectionStart;end=active.selectionEnd;direction=active.selectionDirection;}catch{}
  return ()=>{
    if(active.isConnected)return;
    const next=[...root.querySelectorAll('[aria-label]')].find(element=>element.tagName===tag&&element.getAttribute('aria-label')===label);
    if(!next||!next.getClientRects().length)return;
    next.focus({preventScroll:true});
    if(typeof start==='number')try{next.setSelectionRange(start,end,direction);}catch{}
  };
}

function literalInputError(value,allowTemplates) {
  if(value.source!=='literal'||value.valueType==='text'||value.valueType==='null')return '';
  const raw=String(value.value??'');
  if(allowTemplates&&/\{\{\s*[^{}]+?\s*\}\}/u.test(raw))return '';
  try{
    // A standalone argument is literal JSON; {{text}} inside a JSON string
    // must not acquire request-template semantics while editing it.
    if(!allowTemplates&&value.valueType==='json')JSON.parse(raw,(_,item)=>{
      if(typeof item==='number'&&!Number.isFinite(item))throw new Error();
      return item;
    });
    else resolveValue(value);
    return '';
  }catch{return value.valueType==='json'?'有効なJSONを入力してください。':value.valueType==='number'?'有限の数値を入力してください。':'true または false を選択してください。';}
}

function pathEditor(model,changed,{context,api,label='参照する項目'}={}) {
  const root=node('span','nc-path'),control=input(model.path||'',label,value=>{model.path=value;changed();}),list=node('datalist');
  list.id='nc-path-'+uid();control.setAttribute('list',list.id);control.placeholder=model.source==='response'?'/body/id':'変数名・項目';
  function suggestions(){
    list.replaceChildren();let count=0;
    const escape=key=>String(key).replace(/~/g,'~0').replace(/\//g,'~1');
    function add(path,value){if(count++>=400)return;const option=node('option');option.value=path;option.label=display(value)?.slice(0,90)||'';list.append(option);}
    function walk(value,path='',depth=0){
      if(count>=400||depth>12)return;
      if(path)add(path,value);
      if(value&&typeof value==='object'){
        if(Array.isArray(value))add(path+'/length',value.length);
        for(const [key,child]of Object.entries(value))walk(child,path+'/'+escape(key),depth+1);
      }
    }
    let source;try{source=contextValue(context)[model.source];}catch{return;}
    if(['primary','variables','environment','globals','data'].includes(model.source)){
      for(const [key,value]of Object.entries(source||{}))add(key,value);
    }else walk(source);
  }
  control.onfocus=suggestions;suggestions();root.append(control,list);
  if(model.source==='response'&&typeof api?.pickResponsePath==='function')root.append(button('…','レスポンス要素を選択',()=>api.pickResponsePath(path=>{model.path=path;control.value=path;changed();})));
  return root;
}

/** Mutates ValueSpec in place; sources is an optional array of source IDs. */
export function createValueEditor({value,onChange=()=>{},sources,context,api,label='値',compact=false,allowTemplates=true}={}) {
  const root=node('div','nc-value-editor'+(compact?' nc-value-compact':''));
  value.source??='literal';value.path??='';value.valueType??='text';if(!Object.hasOwn(value,'value'))value.value='';
  const choices=(sources||VALUE_SOURCES.map(([id])=>id)).map(id=>[id,sourceNames.get(id)||id]);
  if(!choices.some(([id])=>id===value.source))choices.push([value.source,sourceNames.get(value.source)||value.source]);
  let valueControl;
  const error=node('span','nc-value-error');error.id='nc-value-error-'+uid();error.hidden=true;
  const validate=()=>{
    const message=literalInputError(value,allowTemplates);
    error.textContent=message;error.hidden=!message;
    if(valueControl){
      valueControl.setCustomValidity(message);
      if(message){valueControl.setAttribute('aria-invalid','true');valueControl.setAttribute('aria-describedby',error.id);}
      else{valueControl.removeAttribute('aria-invalid');valueControl.removeAttribute('aria-describedby');}
    }
  };
  const changed=()=>{validate();onChange(value);};
  const source=select(choices,value.source,label+'の参照元',next=>{value.source=next;drawValue();changed();});
  if(choices.length>1)root.append(field('参照元',source,'nc-source'));
  else if(value.source==='literal')root.classList.add('nc-value-literal');
  const content=node('div','nc-value-content');root.append(content,error);
  function drawValue(){
    const restore=preserveFormFocus(content);content.replaceChildren();valueControl=null;
    if(value.source!=='literal'){content.append(field('項目',pathEditor(value,changed,{context,api,label:label+'の参照先'}),'nc-grow'));validate();restore();return;}
    const type=select(VALUE_TYPES,value.valueType,label+'の型',next=>{value.valueType=next;if(next==='boolean'&&!['true','false'].includes(value.value))value.value='true';drawValue();changed();});
    content.append(field('型',type,'nc-type'));
    if(value.valueType==='null'){content.append(node('span','nc-null','null'));validate();restore();return;}
    const control=value.valueType==='boolean'?select([['true','true'],['false','false']],value.value,label,next=>{value.value=next;changed();}):input(value.value,label,next=>{value.value=next;changed();});
    valueControl=control;
    if(value.valueType==='number')control.inputMode='decimal';
    if(value.valueType==='json')control.placeholder='{"key":"value"}';
    content.append(field('値',control,'nc-grow'));
    validate();restore();
  }
  drawValue();return root;
}

export function newAssertion(preset='status') {
  const rule={id:uid(),name:'',enabled:true,source:'response',path:'/status',operator:'eq',value:'200',valueType:'number'};
  const variants={body:{path:'/body',value:'',valueType:'text'},header:{path:'/headers/content-type',operator:'contains',value:'application/json',valueType:'text'},time:{path:'/elapsed_ms',operator:'lte',value:'1000'},size:{path:'/size',operator:'gt',value:'0'},variable:{source:'variables',path:'',operator:'exists',value:'',valueType:'text'},type:{path:'/body',operator:'type',value:'object',valueType:'text'},count:{path:'/body/length',value:'0'}};
  return Object.assign(rule,variants[preset]||{});
}

// A copied operation can be reused in a different hook, script or test.
const clipboard = new Map();
function rowEditor(kind, items, parent, toolbar, changed, draw) {
  function insert(value, index) {
    const copy = structuredClone(value);
    copy.id = uid();
    for (const assertion of copy.assertions || []) assertion.id = uid();
    items.splice(index, 0, copy); changed(); draw();
    parent.children[index]?.focus();
  }
  const paste = index => ({label:'貼り付け',shortcut:'Ctrl+V',disabled:!clipboard.has(kind),
    run:()=>insert(clipboard.get(kind), index)});
  const end = () => [paste(items.length)];
  bindRowKeys(toolbar, end, {menu:event=>openItemMenu(toolbar.querySelector('button'), end(), event)});
  return (row, index) => {
    row.tabIndex = 0;
    row.setAttribute('aria-label', kind + ' ' + (index + 1) + ' の行');
    const actions = () => [
      {label:'コピー', shortcut:'Ctrl+C', run:()=>{
        clipboard.set(kind, structuredClone(items[index]));
        row.focus({preventScroll:true});
      }},
      paste(index + 1),
      {label:'複製', shortcut:'Ctrl+D', run:()=>insert(items[index], index + 1)}
    ];
    bindRowKeys(row, actions, {menu:event=>openItemMenu(row, actions(), event),
      navigate:delta=>parent.children[index+delta]?.focus()});
  };
}

export function createAssertionEditor({rules,onChange=()=>{},context,api}={}) {
  const root=node('div','nc-assertion-editor'),toolbar=node('div','nc-toolbar'),container=node('div','nc-table-scroll'),table=node('table','nc-assertion-table');
  const head=node('thead'),header=node('tr');for(const title of ['','検証名','参照元','項目','比較','期待値',''])header.append(node('th','',title));head.append(header);table.append(head);
  const body=node('tbody');table.append(body);container.append(table);root.append(toolbar,container);
  let preset='status';
  const presets=select([['status','ステータス'],['body','JSONの値'],['header','ヘッダー'],['time','応答時間'],['size','サイズ'],['count','配列の件数'],['type','値の型'],['variable','変数']],preset,'追加する検証',value=>preset=value);
  toolbar.append(presets,button('検証を追加','検証条件を追加',()=>{rules.push(newAssertion(preset));onChange(rules);draw();}));
  const bindRule=rowEditor('検証',rules,body,toolbar,()=>onChange(rules),draw);
  function draw(){
    body.replaceChildren();table.hidden=!rules.length;
    for(const [index,rule]of rules.entries()){
      const row=node('tr');bindRule(row,index);row.dataset.ruleId=rule.id||String(index);row.dataset.enabled=String(rule.enabled!==false);
      const changed=()=>onChange(rules),cell=control=>{const td=node('td');td.append(control);row.append(td);return td;};
      cell(checkbox(rule.enabled!==false,`検証 ${index+1} を有効にする`,value=>{rule.enabled=value;row.dataset.enabled=String(value);changed();}));
      const name=input(rule.name||'',`検証 ${index+1} の名前`,value=>{rule.name=value;changed();});name.placeholder='検証名';cell(name);
      cell(select(VALUE_SOURCES.filter(([id])=>id!=='literal'),rule.source||'response',`検証 ${index+1} の参照元`,value=>{rule.source=value;changed();draw();}));
      cell(pathEditor(rule,changed,{context,api,label:`検証 ${index+1} の項目`}));
      cell(select(ASSERTION_OPERATORS,rule.operator||'eq',`検証 ${index+1} の比較`,value=>{rule.operator=value;if(value==='type'){rule.valueType='text';if(!['string','number','boolean','object','array','null'].includes(rule.value))rule.value='string';}changed();draw();}));
      const expected=node('div','nc-expected');
      if(['exists','missing','empty','notEmpty'].includes(rule.operator))expected.append(node('span','nc-null','—'));
      else if(rule.operator==='type')expected.append(select([['string','テキスト'],['number','数値'],['boolean','真偽値'],['object','オブジェクト'],['array','配列'],['null','null']],rule.value,`検証 ${index+1} の期待する型`,value=>{rule.value=value;changed();}));
      else{
        expected.append(select(VALUE_TYPES,rule.valueType||'text',`検証 ${index+1} の期待値の型`,value=>{rule.valueType=value;if(value==='boolean'&&!['true','false'].includes(rule.value))rule.value='true';changed();draw();}));
        if(rule.valueType!=='null')expected.append(rule.valueType==='boolean'?select([['true','true'],['false','false']],rule.value,`検証 ${index+1} の期待値`,value=>{rule.value=value;changed();}):input(rule.value,`検証 ${index+1} の期待値`,value=>{rule.value=value;changed();}));
      }
      cell(expected);cell(button('×',`検証 ${index+1} を削除`,()=>{rules.splice(index,1);changed();draw();}));body.append(row);
    }
  }
  draw();root.refresh=draw;return root;
}

const ACTION_TYPES=[['assert','検証'],['set','値を設定'],['extract','値を抽出'],['requestEdit','送信内容を変更'],['responseEdit','レスポンスを変更'],['request','リクエストを送信'],['call','関数を呼び出す'],['wait','待機']];
export function newAction(type='assert') {
  const base={id:uid(),type,name:'',enabled:true};
  if(type==='assert')return {...base,assertions:[newAssertion()]};
  if(type==='wait')return {...base,delayMs:1000};
  if(type==='request')return {...base,requestRef:'',resultVariable:''};
  if(type==='call')return {...base,moduleRef:'',functionName:'',arguments:[],resultVariable:''};
  const value={source:type==='extract'?'response':'literal',path:type==='extract'?'/body':'',value:'',valueType:'text',remove:false};
  if(type==='set'||type==='extract')return {...base,...value,target:'primary',key:'',missing:'error'};
  return {...base,...value,part:type==='requestEdit'?'header':'json',key:''};
}

/** Shared call form for an action, request hook, or relation step. */
export function createCallableEditor({call,onChange=()=>{},context,api,label='呼び出し',showTarget=true,showResult=true,initialize=false,sources,showArguments=true,emptyFunctionLabel='',allowTemplates=true}={}) {
  const root=node('div','nc-callable-editor');call.arguments??=[];call.functionName??='';
  const changed=()=>onChange(call),definitions=()=>typeof api?.scripts==='function'?api.scripts():api?.scripts||[];
  const selected=()=>{const scripts=definitions();return scripts.find(script=>script.id===call.moduleRef)||scripts.filter(script=>script.name===call.moduleRef).length===1&&scripts.find(script=>script.name===call.moduleRef)||null;};
  let manual=false,catalogScript=null,catalogSource='',catalogMode='',pendingInitialization=initialize?{reference:call.moduleRef,name:call.functionName}:null;
  function initializeArguments(script,members=[]){
    if(!pendingInitialization||pendingInitialization.reference!==call.moduleRef||pendingInitialization.name!==call.functionName)return;
    if(script?.kind==='module'&&!call.functionName&&!emptyFunctionLabel)call.functionName=members.some(member=>member.name===script.entryPoint)?script.entryPoint:members[0]?.name||script.entryPoint||'';
    prepareCallArguments(call,callableSignature(script,call.functionName));pendingInitialization=null;changed();
  }
  function catalog(script){
    if(script?.kind!=='module'||catalogScript===script&&catalogSource===script.source&&catalogMode===script.mode)return;
    catalogScript=script;catalogSource=script.source;catalogMode=script.mode;
    const source=script.source,mode=script.mode;
    loadCallableCatalog(script).then(members=>{
      if(selected()!==script||source!==script.source||mode!==script.mode)return;
      initializeArguments(script,members);
      draw();
    }).catch(()=>{});
  }
  function draw(){
    const restore=preserveFormFocus(root);
    root.replaceChildren();const script=selected(),libraries=definitions().filter(item=>['function','module'].includes(item.kind));
    catalog(script);
    const controls=node('div','nc-callable-target');root.append(controls);
    if(showTarget){
      const options=[['','関数・モジュールを選択'],...libraries.map(item=>[item.id,`${item.name} · ${item.kind==='function'?'関数':'モジュール'} · ${item.mode==='python'?'Python':item.mode==='actions'?'操作':'JavaScript'}`])];
      if(call.moduleRef&&!script)options.push([call.moduleRef,'見つからない関数・モジュール']);
      controls.append(field('呼び出し先',select(options,script?.id||call.moduleRef||'',`${label} の関数・モジュール`,value=>{
        call.moduleRef=value;const target=selected(),members=target?.kind==='module'?callableMembers(target):[];
        call.functionName=target?.kind==='module'?(members.some(member=>member.name===target.entryPoint)?target.entryPoint:members[0]?.name||target.entryPoint||''):'';
        manual=false;pendingInitialization={reference:call.moduleRef,name:call.functionName};
        if(target?.kind!=='module'||target.mode==='python'||members.length)initializeArguments(target,members);
        else changed();draw();
      }),'nc-grow'));
    }
    if(script?.kind==='module'){
      const members=callableMembers(script),known=members.some(member=>member.name===call.functionName),manualMode=manual||Boolean(call.functionName&&!known)||!members.length&&!emptyFunctionLabel;
      const choices=[['',emptyFunctionLabel||'公開関数を選択'],...members.map(member=>[member.name,`${member.name}(${member.parameters.map(parameter=>(parameter.rest?'…':'')+parameter.name+(parameter.optional&&!parameter.rest?'?':'')).join(', ')})`]),['!manual','関数名を入力']];
      const choose=select(choices,manualMode?'!manual':call.functionName,`${label} の公開関数`,value=>{
        manual=value==='!manual';pendingInitialization=null;if(!manual){call.functionName=value;if(value)prepareCallArguments(call,callableSignature(script,value));changed();}draw();
      });controls.append(field('公開関数',choose,'nc-grow'));
      if(manualMode){
        const name=input(call.functionName,`${label} の呼び出す関数名`,value=>{pendingInitialization=null;call.functionName=value;validateName();changed();});name.placeholder='関数名';
        function validateName(){
          let message='';try{validateScriptLibraryFields({kind:'module',entryPoint:call.functionName});}catch(error){message=error.message;}
          name.setCustomValidity(message);if(message)name.setAttribute('aria-invalid','true');else name.removeAttribute('aria-invalid');
        }
        validateName();name.onchange=()=>{
          if(!name.validity.valid)return;
          const reference=call.moduleRef,functionName=name.value;
          // Removing a focused, dirty input dispatches change from inside
          // replaceChildren. Finish that removal before preparing/repainting
          // arguments, and ignore a commit superseded by another selection.
          queueMicrotask(()=>{
            if(!root.isConnected||call.moduleRef!==reference||call.functionName!==functionName||selected()!==script)return;
            prepareCallArguments(call,callableSignature(script,functionName));changed();draw();
          });
        };controls.append(field('関数名',name,'nc-grow'));
      }
    }
    if(script&&typeof api?.openScript==='function')controls.append(button('定義を開く',`${label} の定義を開く`,()=>api.openScript(script.id)));
    if(showResult)controls.append(field('結果を保存する一次変数',input(call.resultVariable||'',`${label} の結果の変数名`,value=>{call.resultVariable=value;changed();}),'nc-grow'));
    if(!(typeof showArguments==='function'?showArguments():showArguments)||emptyFunctionLabel&&script?.kind==='module'&&!call.functionName){restore();return;}
    const signature=callableSignature(script,call.functionName),parameters=(signature?.parameters||[]).filter(parameter=>!parameter.keywordOnly),args=node('div','nc-call-arguments');root.append(args);
    for(const [at,argument]of call.arguments.entries()){
      const parameter=parameters[at]||parameters.findLast(parameter=>parameter.rest),name=parameter?.name||`引数 ${at+1}`;
      const line=node('div','nc-call-argument');line.dataset.parameterName=name;line.setAttribute('role','group');line.setAttribute('aria-label',name);
      const title=node('span','nc-argument-label',name);if(parameter?.defaultSource!==undefined)title.title=`既定値: ${parameter.defaultSource}`;
      line.append(title,createValueEditor({value:argument,onChange:changed,context,api,sources,compact:true,allowTemplates,label:`${label} の引数 ${at+1}`}));
      const remove=button('×',`${label} の引数 ${at+1} を削除`,()=>{call.arguments.splice(at,1);changed();draw();});
      // Positional arguments cannot have holes. Removing the last value keeps
      // the names of all earlier entered values attached to the same slots.
      remove.disabled=at!==call.arguments.length-1||Boolean(parameter&&!parameter.optional&&!parameter.rest);line.append(remove);args.append(line);
    }
    const next=parameters[call.arguments.length]||parameters.findLast(parameter=>parameter.rest),canAdd=!signature?.known||Boolean(next);
    if(canAdd){
      const add=button(next?.optional&&!next.rest?`${next.name} を指定`:'引数を追加',`${label} の引数を追加`,()=>{call.arguments.push(argumentValue(next));changed();draw();});
      if(next?.defaultSource!==undefined){const optional=node('div','nc-call-default');optional.append(node('span','',`${next.name} = ${next.defaultSource}`),add);args.append(optional);}else args.append(add);
    }
    const requiredKeywords=signature?.parameters.filter(parameter=>parameter.keywordOnly&&!parameter.optional)||[];
    if(requiredKeywords.length)root.append(node('div','nc-call-error',`名前付き引数が必要な関数です: ${requiredKeywords.map(parameter=>parameter.name).join(', ')}`));
    restore();
  }
  if(initialize&&selected()?.kind==='function')initializeArguments(selected());
  draw();root.refresh=draw;return root;
}

export function createActionEditor({actions,onChange=()=>{},context,api}={}) {
  const root=node('div','nc-action-editor'),toolbar=node('div','nc-toolbar'),list=node('div','nc-action-list');let addType='assert';
  toolbar.append(select(ACTION_TYPES,addType,'追加する操作',value=>addType=value),button('操作を追加','操作を追加',()=>{actions.push(newAction(addType));onChange(actions);draw();}));root.append(toolbar,list);
  const changed=()=>onChange(actions);
  const bindAction=rowEditor('操作',actions,list,toolbar,changed,draw);
  function draw(){
    list.replaceChildren();
    if(!actions.length){list.append(node('p','nc-empty','操作がありません'));return;}
    for(const [index,action]of actions.entries()){
      const row=node('section','nc-action');bindAction(row,index);row.dataset.actionId=action.id||String(index);row.dataset.actionType=action.type;row.dataset.enabled=String(action.enabled!==false);
      const heading=node('div','nc-action-heading');
      heading.append(node('span','nc-order',String(index+1)),checkbox(action.enabled!==false,`操作 ${index+1} を有効にする`,value=>{action.enabled=value;row.dataset.enabled=String(value);changed();}),
        select(ACTION_TYPES,action.type,`操作 ${index+1} の種類`,value=>{actions[index]={...newAction(value),id:action.id,name:action.name,enabled:action.enabled};changed();draw();}));
      const name=input(action.name,`操作 ${index+1} の名前`,value=>{action.name=value;changed();});name.placeholder='操作名';name.classList.add('nc-action-name');heading.append(name);
      const up=button('↑',`操作 ${index+1} を上へ`,()=>{[actions[index-1],actions[index]]=[actions[index],actions[index-1]];changed();draw();}),down=button('↓',`操作 ${index+1} を下へ`,()=>{[actions[index],actions[index+1]]=[actions[index+1],actions[index]];changed();draw();});up.disabled=index===0;down.disabled=index===actions.length-1;
      heading.append(up,down,button('×',`操作 ${index+1} を削除`,()=>{actions.splice(index,1);changed();draw();}));row.append(heading);
      const content=node('div','nc-action-content');row.append(content);
      if(action.type==='assert')content.append(createAssertionEditor({rules:action.assertions,onChange:changed,context,api}));
      else if(action.type==='wait'){
        const delay=input(action.delayMs,`操作 ${index+1} の待機時間`,value=>{action.delayMs=Math.max(0,Number(value)||0);changed();});delay.type='number';delay.min='0';delay.max='2147483647';delay.step='1';content.append(field('待機時間 ms',delay));
      }else if(action.type==='call'){
        content.append(createCallableEditor({call:action,onChange:changed,context,api,label:`操作 ${index+1}`}));
      }else if(action.type==='request'){
        const requests=typeof api?.requests==='function'?api.requests():api?.requests||[];
        const options=[['','リクエストを選択'],...requests.map(request=>[request.id,request.path||request.name||request.id])];
        if(action.requestRef&&!requests.some(request=>request.id===action.requestRef))options.push([action.requestRef,'見つからないリクエスト']);
        content.append(field('送信するリクエスト',select(options,action.requestRef,`操作 ${index+1} のリクエスト`,value=>{action.requestRef=value;changed();}),'nc-grow'),field('結果を保存する一次変数',input(action.resultVariable||'',`操作 ${index+1} の結果の変数名`,value=>{action.resultVariable=value;changed();})));
      }else{
        const settings=node('div','nc-action-target');
        if(action.type==='set'||action.type==='extract'){
          settings.append(field('保存先',select([['primary','一次変数'],['environment','環境変数'],['globals','Globals'],['data','共有データ']],action.target,`操作 ${index+1} の保存先`,value=>{action.target=value;changed();})),field('名前',input(action.key,`操作 ${index+1} の変数名`,value=>{action.key=value;changed();}),'nc-grow'));
          if(action.type==='extract')settings.append(field('値がない場合',select([['error','エラー'],['keep','変更しない'],['empty','空文字にする']],action.missing||'error',`操作 ${index+1} の欠損時の処理`,value=>{action.missing=value;changed();})));
        }else{
          const parts=action.type==='requestEdit'?[['header','ヘッダー'],['query','クエリ'],['json','JSON本文'],['body','本文全体'],['url','URL'],['method','メソッド']]:[['json','JSON本文'],['body','本文全体'],['status','ステータス'],['header','ヘッダー']];
          settings.append(field('変更する場所',select(parts,action.part,`操作 ${index+1} の変更箇所`,value=>{action.part=value;if(value==='status'){action.valueType='number';if(!action.value)action.value='200';}changed();draw();})));
          if(['header','query','json'].includes(action.part))settings.append(field(action.part==='json'?'項目':'名前',input(action.key||'',`操作 ${index+1} の変更項目`,value=>{action.key=value;changed();}),'nc-grow'));
        }
        if(['set','extract'].includes(action.type)||['header','query','json'].includes(action.part)||action.type==='responseEdit'&&action.part==='body')settings.append(field('操作',select([['set','設定'],['remove','削除']],action.remove?'remove':'set',`操作 ${index+1} の設定・削除`,value=>{action.remove=value==='remove';changed();draw();})));
        content.append(settings);
        if(!action.remove)content.append(createValueEditor({value:action,onChange:changed,context,api,label:`操作 ${index+1} の値`}));
      }
      list.append(row);
    }
  }
  draw();root.refresh=draw;return root;
}

export function createAssertionResults(assertions=[]) {
  const root=node('div','nc-assertion-results'),heading=node('div','nc-results-heading'),summary=node('strong');
  heading.append(summary);root.append(heading);
  const scroll=node('div','nc-table-scroll'),table=node('table','nc-result-table'),head=node('thead'),header=node('tr');
  for(const label of ['結果','検証','期待値','実際の値'])header.append(node('th','',label));head.append(header);table.append(head);
  const body=node('tbody');table.append(body);scroll.append(table);root.append(scroll);
  // Streaming logs and assertions must keep the browser's native wheel target,
  // its horizontal offset, and the reader's text selection alive.
  root.updateAssertions=checks=>{
    root.hidden=!checks.length;
    const title=`検証 ${checks.filter(row=>row.passed).length} / ${checks.length} 件成功`;
    if(summary.textContent!==title)summary.textContent=title;
    for(let i=0;i<checks.length;i++){
      const check=checks[i];let row=body.children[i];
      if(!row){row=node('tr');row.append(node('td','nc-result-state'),node('td'),node('td','nc-result-value'),node('td','nc-result-value'));body.append(row);}
      const passed=String(check.passed);if(row.dataset.passed!==passed)row.dataset.passed=passed;
      const values=[check.passed?'成功':'失敗',check.name||check.path||'検証',display(check.expected),check.error||(!check.actualPresent?'値がありません':display(check.actual))];
      for(let column=0;column<values.length;column++)if(row.children[column].textContent!==values[column])row.children[column].textContent=values[column];
    }
    while(body.children.length>checks.length)body.lastElementChild.remove();
  };
  root.updateAssertions(assertions);return root;
}
