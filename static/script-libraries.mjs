/** Saved functions and module instances share their caller's script transaction. */
export function validateScriptLibraryFields(script) {
  if (!script || typeof script !== 'object' || Array.isArray(script)) throw new TypeError('スクリプトの形式が不正です。');
  if (script.kind !== undefined && !['script','function','module'].includes(script.kind)) throw new TypeError('スクリプトの種類が不正です。');
  if (script.mode !== undefined && !['javascript','python','actions'].includes(script.mode)) throw new TypeError('スクリプトの言語が不正です。');
  if (script.kind === 'module' && script.mode === 'actions') throw new TypeError('モジュールの言語はJavaScriptまたはPythonで指定してください。');
  const reserved = new Set(('await break case catch class const continue debugger default def del do elif else enum except export extends False false finally for from function global if implements import in instanceof interface lambda let match new None nonlocal not null or package pass private protected public raise return static super switch this throw True true try typeof var void while with yield async as assert and arguments eval').split(' '));
  if (script.params !== undefined && (!Array.isArray(script.params) || script.params.some(name => typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || reserved.has(name)) || new Set(script.params).size !== script.params.length)) throw new TypeError('関数の引数名は重複しない英数字・アンダースコアで指定してください。予約語は使用できません。');
  if (script.entryPoint !== undefined && (typeof script.entryPoint !== 'string' || script.entryPoint !== '' && (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(script.entryPoint) || ['__proto__','prototype','constructor','then'].includes(script.entryPoint)))) throw new TypeError('呼び出す関数名は英数字・アンダースコアで指定してください。');
  return true;
}

/** Standalone execution accepts positional JSON or named JSON arguments. */
export function functionArguments(script, input) {
  const params = Array.isArray(script?.params) ? script.params : [];
  if (Array.isArray(input)) return structuredClone(input);
  if (input === null || input === undefined) return [];
  if (typeof input === 'object') {
    if (script?.kind === 'module' && !params.length && Object.keys(input).length) throw new TypeError('モジュールの入力は引数のJSON配列で指定してください。オブジェクトを1つ渡す場合は [{"key":"value"}] と指定します。');
    return params.map(name => Object.hasOwn(input,name) ? structuredClone(input[name]) : undefined);
  }
  throw new TypeError('関数・モジュールの入力は引数のJSON配列または名前付きJSONオブジェクトで指定してください。');
}

/** Suggestions only: execution resolves the module's actual own exports. */
export function moduleExportNames(script) {
  const source = String(script?.source || ''), names = new Set();
  const pattern = script?.mode === 'python' ? /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm : /\b(?:module\s*\.\s*)?exports\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/g;
  for (const match of source.matchAll(pattern)) if (!['__proto__','prototype','constructor','then'].includes(match[1]) && !(script?.mode === 'python' && match[1].startsWith('_'))) names.add(match[1]);
  return [...names];
}

/** Keep this factory self-contained: script-worker serializes it into its sandbox. */
export function createScriptLibraries({getScripts=()=>[],getBindings=()=>null,invokeFunction,evaluateModule,checkActive=()=>{}}={}) {
  const cache = new Map(), dependencies = new Map();
  const copy = value => structuredClone(value);
  const unsafe = new Set(['__proto__','prototype','constructor','then']);
  const kind = script => script.kind || 'script';
  const label = id => getScripts().find(script => script.id === id)?.name || id;
  function resolve(reference, wanted, bindingId) {
    checkActive();
    if (typeof reference !== 'string' || !reference) throw new TypeError('関数・モジュールのIDまたは名前を指定してください。');
    const bindings = getBindings(bindingId), bound = bindings && Object.hasOwn(bindings,reference), key = bound ? bindings[reference] : reference;
    const scripts = getScripts(), ids = scripts.filter(script => script.id === key);
    const found = bound || ids.length ? ids : scripts.filter(script => script.name === key);
    if (!found.length) throw new Error(`関数・モジュールが見つかりません: ${reference}`);
    if (found.length > 1) throw new Error(`関数・モジュールの名前が重複しています。IDで指定してください: ${reference}`);
    if (kind(found[0]) !== wanted) throw new TypeError(`${reference} は${wanted === 'function' ? '関数' : 'モジュール'}ではありません。`);
    return found[0];
  }
  function metadata(script) {
    return {id:script.id,name:script.name,kind:kind(script),mode:script.mode || 'javascript',params:copy(script.params || [])};
  }
  function reaches(from, target, seen=new Set()) {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    for (const next of dependencies.get(from) || []) if (reaches(next,target,seen)) return true;
    return false;
  }
  function functionName(name) {
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || unsafe.has(name)) throw new TypeError('呼び出す関数名は英数字・アンダースコアで指定してください。');
    return name;
  }
  async function load(script, callerScope) {
    checkActive();
    const signature = JSON.stringify([script.mode || 'javascript',script.source,script.bindingId || '']);
    let entry = cache.get(script.id);
    if (entry && entry.signature !== signature) {
      if (entry.state === 'loading') throw new Error(`読み込み中のモジュールが変更されました: ${script.name}`);
      cache.delete(script.id); entry = null;
    }
    if (entry?.state === 'ready') return entry.namespace;
    const parent = callerScope.stack.at(-1);
    if (parent && cache.get(parent)?.state === 'loading') {
      if (reaches(script.id,parent)) throw new Error(`モジュールの読み込みが循環しています: ${[...callerScope.stack,script.id].map(label).join(' → ')}`);
      if (!dependencies.has(parent)) dependencies.set(parent,new Set());
      dependencies.get(parent).add(script.id);
    }
    if (entry) return entry.promise;
    entry = {signature,state:'loading',namespace:null,promise:null};
    cache.set(script.id,entry);
    const scope = forBinding(script.bindingId,{stack:[...callerScope.stack,script.id]});
    // Start after the cache entry exists, including for synchronous evaluators.
    entry.promise = Promise.resolve().then(async () => {
      if (typeof evaluateModule !== 'function') throw new Error('モジュールを実行できません。');
      const exported = await evaluateModule(copy(script),scope);
      checkActive();
      const values = typeof exported === 'function' ? {default:exported} : exported;
      if (!values || typeof values !== 'object' || Array.isArray(values)) throw new TypeError(`モジュールは関数をexportsへ登録してください: ${script.name}`);
      const namespace = Object.create(null);
      for (const name of Object.keys(values)) {
        functionName(name);
        const descriptor = Object.getOwnPropertyDescriptor(values,name);
        if (!descriptor || !Object.hasOwn(descriptor,'value')) throw new TypeError(`モジュールの公開値にgetterは使用できません: ${name}`);
        const value = descriptor.value;
        Object.defineProperty(namespace,name,{enumerable:true,value:typeof value === 'function' ? async (...args) => {
          checkActive();const result=await Reflect.apply(value,undefined,copy(args));checkActive();return copy(result);
        } : copy(value)});
      }
      entry.namespace = Object.freeze(namespace); entry.state = 'ready';
      return entry.namespace;
    }).catch(error => {if(cache.get(script.id)===entry)cache.delete(script.id);throw error;}).finally(() => dependencies.delete(script.id));
    return entry.promise;
  }
  function forBinding(bindingId,{stack=[]}={}) {
    const scope = {bindingId,stack:[...stack]};
    scope.functions = Object.freeze({
      list() {checkActive();return getScripts().filter(script=>kind(script)==='function').map(metadata);},
      async call(reference,...args) {
        const script=resolve(reference,'function',bindingId);
        if(typeof invokeFunction!=='function')throw new Error('関数を実行できません。');
        const result=await invokeFunction(copy(script),copy(args),forBinding(script.bindingId,{stack:scope.stack}));
        checkActive();return copy(result);
      }
    });
    scope.modules = Object.freeze({
      list() {checkActive();return getScripts().filter(script=>kind(script)==='module').map(metadata);},
      async import(reference) {return load(resolve(reference,'module',bindingId),scope);},
      async call(reference,name,...args) {
        functionName(name);
        const namespace=await load(resolve(reference,'module',bindingId),scope);
        if(!Object.hasOwn(namespace,name)||typeof namespace[name]!=='function')throw new Error(`モジュールに公開関数がありません: ${name}`);
        return namespace[name](...args);
      }
    });
    return scope;
  }
  return {forBinding};
}
