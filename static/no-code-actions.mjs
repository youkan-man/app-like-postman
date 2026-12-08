/** Declarative script actions. Keep the factory self-contained for the Worker. */
import {createAssertionEngine} from './test-assertions.mjs';

export function createNoCodeActions({assertionEngine,checkActive=()=>{}}={}) {
  const types=['assert','set','extract','requestEdit','responseEdit','wait','request','call'];
  const sources=['literal','response','primary','variables','input','result','data','environment','globals'];
  const valueTypes=['text','number','boolean','null','json'];
  const targets=['primary','environment','globals','data'];
  const operators=['eq','ne','gt','gte','lt','lte','contains','notContains','exists','missing','empty','notEmpty','type'];
  const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
  const own=(value,key)=>Object.hasOwn(value,key);
  const copy=value=>structuredClone(value);
  const text=value=>value===undefined?'':typeof value==='object'?JSON.stringify(value):String(value);
  function spec(value) {
    if(!record(value)||!sources.includes(value.source??'literal')||value.path!==undefined&&typeof value.path!=='string'||value.value!==undefined&&typeof value.value!=='string'||
      value.valueType!==undefined&&!valueTypes.includes(value.valueType))throw new TypeError('値の参照元または形式が不正です。');
  }
  function validateActions(actions,{complete=false}={}) {
    if(!Array.isArray(actions))throw new TypeError('操作は配列で指定してください。');
    const ids=new Set();
    for(const action of actions){
      if(!record(action)||!types.includes(action.type)||action.id!==undefined&&(typeof action.id!=='string'||!action.id||ids.has(action.id))||
        action.name!==undefined&&typeof action.name!=='string'||action.enabled!==undefined&&typeof action.enabled!=='boolean'||
        action.remove!==undefined&&typeof action.remove!=='boolean')throw new TypeError('操作の形式が不正です。');
      if(action.id)ids.add(action.id);
      if(action.type==='assert'){
        if(!Array.isArray(action.assertions))throw new TypeError('検証条件は配列で指定してください。');
        for(const rule of action.assertions){
          spec(rule);
          if(!operators.includes(rule.operator)||rule.id!==undefined&&typeof rule.id!=='string'||rule.name!==undefined&&typeof rule.name!=='string'||rule.enabled!==undefined&&typeof rule.enabled!=='boolean')throw new TypeError('検証条件の形式が不正です。');
        }
        if(complete&&action.enabled!==false)assertionEngine?.validateRules(action.assertions);
      }else if(['set','extract','requestEdit','responseEdit'].includes(action.type)){
        spec(action);
        if(action.key!==undefined&&typeof action.key!=='string')throw new TypeError('操作対象の名前は文字列で指定してください。');
        if(['set','extract'].includes(action.type)&&(!targets.includes(action.target)||typeof action.key!=='string'||action.missing!==undefined&&!['error','keep','empty'].includes(action.missing)))throw new TypeError('変数操作の形式が不正です。');
        if(action.type==='requestEdit'&&!['url','method','header','query','json','body'].includes(action.part))throw new TypeError('リクエストの操作対象が不正です。');
        if(action.type==='responseEdit'&&!['status','header','json','body'].includes(action.part))throw new TypeError('レスポンスの操作対象が不正です。');
        if(complete&&action.enabled!==false){
          if(['set','extract'].includes(action.type)||['header','query'].includes(action.part)){
            if(!String(action.key||'').trim())throw new Error('操作対象の名前を入力してください。');
          }
          if(['set','extract'].includes(action.type)&&action.target!=='data'&&/[{}\r\n]/.test(action.key))throw new Error('変数名に波括弧・改行は使用できません。');
          if(!action.remove)assertionEngine?.validateValue({...action,source:action.source??'literal'});
        }
      }else if(action.type==='wait'){
        if(!Number.isFinite(action.delayMs)||action.delayMs<0||action.delayMs>2147483647)throw new TypeError('待機時間は0～2147483647 msで指定してください。');
      }else if(action.type==='call'){
        if(typeof action.moduleRef!=='string'||typeof action.functionName!=='string'||!Array.isArray(action.arguments)||action.resultVariable!==undefined&&typeof action.resultVariable!=='string')throw new TypeError('呼び出す関数の指定が不正です。');
        for(const argument of action.arguments){spec(argument);if(complete&&action.enabled!==false)assertionEngine?.validateValue({...argument,source:argument.source??'literal'});}
        if(complete&&action.enabled!==false&&!action.moduleRef.trim())throw new Error('呼び出す関数・モジュールを選択してください。');
        if(action.resultVariable&&/[{}\r\n]/.test(action.resultVariable))throw new Error('結果の変数名に波括弧・改行は使用できません。');
      }else if(action.type==='request'){
        if(typeof action.requestRef!=='string'||action.resultVariable!==undefined&&typeof action.resultVariable!=='string')throw new TypeError('送信するリクエストの指定が不正です。');
        if(complete&&action.enabled!==false&&!action.requestRef.trim())throw new Error('送信するリクエストを選択してください。');
        if(action.resultVariable&&/[{}\r\n]/.test(action.resultVariable))throw new Error('結果の変数名に波括弧・改行は使用できません。');
      }
    }
    return true;
  }
  async function run(actions,capabilities={}) {
    if(!assertionEngine)throw new Error('検証エンジンを利用できません。');
    validateActions(actions,{complete:true});
    const checks=[],context=()=>typeof capabilities.context==='function'?capabilities.context():capabilities.context||{};
    let currentResponse=capabilities.response??context().response,result=copy(capabilities.input??context().input);
    const snapshot=()=>{
      let response=currentResponse;
      if(typeof currentResponse?.body==='string'&&typeof currentResponse.json==='function'){
        try{response={...currentResponse,body:currentResponse.json()};}catch(error){if(error.name==='AbortError')throw error;}
      }
      return {...context(),response,result,input:capabilities.input??context().input};
    };
    function resolve(action) {
      const value=assertionEngine.resolveValue({...action,source:action.source??'literal'},snapshot());
      if(value!==undefined)return {value};
      if(action.missing==='keep')return {skip:true};
      if(action.missing==='empty')return {value:''};
      throw new Error(`参照する値がありません: ${action.path||action.source||''}`);
    }
    function variableTarget(target) {
      const value=capabilities[target==='data'?'store':target];
      if(!value)throw new Error('変数の保存先を利用できません。');
      return value;
    }
    function editRequest(action,value) {
      const request=capabilities.request;
      if(!request?.set)throw new Error('変更するリクエストがありません。送信前の操作に設定してください。');
      if(action.part==='header'||action.part==='query'){
        const target=action.part==='header'?request.headers:request.query;
        return action.remove?target.delete(action.key):target.set(action.key,value);
      }
      if(action.part==='json')return action.remove?request.json.delete(action.key||''):request.json.set(action.key||'',value);
      if(action.remove)throw new Error('URL・メソッド・本文全体は削除できません。値を指定してください。');
      if(action.part==='body')return request.set('body',{mode:'raw',raw:text(value),options:{raw:{language:typeof value==='object'?'json':'text'}}});
      return request.set(action.part,action.part==='method'?String(value).toUpperCase():value);
    }
    function editResponse(action,value) {
      const response=currentResponse;
      if(!record(response)||response.type==='relation')throw new Error('変更するHTTPレスポンスがありません。');
      if(action.part==='status'){
        if(action.remove||!Number.isInteger(value)||value<100||value>599)throw new TypeError('ステータスは100～599の整数で指定してください。');
        response.status=value;return value;
      }
      if(action.part==='header'){
        if(response.setHeader)return action.remove?response.removeHeader(action.key):response.setHeader(action.key,text(value));
        if(!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(action.key)||/[\u0000-\u0008\u000a-\u001f\u007f]/.test(text(value)))throw new TypeError('レスポンスヘッダーが不正です。');
        response.headers??={};for(const key of Object.keys(response.headers))if(key.toLowerCase()===action.key.toLowerCase())delete response.headers[key];
        if(!action.remove)Object.defineProperty(response.headers,action.key.toLowerCase(),{value:text(value),enumerable:true,writable:true,configurable:true});
        if(action.key.toLowerCase()==='content-type')response.content_type=action.remove?'':text(value);
        return value;
      }
      let body=value;
      if(action.part==='json'){
        const previous=response.json?response.json():typeof response.body==='string'?JSON.parse(response.body):copy(response.body);
        body=action.remove?capabilities.tools.json.remove(previous,action.key||''):capabilities.tools.json.set(previous,action.key||'',value);
      }else if(action.remove)body='';
      if(response.setBody)response.setBody(action.part==='json'&&typeof body==='string'?JSON.stringify(body):body,action.part==='json'?'application/json':undefined);
      else{response.body=body;response.body_encoding='text';response.content_type=action.part==='json'||typeof body==='object'?'application/json':'text/plain; charset=utf-8';}
      return body;
    }
    try{
      for(const action of actions){
        checkActive();if(action.enabled===false)continue;
        if(action.type==='assert'){
          const rows=assertionEngine.evaluate(action.assertions,snapshot()).map(row=>({...row,actionId:action.id||'',actionName:action.name||''}));
          checks.push(...rows);for(const row of rows)capabilities.onAssertion?.(copy(row));
        }else if(action.type==='wait'){
          await capabilities.tools.flow.delay(action.delayMs);
        }else if(action.type==='call'){
          const args=action.arguments.map(argument=>resolve(argument).value);
          const call=action.functionName?capabilities.modules?.call:capabilities.functions?.call;
          if(typeof call!=='function')throw new Error('関数・モジュールの呼び出しを利用できません。');
          result=copy(await (action.functionName?call(action.moduleRef,action.functionName,...args):call(action.moduleRef,...args)));checkActive();
          if(action.resultVariable){if(result===undefined)capabilities.primary.unset(action.resultVariable);else capabilities.primary.set(action.resultVariable,result);}
        }else if(action.type==='request'){
          currentResponse=await capabilities.requests.send(action.requestRef);checkActive();
          if(!record(currentResponse)||currentResponse.error)throw new Error(currentResponse?.error||'レスポンスを取得できませんでした。');
          if(currentResponse.type==='relation'){
            const nested=[];
            const collect=entries=>{for(const entry of entries||[]){nested.push(...copy(entry.assertions||[]));if(entry.relationRun)collect(entry.relationRun.entries);}};
            collect(currentResponse.run?.entries);checks.push(...nested);for(const row of nested)capabilities.onAssertion?.(copy(row));
            const state=currentResponse.run?.status;
            if(state==='cancelled'){const error=new DOMException(currentResponse.run.error||'リレーションを停止しました。','AbortError');error.assertions=copy(checks);throw error;}
            if(state==='failed'||state==='completed_with_errors'){
              const error=new Error(currentResponse.run.error||'リレーションの試験に失敗しました。');error.name=nested.some(row=>!row.passed)?'AssertionError':'Error';error.assertions=copy(checks);throw error;
            }
          }else if(Array.isArray(currentResponse.assertions)){
            checks.push(...copy(currentResponse.assertions));for(const row of currentResponse.assertions)capabilities.onAssertion?.(copy(row));
          }
          result=copy(currentResponse);
          if(action.resultVariable)capabilities.primary.set(action.resultVariable,currentResponse);
        }else{
          const resolved=action.remove?{value:undefined}:resolve(action);if(resolved.skip)continue;
          if(action.type==='set'||action.type==='extract'){
            const target=variableTarget(action.target);
            if(action.remove){if(action.target==='data')target.delete(action.key);else target.unset(action.key);result=undefined;}
            else{target.set(action.key,resolved.value);result=copy(resolved.value);}
          }else if(action.type==='requestEdit')result=copy(editRequest(action,resolved.value));
          else if(action.type==='responseEdit')result=copy(editResponse(action,resolved.value));
        }
      }
      checkActive();
      const failed=checks.filter(row=>!row.passed);
      if(failed.length){const error=new Error(`${failed.length} 件の検証に失敗しました。`);error.name='AssertionError';error.assertions=copy(checks);throw error;}
      return {result,assertions:checks};
    }catch(error){if(!Array.isArray(error.assertions))error.assertions=copy(checks);throw error;}
  }
  return {validateActions,run};
}

export function validateActions(actions,options) {
  return createNoCodeActions({assertionEngine:createAssertionEngine()}).validateActions(actions,options);
}
