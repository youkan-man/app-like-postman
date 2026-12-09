/** Relation model and abortable sequencing. Network and script effects are injected. */
import {clone,uid,findItem,resolver} from './core.mjs';
import {readPath,variableText,responseMetadata,checkName} from './runtime.mjs';
import {validateRules,validateValue,resolveValue,evaluate as evaluateAssertions} from './test-assertions.mjs';
import {captureRequestEvidence} from './request-evidence.mjs';
export const END='$end',NEXT='$next';
export const RELATION_STEP_TYPES=[['request','リクエスト'],['assert','検証'],['set','値を設定'],['extract','値を抽出'],['repeat','繰り返し'],['forEach','配列ループ'],['while','条件ループ'],['if','条件分岐'],['wait','待機'],['script','スクリプト'],['break','ループ終了'],['continue','次の周へ']];
export const OPERATORS=[['eq','等しい'],['ne','等しくない'],['gt','より大きい'],['gte','以上'],['lt','より小さい'],['lte','以下'],['contains','含む'],['exists','存在する'],['missing','存在しない'],['truthy','真'],['falsy','偽']];
const TYPES=new Set(RELATION_STEP_TYPES.map(([type])=>type)),LOOPS=new Set(['repeat','forEach','while']);
export const relationStepType=step=>step.type||'request';
export function newCondition(enabled=true){return {enabled,source:'response',path:'/status',operator:'eq',value:'200'};}
/** Retries are opt-in per HTTP step. Limits include every attempt and wait. */
export function newRequestPolicy(mode='none'){
  return {mode,maxAttempts:3,delayMs:500,backoff:1,maxDelayMs:5000,timeoutMs:10000,condition:newCondition(mode==='poll')};
}
export function validateRequestPolicy(policy,{assertions=[],expectedStatus=''}={}){
  if(policy===undefined)return true;
  if(!policy||typeof policy!=='object'||Array.isArray(policy)||!['none','retry','poll'].includes(policy.mode))throw new Error('再試行・完了待ちの設定が不正です。');
  if(policy.mode==='none')return true;
  const integer=(key,min,max,label)=>{if(!Number.isSafeInteger(policy[key])||policy[key]<min||policy[key]>max)throw new Error(label+'を'+min+'～'+max+'の整数にしてください。');};
  integer('maxAttempts',1,100,'試行回数の上限');integer('delayMs',0,60000,'試行間隔');integer('maxDelayMs',0,60000,'最大の試行間隔');integer('timeoutMs',1,600000,'再試行・完了待ちの制限時間');
  if(typeof policy.backoff!=='number'||!Number.isFinite(policy.backoff)||policy.backoff<1||policy.backoff>10)throw new Error('間隔の倍率を1～10にしてください。');
  const condition=policy.condition;
  if(condition!==undefined&&(!condition||typeof condition!=='object'||Array.isArray(condition)||typeof condition.enabled!=='boolean'))throw new Error('完了待ちの条件が不正です。');
  if(condition?.enabled){
    if(!['primary','response','variables','result'].includes(condition.source)||!OPERATORS.some(([operator])=>operator===condition.operator)||typeof condition.path!=='string'||(condition.value!=null&&typeof condition.value!=='string'))throw new Error('完了待ちの条件が不正です。');
    readPath({},condition.path);
  }
  if(policy.mode==='poll'&&!condition?.enabled&&!assertions.some(rule=>rule.enabled!==false)&&!expectedStatus?.trim())throw new Error('完了待ちの条件、検証、または期待するHTTPステータスを設定してください。');
  return true;
}
export function newRelation(name='新しいリレーション'){return {id:uid(),name,repeat:1,intervalMs:0,maxExecutions:0,stopOnError:true,steps:[]};}
export function newStep(reference={}){
  return {id:uid(),collectionId:reference.collectionId||'',itemId:reference.itemId||'',...(reference.draftId?{draftId:reference.draftId}:{}),delayMs:0,repeat:1,intervalMs:0,
    condition:newCondition(false),onTrue:NEXT,onFalse:NEXT,expectedStatus:'',assertions:[]};
}
export function newRelationStep(type='request',reference={}){
  if(type==='request')return newStep(reference);
  if(!TYPES.has(type))throw new Error('ステップの種類が不正です。');
  const step={id:uid(),type};
  if(type==='assert')step.assertions=[{id:uid(),name:'HTTPステータス',enabled:true,source:'response',path:'/status',operator:'eq',value:'200',valueType:'number'}];
  if(type==='set'||type==='extract')step.assignments=[{id:uid(),key:'',source:type==='set'?'literal':'response',path:type==='extract'?'/body':'',value:'',valueType:'text',missing:'error'}];
  if(type==='repeat')Object.assign(step,{repeat:2,intervalMs:0,steps:[]});
  if(type==='forEach')Object.assign(step,{source:'literal',value:'[]',path:'',itemVariable:'item',indexVariable:'index',intervalMs:0,steps:[]});
  if(type==='while')Object.assign(step,{condition:newCondition(),maxIterations:1000,intervalMs:0,steps:[]});
  if(type==='if')Object.assign(step,{condition:newCondition(),steps:[],elseSteps:[]});
  if(type==='wait')step.delayMs=1000;
  if(type==='script')Object.assign(step,{scriptId:'',inputFormat:'saved',input:'null',resultVariable:''});
  return step;
}

/** Empty preserves the historical HTTP policy. Explicit ranges also permit
 * negative API cases such as a required 401 or 422 response. */
export function parseExpectedStatus(value=''){
  if(typeof value!=='string')throw new Error('期待するHTTPステータスは文字列で指定してください。');
  if(!value.trim())return [];
  return value.split(',').map(part=>{
    const match=/^\s*(\d{3})(?:\s*-\s*(\d{3}))?\s*$/.exec(part);
    const first=match?Number(match[1]):NaN,last=match?Number(match[2]||match[1]):NaN;
    if(!match||first<100||last>599||first>last)throw new Error('期待するHTTPステータスを100～599の番号または範囲で指定してください。例: 200,201,400-404');
    return [first,last];
  });
}

function validateExpectedStatus(value){
  if(value===undefined)return;
  if(typeof value!=='string')return parseExpectedStatus(value);
  // Template values are checked again, after resolution and before any send.
  parseExpectedStatus(value.replace(/\{\{\s*[^{}]+?\s*\}\}/g,'200'));
}

export function validateRelationDataset(dataset,{complete=true}={}){
  if(dataset===undefined)return true;
  const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
  if(!record(dataset)||typeof dataset.enabled!=='boolean'||!Array.isArray(dataset.columns)||!dataset.columns.every(column=>typeof column==='string')||!Array.isArray(dataset.rows))throw new Error('試験データの形式が不正です。');
  const ids=new Set();
  for(const row of dataset.rows){
    if(!record(row)||typeof row.id!=='string'||!row.id||ids.has(row.id)||typeof row.name!=='string'||typeof row.enabled!=='boolean'||!record(row.values)||!Object.values(row.values).every(value=>typeof value==='string'))throw new Error('試験データ行の形式が不正です。');
    ids.add(row.id);
  }
  if(!complete||!dataset.enabled)return true;
  if(!dataset.columns.length)throw new Error('試験データに列を追加してください。');
  const names=dataset.columns.map(checkName);
  if(new Set(names).size!==names.length||dataset.columns.some((column,index)=>column!==names[index]))throw new Error('試験データの列名は前後の空白と重複を除いてください。');
  if(!dataset.rows.some(row=>row.enabled))throw new Error('有効な試験データ行を追加してください。');
  for(const row of dataset.rows.filter(row=>row.enabled))for(const column of dataset.columns)if(!Object.hasOwn(row.values,column))throw new Error('試験データ行に列の値がありません: '+column);
  return true;
}

function validateAssignments(assignments){
  if(!Array.isArray(assignments)||!assignments.length)throw new Error('設定する変数を追加してください。');
  for(const assignment of assignments){
    if(!assignment||typeof assignment!=='object'||Array.isArray(assignment))throw new Error('変数の設定形式が不正です。');
    checkName(assignment.key);
    if(assignment.remove!==undefined&&typeof assignment.remove!=='boolean')throw new Error('変数の削除指定が不正です。');
    if(assignment.remove)continue;
    if(!['literal','response','primary','variables','result'].includes(assignment.source)||!['error','keep','empty'].includes(assignment.missing??'error'))throw new Error('変数の参照元または欠損時の動作が不正です。');
    validateValue(assignment);
  }
}

/** Entries own assertion records; nested execution totals are kept separate
 * from their parent call, while individual checks are counted recursively. */
export function summarizeRelationRun(run){
  const entries=run.entries||[],cases=run.cases||[];
  const counts=values=>({passed:values.filter(value=>value.status==='succeeded').length,failed:values.filter(value=>['failed','completed_with_errors'].includes(value.status)).length,cancelled:values.filter(value=>value.status==='cancelled').length,total:values.length});
  const assertions={passed:0,failed:0,total:0};
  function visit(values){for(const entry of values){for(const assertion of entry.assertions||[]){assertions.total++;assertion.passed?assertions.passed++:assertions.failed++;}if(entry.relationRun)visit(entry.relationRun.entries||[]);}}
  visit(entries);return {...counts(entries),assertions,cases:counts(cases)};
}
/** Shared by duplication, reference repair and backup remapping. */
export function walkRelationSteps(steps,visit,path=[]){
  for(const [index,step] of (steps||[]).entries()){
    const current=[...path,index];visit(step,{siblings:steps,index,path:current});
    if(Array.isArray(step.steps))walkRelationSteps(step.steps,visit,[...current,'steps']);
    if(Array.isArray(step.elseSteps))walkRelationSteps(step.elseSteps,visit,[...current,'elseSteps']);
  }
}
export function cloneRelationSteps(steps){
  const result=clone(steps),ids=new Map();walkRelationSteps(result,step=>ids.set(step.id,uid()));
  walkRelationSteps(result,step=>{step.id=ids.get(step.id);for(const key of ['onTrue','onFalse'])if(ids.has(step[key]))step[key]=ids.get(step[key]);});
  return result;
}
function readValue(source,path=''){
  if(Object.hasOwn(source||{},path))return source[path];
  // Primary values are template text; nested paths can still address JSON objects.
  const expanded=source&&typeof source==='object'&&!Array.isArray(source)?Object.fromEntries(Object.entries(source).map(([key,value])=>{
    if(typeof value==='string'&&/^\s*[\[{]/.test(value)){try{return [key,JSON.parse(value)];}catch{}}
    return [key,value];
  })):source;
  return readPath(expanded,path);
}
export function evaluateCondition(condition,context){
  if(!condition?.enabled)return true;
  const source=condition.source==='primary'?context.primary:condition.source==='variables'?context.variables:condition.source==='result'?context.result:context.response;
  const left=readValue(source,condition.path||'');
  const expected=['exists','missing','truthy','falsy'].includes(condition.operator)?'':resolver(context.variables||context.primary||{})(condition.value??'');
  switch(condition.operator){
    case 'eq':return left!==undefined&&variableText(left)===expected;
    case 'ne':return left===undefined||variableText(left)!==expected;
    case 'gt':case 'gte':case 'lt':case 'lte':{
      if(left===undefined||left===null||String(left).trim()===''||expected.trim()==='')return false;
      const a=Number(left),b=Number(expected);if(!Number.isFinite(a)||!Number.isFinite(b))return false;
      return {gt:a>b,gte:a>=b,lt:a<b,lte:a<=b}[condition.operator];
    }
    case 'contains':return left!==undefined&&variableText(left).includes(expected);
    case 'exists':return left!==undefined;
    case 'missing':return left===undefined;
    case 'truthy':return Boolean(left)&&left!=='false'&&left!=='0';
    case 'falsy':return !left||left==='false'||left==='0';
    default:throw new Error('不明な比較演算子: '+condition.operator);
  }
}
function requestTarget(workspace,step){
  const draft=step.draftId?(workspace.tabs||[]).find(tab=>tab.id===step.draftId):null;
  if(step.draftId&&!draft?.request)return null;
  const collectionId=draft?draft.collectionId:step.collectionId,itemId=draft?draft.itemId:step.itemId;
  const collection=(workspace.collections||[]).find(value=>value._mpId===collectionId),item=findItem(collection,itemId)?.item;
  if(item?.request)return {owner:item,id:draft?.id,collectionId:collection._mpId,itemId:item._mpId};
  return draft?{owner:draft,id:draft.id,collectionId:draft.collectionId,pendingFolderId:draft.pendingFolderId}:null;
}
export function validateRelation(relation,workspace){
  if(!relation?.name?.trim()||!Array.isArray(relation.steps)||!relation.steps.length)throw new Error('名前と実行ステップを設定してください。');
  validateRelationDataset(relation.dataset);
  const count=(value,label,allowZero=false)=>{if(!Number.isSafeInteger(Number(value))||Number(value)<(allowZero?0:1))throw new Error(label+'を'+(allowZero?'0':'1')+'以上の整数にしてください。');};
  const condition=(value,required=false)=>{
    if(required&&!value?.enabled)throw new Error('条件を設定してください。');
    if(value?.enabled){
      if(!['primary','response','variables','result'].includes(value.source)||!OPERATORS.some(([op])=>op===value.operator)||typeof value.path!=='string'||(value.value!=null&&typeof value.value!=='string'))throw new Error('分岐条件が不正です。');
      readPath({},value.path);
    }
  };
  count(relation.repeat,'全体の繰り返し回数');count(relation.intervalMs,'全体の間隔',true);count(relation.maxExecutions??0,'最大実行数',true);
  const ids=new Set(),ancestors=new Set();
  function visit(steps,loopDepth=0,depth=0){
    if(!Array.isArray(steps))throw new Error('ブロック内のステップが不正です。');
    if(depth>32)throw new Error('ステップの入れ子は32段までです。');
    const siblings=new Set(steps.map(step=>step?.id));
    for(const step of steps){
      if(!step||typeof step!=='object'||!step.id||typeof step.id!=='string')throw new Error('ステップIDがありません。');
      if(ids.has(step.id)||ancestors.has(step))throw new Error('ステップIDが重複しています。');ids.add(step.id);ancestors.add(step);
      const type=relationStepType(step);if(!TYPES.has(type))throw new Error('ステップの種類が不正です。');
      if(type==='request'){
        const target=requestTarget(workspace,step);
        if(!target)throw new Error('削除済み、または未選択のリクエストがあります。');
        count(step.repeat,'ステップの繰り返し回数');count(step.delayMs,'開始前の待機',true);count(step.intervalMs,'繰り返し間隔',true);
        for(const target of [step.onTrue,step.onFalse])if(target!==NEXT&&target!==END&&!siblings.has(target))throw new Error('分岐先は同じブロックのステップを選択してください。');
        condition(step.condition);
        validateExpectedStatus(step.expectedStatus);validateRules(step.assertions??[]);
        validateRequestPolicy(step.requestPolicy,{assertions:step.assertions??[],expectedStatus:step.expectedStatus??''});
        if(step.requestPolicy&&step.requestPolicy.mode!=='none'&&target.owner.request.type==='relation')throw new Error('再試行・完了待ちはHTTPリクエストに設定してください。');
      }else if(type==='assert'){
        if(!Array.isArray(step.assertions)||!step.assertions.length)throw new Error('検証条件を追加してください。');
        validateRules(step.assertions);
      }else if(type==='set'||type==='extract'){
        validateAssignments(step.assignments);
      }else if(type==='script'){
        const script=workspace.scripts?.find(script=>script.id===step.scriptId);
        if(!script)throw new Error('削除済み、または未選択のスクリプトがあります。');
        const format=step.inputFormat===undefined?'saved':step.inputFormat;
        if(!['saved','json','text','response','arguments'].includes(format)||(step.input!==undefined&&typeof step.input!=='string')||(['json','text'].includes(format)&&typeof step.input!=='string'))throw new Error('スクリプトの入力が不正です。');
        if(format==='arguments'){
          if(!['function','module'].includes(script.kind)||!Array.isArray(step.arguments))throw new Error('関数・モジュールと引数を設定してください。');
          for(const argument of step.arguments)validateValue(argument);
          if(script.kind==='module'&&(typeof step.functionName!=='string'||!step.functionName.trim()))throw new Error('モジュール内の関数を選択してください。');
        }
        if(step.resultVariable)checkName(step.resultVariable);
      }else if(type==='wait')count(step.delayMs,'待機時間',true);
      else if(type==='break'||type==='continue'){
        if(!loopDepth)throw new Error('ループ終了・次の周へはループ内に追加してください。');
      }else{
        if(type==='repeat')count(step.repeat,'繰り返し回数');
        if(type==='while'){condition(step.condition,true);count(step.maxIterations,'ループの上限回数');}
        if(type==='if')condition(step.condition,true);
        if(LOOPS.has(type))count(step.intervalMs,'ループの間隔',true);
        if(type==='forEach'){
          if(!['literal','primary','response','variables','result'].includes(step.source)||(step.path!==undefined&&typeof step.path!=='string')||(step.value!==undefined&&typeof step.value!=='string')||(step.source==='literal'&&typeof step.value!=='string'))throw new Error('配列の参照元が不正です。');
          readPath({},step.path??'');checkName(step.itemVariable);checkName(step.indexVariable);
          if(step.itemVariable.trim()===step.indexVariable.trim())throw new Error('要素と番号には異なる変数名を指定してください。');
        }
        visit(step.steps,loopDepth+(LOOPS.has(type)?1:0),depth+1);
        if(type==='if')visit(step.elseSteps,loopDepth,depth+1);
        if(!step.steps.length&&!(type==='if'&&step.elseSteps.length))throw new Error('ブロックにステップを追加してください。');
      }
      if(!LOOPS.has(type)&&type!=='if'&&(step.steps!==undefined||step.elseSteps!==undefined))throw new Error('このステップに子ステップは設定できません。');
      if(type!=='if'&&step.elseSteps!==undefined)throw new Error('不成立時のステップは条件分岐に設定してください。');
      ancestors.delete(step);
    }
  }
  visit(relation.steps);
}
export function throwIfAborted(signal){if(signal?.aborted)throw new DOMException('実行を停止しました。','AbortError');}
// Do not duplicate arbitrarily large inputs in persisted relation history.
function captureRunValue(entry,key,value){
  if(value===undefined)return;
  try{const json=JSON.stringify(value);if(typeof json==='string'&&new TextEncoder().encode(json).length<=16384)entry[key]=JSON.parse(json);else entry[key+'Omitted']=true;}
  catch{entry[key+'Omitted']=true;}
}
export function wait(ms,signal){
  throwIfAborted(signal);
  return new Promise((resolve,reject)=>{
    const deadline=Date.now()+ms;let timer;
    const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);};
    const abort=()=>{cleanup();reject(new DOMException('実行を停止しました。','AbortError'));};
    const tick=()=>{const remaining=deadline-Date.now();if(remaining<=0){cleanup();resolve();}else timer=setTimeout(tick,Math.min(remaining,2147483647));};
    signal?.addEventListener('abort',abort,{once:true});timer=setTimeout(tick,Math.min(ms,2147483647));
  });
}
/** writePrimary must also allow cleanup after abort. executeScript commits its
 * own writes and returns the runScript {result,logs} shape. */
export async function runRelation(relation,{workspace,execute,executeScript,writePrimary,capturePrimary,primary=()=>({}),variables=()=>primary(),signal,onProgress=()=>{},environmentId=workspace.environmentId||''}){
  validateRelation(relation,workspace);
  const plan=clone(relation),snapshots=new Map(),scripts=new Map();
  walkRelationSteps(plan.steps,step=>{
    const type=relationStepType(step);
    if((type==='forEach'||type==='set'||type==='extract'||type==='script'&&step.resultVariable)&&typeof writePrimary!=='function')throw new Error('一次変数の更新処理が設定されていません。');
    if(type==='request'){
      if(typeof execute!=='function')throw new Error('リクエストの実行処理が設定されていません。');
      const {owner,...reference}=requestTarget(workspace,step);
      snapshots.set(step.id,{...reference,id:reference.id||uid(),name:owner.name,request:clone(owner.request),settings:clone(owner.settings||{}),...(owner.ribbonState?{ribbonState:clone(owner.ribbonState)}:{})});
    }
    if(type==='script'){
      if(typeof executeScript!=='function')throw new Error('スクリプトの実行処理が設定されていません。');
      scripts.set(step.id,clone(workspace.scripts.find(script=>script.id===step.scriptId)));
    }
  });
  if(plan.dataset?.enabled&&typeof writePrimary!=='function')throw new Error('試験データの一次変数更新処理が設定されていません。');
  const run={id:uid(),relationId:plan.id,name:plan.name,environmentId:environmentId||'',environmentName:(workspace.environments||[]).find(value=>value.id===environmentId)?.name||'',
    startedAt:new Date().toISOString(),status:'running',entries:[],cases:[]};
  let executions=0,round=0,lastResponse=null,lastResult,lastTab,currentCase=null;
  const rowsToValues=rows=>Object.fromEntries((rows||[]).filter(row=>row.key&&row.disabled!==true&&row.enabled!==false).map(row=>[row.key,row.value]));
  const currentContext=(tab=lastTab)=>({primary:primary(),variables:variables(tab),response:responseMetadata(lastResponse),result:lastResult,data:workspace.scriptData||{},
    environment:rowsToValues((workspace.environments||[]).find(value=>value.id===environmentId)?.values),globals:rowsToValues(workspace.globals)});
  const progress=current=>{run.summary=summarizeRelationRun(run);onProgress({...run,current});};
  const consume=()=>{throwIfAborted(signal);if(plan.maxExecutions&&executions>=plan.maxExecutions)throw new Error('指定した最大実行数に達しました。');executions++;};
  const location=(step,index,path,loops)=>({stepId:step.id,index,stepPath:[...path,index+1].join('.'),type:relationStepType(step),round:round+1,loops:clone(loops),
    ...(currentCase?{caseId:currentCase.id,caseName:currentCase.name,caseIndex:currentCase.index}:{})});
  const failedAssertions=entry=>(entry.assertions||[]).filter(assertion=>!assertion.passed);
  const assertionError=entry=>{const failed=failedAssertions(entry);if(failed.length)throw new Error('検証に失敗しました: '+failed.map(assertion=>assertion.name||assertion.path||'条件').join('、'));};
  async function leaf(step,index,path,loops,iteration,fn,name){
    consume();const entry={...location(step,index,path,loops),requestName:name,iteration,startedAt:new Date().toISOString(),status:'running'};
    run.entries.push(entry);progress(entry);const began=Date.now();
    try{await fn(entry);throwIfAborted(signal);entry.status='succeeded';}
    catch(error){entry.status=error.name==='AbortError'?'cancelled':'failed';entry.error=error.message;if(error.logs?.length)entry.logs=clone(error.logs);if(error.assertions?.length)entry.assertions=[...(entry.assertions||[]),...clone(error.assertions)];if(error.name==='AbortError'||plan.stopOnError)throw error;}
    finally{entry.finishedAt=new Date().toISOString();entry.elapsed_ms??=Date.now()-began;progress(entry);}
    return entry;
  }
  function scriptInput(step,script){
    const inputFormat=step.inputFormat===undefined?'saved':step.inputFormat;
    if(inputFormat==='arguments')return step.arguments.map((argument,index)=>{
      const value=resolveValue(argument,currentContext());
      if(value===undefined)throw new Error(`引数 ${index+1} の参照先に値がありません: ${argument.path||''}`);
      return value;
    });
    if(inputFormat==='response')return responseMetadata(lastResponse);
    const format=inputFormat==='saved'?(script.inputFormat||'json'):inputFormat;
    const raw=inputFormat==='saved'?(script.input||''):resolver(currentContext().variables||{})(step.input);
    if(format==='text')return raw;
    try{return JSON.parse(raw.trim()||'null');}catch{throw new Error('スクリプトの入力を有効なJSONにしてください。');}
  }
  function publishAttempt(entry,attempt){
    if(!attempt)return;
    entry.assertions=clone(attempt.assertions||[]);entry.evidence=attempt.evidence;
    for(const key of ['httpStatus','relationRun','logs']){if(attempt[key]!==undefined)entry[key]=clone(attempt[key]);else delete entry[key];}
    if(!entry.requestPolicy&&attempt.httpElapsed_ms!==undefined)entry.elapsed_ms=attempt.httpElapsed_ms;
  }
  function requestFailure(error){
    // The entry already owns the terminal attempt's checks/logs. Passing the
    // same error.assertions through leaf() would count those checks twice.
    if(error.name==='AbortError')return new DOMException(error.message,'AbortError');
    const failure=new Error(error.message||String(error));
    failure.name=error.name||'Error';return failure;
  }
  async function requestAttempt(step,tab,attempt,{attemptSignal=signal,ranges,expectedStatus,policy,check=()=>throwIfAborted(signal),normalize=error=>error}){
    const began=Date.now();let received,failure;
    lastResponse=null;
    try{
      check();received=await execute(clone(tab),{signal:attemptSignal});lastResponse=received;
      attempt.httpElapsed_ms=received.elapsed_ms;attempt.assertions=clone(received.assertions||[]);
      if(received.type==='relation'){lastResult=clone(received.run);attempt.relationRun=clone(received.run);}
      else attempt.httpStatus=received.status;
      check();
      if(received.type!=='relation'&&ranges.length)attempt.assertions.push({id:step.id+':http-status',name:'HTTPステータス',source:'response',path:'/status',operator:'status',expected:expectedStatus,
        actual:received.status,actualPresent:received.status!==undefined,passed:ranges.some(([first,last])=>Number.isInteger(received.status)&&received.status>=first&&received.status<=last)});
      attempt.assertions.push(...evaluateAssertions(step.assertions||[],currentContext(tab)));
      if(received.type==='relation'){
        attempt.relationRun=clone(received.run);
        if(received.run.status==='cancelled')throw new DOMException(received.run.error||'リレーションを停止しました。','AbortError');
        if(policy)throw Object.assign(new Error('再試行・完了待ちのリクエストがリレーションに変更されました。'),{retryable:false});
        if(['failed','completed_with_errors'].includes(received.run.status))throw new Error(received.run.error||'リレーションの実行に失敗しました。');
      }else{
        attempt.httpStatus=received.status;
        if(received.error||!ranges.length&&received.status>=400||received.automationErrors?.length)throw new Error(received.error||received.automationErrors?.join('\n')||'HTTP '+received.status);
      }
      assertionError(attempt);
      if(policy?.mode==='poll'&&policy.condition?.enabled){
        const context=currentContext(tab),condition=policy.condition,matched=evaluateCondition(condition,context),actual=readValue(context[condition.source],condition.path||'');
        attempt.pollMatched=matched;
        attempt.assertions.push({id:step.id+':poll-condition',name:'完了待ちの条件',source:condition.source,path:condition.path,operator:condition.operator,
          expected:['exists','missing','truthy','falsy'].includes(condition.operator)?condition.operator:resolver(context.variables||{})(condition.value??''),
          actual:actual===undefined?undefined:clone(actual),actualPresent:actual!==undefined,passed:matched});
        if(!matched){attempt.status='pending';return false;}
      }
      attempt.status='succeeded';return true;
    }catch(error){
      failure=normalize(error);attempt.status=failure.name==='AbortError'?'cancelled':'failed';attempt.error=failure.message;
      if(failure.logs?.length)attempt.logs=clone(failure.logs);
      if(failure.assertions?.length)attempt.assertions=[...(attempt.assertions||[]),...clone(failure.assertions)];
      throw failure;
    }finally{
      attempt.evidence=captureRequestEvidence(received,{error:failure});
      attempt.finishedAt=new Date().toISOString();attempt.elapsed_ms=Date.now()-began;
    }
  }
  async function requestLeaf(step,tab,entry){
    entry.requestRef=tab.collectionId&&tab.itemId?{collectionId:tab.collectionId,itemId:tab.itemId}:{draftId:tab.id};
    entry.evidence=captureRequestEvidence({sent_requests:[]});
    lastResponse=null;
    const expectedStatus=resolver(currentContext(tab).variables||{})(step.expectedStatus||''),ranges=parseExpectedStatus(expectedStatus);
    if(tab.request.type==='relation'&&ranges.length)throw new Error('期待するHTTPステータスはHTTPリクエストに設定してください。');
    const policy=step.requestPolicy?.mode&&step.requestPolicy.mode!=='none'?step.requestPolicy:null;
    if(!policy){
      const attempt={number:1,status:'running',startedAt:new Date().toISOString(),assertions:[]};
      try{await requestAttempt(step,tab,attempt,{ranges,expectedStatus});}
      catch(error){throw requestFailure(error);}
      finally{publishAttempt(entry,attempt);}
      return;
    }
    entry.requestPolicy=clone(policy);entry.attempts=[];
    const controller=new AbortController(),deadline=Date.now()+policy.timeoutMs;
    let expired=false,timer;
    const timeout=()=>{const error=new Error('再試行・完了待ちの制限時間（'+policy.timeoutMs+' ms）に達しました。');error.name='RequestPolicyTimeoutError';return error;};
    const abort=()=>controller.abort();
    const expire=()=>{expired=true;controller.abort();};
    const check=()=>{throwIfAborted(signal);if(expired||Date.now()>=deadline){expire();throw timeout();}throwIfAborted(controller.signal);};
    const normalize=error=>{
      let failure=error;
      if(signal?.aborted)failure=new DOMException('実行を停止しました。','AbortError');
      else if(expired||Date.now()>=deadline)failure=timeout();
      if(failure!==error)for(const key of ['response','sent_requests','sent_request','assertions','logs'])if(error[key]!==undefined)failure[key]=error[key];
      return failure;
    };
    signal?.addEventListener('abort',abort,{once:true});
    timer=setTimeout(expire,policy.timeoutMs);
    try{
      for(let number=1;number<=policy.maxAttempts;number++){
        check();if(number>1)consume();
        const attempt={number,status:'running',startedAt:new Date().toISOString(),assertions:[]};entry.attempts.push(attempt);
        progress({...entry,phase:'requesting',attempt:number});
        let succeeded=false,failure;
        try{succeeded=await requestAttempt(step,tab,attempt,{attemptSignal:controller.signal,ranges,expectedStatus,policy,check,normalize});}
        catch(error){failure=error;}
        entry.evidence=attempt.evidence;
        progress({...entry,phase:'requesting',attempt:number});
        check();
        if(failure?.name==='AbortError'||failure?.retryable===false)throw failure;
        if(succeeded){publishAttempt(entry,attempt);return;}
        if(number===policy.maxAttempts)throw new Error('試行回数の上限（'+policy.maxAttempts+'回）に達しました: '+(failure?.message||'完了待ちの条件が成立しませんでした。'));
        const delay=Math.min(policy.maxDelayMs,policy.delayMs*Math.pow(policy.backoff,number-1));
        attempt.nextDelayMs=delay;
        progress({...entry,phase:policy.mode==='poll'?'poll-wait':'retry-wait',attempt:number,nextDelayMs:delay});
        await wait(delay,controller.signal);
      }
    }catch(error){publishAttempt(entry,entry.attempts.at(-1));throw requestFailure(normalize(error));}
    finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
  }
  async function sequence(steps,path=[],loops=[]){
    let index=0;
    while(index<steps.length){
      throwIfAborted(signal);const step=steps[index],type=relationStepType(step),position=location(step,index,path,loops);
      progress({...position,phase:type==='wait'||type==='request'?'waiting':'control'});
      if(type==='request'){
        const tab=snapshots.get(step.id);lastTab=tab;await wait(step.delayMs,signal);
        for(let iteration=0;iteration<step.repeat;iteration++){
          if(iteration)await wait(step.intervalMs,signal);
          await leaf(step,index,path,loops,iteration+1,entry=>requestLeaf(step,tab,entry),tab.name);
        }
        const matched=evaluateCondition(step.condition,currentContext(tab)),target=step.condition?.enabled?(matched?step.onTrue:step.onFalse):NEXT;
        const last=run.entries.at(-1);last.branch=step.condition?.enabled?{matched,target,targetIndex:steps.findIndex(s=>s.id===target)}:null;progress(last);
        if(target===END)return 'end';
        index=target===NEXT?index+1:steps.findIndex(s=>s.id===target);await wait(0,signal);continue;
      }
      if(type==='script'){
        const script=scripts.get(step.id);
        await leaf(step,index,path,loops,1,async entry=>{
          entry.scriptId=script.id;
          if(step.inputFormat==='arguments'&&script.kind==='module')entry.functionName=step.functionName;
          let input;try{input=scriptInput(step,script);}finally{lastResult=undefined;}
          captureRunValue(entry,'input',input);
          const output=await executeScript(clone(script),{signal,input,step:clone(step),response:responseMetadata(lastResponse),raw:lastResponse?clone(lastResponse):null});
          entry.logs=output?.logs||[];entry.assertions=clone(output?.assertions||[]);throwIfAborted(signal);lastResult=output?.result;captureRunValue(entry,'result',lastResult);assertionError(entry);
          if(step.resultVariable)await writePrimary([{key:step.resultVariable,value:lastResult}]);
        },script.name);
      }else if(type==='assert'){
        await leaf(step,index,path,loops,1,entry=>{entry.assertions=evaluateAssertions(step.assertions,currentContext());assertionError(entry);},step.name||'検証');
      }else if(type==='set'||type==='extract'){
        await leaf(step,index,path,loops,1,async entry=>{
          const context=currentContext(),writes=[];
          for(const assignment of step.assignments){
            const key=checkName(assignment.key);
            if(assignment.remove){writes.push({key,remove:true});continue;}
            const value=resolveValue(assignment,context);
            if(value===undefined){
              if((assignment.missing??'error')==='error')throw new Error('抽出元がありません: '+(assignment.path||assignment.key));
              if(assignment.missing==='empty')writes.push({key,value:''});
            }else writes.push({key,value});
          }
          throwIfAborted(signal);await writePrimary(writes);entry.assignments=clone(writes);
        },step.name||(type==='set'?'値を設定':'値を抽出'));
      }else if(type==='wait')await leaf(step,index,path,loops,1,()=>wait(step.delayMs,signal),'待機');
      else if(type==='break'||type==='continue'){consume();return type;}
      else if(type==='if'){
        consume();const matched=evaluateCondition(step.condition,currentContext());
        const control=await sequence(matched?step.steps:step.elseSteps,[...path,index+1,matched?'T':'F'],loops);if(control)return control;
      }else{
        let values;
        if(type==='forEach'){
          const context=currentContext();values=step.source==='literal'?resolver(context.variables||{})(step.value):readValue(context[step.source],step.path);
          if(typeof values==='string'){try{values=JSON.parse(values);}catch{throw new Error('配列ループの参照先をJSON配列にしてください。');}}
          if(!Array.isArray(values))throw new Error('配列ループの参照先は配列ではありません。');values=clone(values);
        }
        const bindingKeys=type==='forEach'?[step.itemVariable.trim(),step.indexVariable.trim()]:[],before=primary();
        const restore=bindingKeys.map(key=>Object.hasOwn(before,key)?{key,value:before[key]}:{key,remove:true});
        const restoreRows=bindingKeys.length&&capturePrimary?capturePrimary(bindingKeys):null;
        try{
          let iteration=0;
          while(type==='while'?evaluateCondition(step.condition,currentContext()):iteration<(type==='forEach'?values.length:step.repeat)){
            throwIfAborted(signal);
            if(type==='while'&&iteration>=step.maxIterations)throw new Error('条件ループの上限回数に達しました。');
            consume();if(iteration)await wait(step.intervalMs,signal);
            if(type==='forEach')await writePrimary([{key:bindingKeys[0],value:values[iteration]},{key:bindingKeys[1],value:iteration}]);
            iteration++;
            const control=await sequence(step.steps,[...path,index+1],[...loops,{stepId:step.id,iteration}]);
            if(control==='end')return control;if(control==='break')break;
            // Includes continue and all-control bodies; Stop must get an event turn.
            await wait(0,signal);
          }
        }finally{if(restoreRows)await restoreRows();else if(restore.length)await writePrimary(restore);}
      }
      index++;await wait(0,signal);
    }
  }
  progress(null);
  try{
    for(round=0;round<plan.repeat;round++){
      throwIfAborted(signal);if(round)await wait(plan.intervalMs,signal);
      if(!plan.dataset?.enabled){await sequence(plan.steps);continue;}
      for(const [index,row]of plan.dataset.rows.entries()){
        if(!row.enabled)continue;throwIfAborted(signal);
        const keys=plan.dataset.columns,before=primary(),restore=keys.map(key=>Object.hasOwn(before,key)?{key,value:before[key]}:{key,remove:true});
        const restoreRows=capturePrimary?capturePrimary(keys):null,startIndex=run.entries.length;
        currentCase={id:row.id+':'+(round+1),rowId:row.id,name:row.name||'ケース '+(index+1),index:index+1,round:round+1,status:'running',startedAt:new Date().toISOString()};
        run.cases.push(currentCase);lastResponse=null;lastResult=undefined;lastTab=undefined;
        try{
          await writePrimary(keys.map(key=>({key,value:row.values[key]})));throwIfAborted(signal);await sequence(plan.steps);
          currentCase.status=run.entries.slice(startIndex).some(entry=>entry.status==='failed')?'failed':'succeeded';
        }catch(error){
          currentCase.status=error.name==='AbortError'?'cancelled':'failed';currentCase.error=error.message;
          if(error.name==='AbortError'||plan.stopOnError)throw error;
        }finally{
          try{if(restoreRows)await restoreRows();else await writePrimary(restore);}
          catch(error){currentCase.status='failed';currentCase.error=error.message;throw error;}
          finally{currentCase.finishedAt=new Date().toISOString();currentCase.elapsed_ms=Date.parse(currentCase.finishedAt)-Date.parse(currentCase.startedAt);currentCase=null;progress(null);}
        }
      }
    }
    run.status=run.entries.some(entry=>entry.status==='failed')||run.cases.some(value=>value.status==='failed')?'completed_with_errors':'succeeded';
  }catch(error){run.status=error.name==='AbortError'?'cancelled':'failed';run.error=error.message;}
  run.finishedAt=new Date().toISOString();progress(null);return run;
}
