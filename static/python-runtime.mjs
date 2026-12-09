/** Offline CPython runtime. Only the host fetches these same-origin assets. */
import {createScriptTools} from './script-tools.mjs';

export const PYTHON_RUNTIME_VERSION = '314.0.8';
const files = {
  'pyodide.mjs':['1bb8cc14f9405aaa7cd4e00c12edd0a8539de9cc026618d6ee5a9663f367dc70',17758],
  'pyodide.asm.mjs':['22514b8be6980e28a02c8b1d6387ce8dfe666fc4edf8d547cff5dce29ff4d972',1250259],
  'pyodide.asm.wasm':['e14d49ceca9b4a0e274ea918f3a898de2d3880b6e5573a6cfe1a2267ecc70329',9597892],
  'python_stdlib.zip':['2bd3394a145bfbbe5bbc9d9d6ab9136abbb986c6fef6c142b3a2962227aa5c28',2545550],
  'pyodide-lock.json':['5dc2fc119108bc148c7457dc86e7675b5c87e1cafd420b9c34c1eaef7b36c010',119077]
};
let cached,loading;

function waitForAssets(promise,signal){
  signal?.throwIfAborted();
  if(!signal)return promise;
  return new Promise((resolve,reject)=>{
    const abort=()=>{signal.removeEventListener('abort',abort);reject(signal.reason||new DOMException('スクリプトを停止しました。','AbortError'));};
    signal.addEventListener('abort',abort,{once:true});
    promise.then(value=>{signal.removeEventListener('abort',abort);signal.aborted?abort():resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(error);});
  });
}

export async function loadPythonAssets({signal}={}) {
  signal?.throwIfAborted();
  if(cached)return cached;
  // A cancelled execution stops waiting immediately, without cancelling the
  // shared, verified asset read needed by another execution or editor warmup.
  if(!loading)loading=(async()=>{
    const hash=createScriptTools().crypto.hash;
    const entries=await Promise.all(Object.entries(files).map(async([name,[expected,size]])=>{
      const response=await fetch(new URL(`vendor-pyodide/${name}`,import.meta.url),{credentials:'same-origin'});
      if(!response.ok)throw new Error(`Python 実行ファイルを読み込めません: ${name} (${response.status})`);
      const data=await response.arrayBuffer();
      if(data.byteLength!==size||await hash(new Uint8Array(data))!==expected)throw new Error(`Python 実行ファイルの検証に失敗しました: ${name}`);
      return [name,data];
    }));
    return cached={version:PYTHON_RUNTIME_VERSION,files:Object.fromEntries(entries)};
  })().finally(()=>{loading=undefined;});
  return waitForAssets(loading,signal);
}

/** Called only by a boot-only Worker, before it receives any user source/data.
 * The private snapshot API is pinned to the bundled, hash-checked 314.0.8 build.
 * No user packages, Python globals, file writes or JavaScript proxies are cached.
 */
export function snapshotPythonRuntime(runtime){
  const config=runtime?._api?.config;
  if(runtime?.version!=='314.0.8'||!config||typeof runtime.makeMemorySnapshot!=='function')return null;
  const prior=config._makeSnapshot;
  try{config._makeSnapshot=true;return runtime.makeMemorySnapshot();}
  finally{config._makeSnapshot=prior;}
}

/** Self-contained: serialized into the network-denied opaque-origin Worker. */
export async function loadPythonRuntime(assets) {
  if(assets?.version!=='314.0.8'||!assets.files)throw new Error('Python 実行環境の形式が不正です。');
  const bytes=name=>{
    const data=assets.files[name];
    if(!(data instanceof ArrayBuffer)&&!ArrayBuffer.isView(data))throw new Error(`Python 実行ファイルがありません: ${name}`);
    return data;
  };
  const urls=[],objectURL=(name,type)=>{
    const value=URL.createObjectURL(new Blob([bytes(name)],{type}));urls.push(value);return value;
  };
  // Pyodide's loader fetches wasm/stdlib before calling its module factory. Serve
  // exactly those two URLs from verified bytes in memory; never delegate a URL
  // to the network. The Worker's CSP remains the isolation boundary afterwards.
  const base='https://minipost-python.invalid/314.0.8/',originalFetch=globalThis.fetch;
  const payload=new Map([
    [base+'pyodide.asm.wasm',[bytes('pyodide.asm.wasm'),'application/wasm']],
    [base+'python_stdlib.zip',[bytes('python_stdlib.zip'),'application/zip']]
  ]);
  globalThis.fetch=async resource=>{
    const url=typeof resource==='string'?resource:resource?.url||String(resource);
    const value=payload.get(url);
    if(!value)throw new TypeError('Python 実行環境からの直接ネットワーク通信は利用できません。');
    return new Response(value[0],{status:200,headers:{'Content-Type':value[1]}});
  };
  try{
    const [{loadPyodide},{default:createPyodideModule}]=await Promise.all([
      import(objectURL('pyodide.mjs','text/javascript')),
      import(objectURL('pyodide.asm.mjs','text/javascript'))
    ]);
    const options={indexURL:base,packageBaseUrl:base,createPyodideModule,
      stdLibURL:base+'python_stdlib.zip',lockFileContents:JSON.parse(new TextDecoder().decode(bytes('pyodide-lock.json'))),
      jsglobals:Object.create(null),stdin:()=>null,stdout:()=>{},stderr:()=>{},convertNullToNone:true};
    const image=assets.snapshot;
    let runtime;
    if(image instanceof ArrayBuffer||ArrayBuffer.isView(image)){
      // A clean image skips CPython's expensive startup, but every invocation
      // still gets its own WASM memory, filesystem, modules and Worker globals.
      try{runtime=await loadPyodide({...options,_loadSnapshot:image});}
      catch{runtime=await loadPyodide(options);}
    }else runtime=await loadPyodide(options);
    // Pyodide's bootstrap already imports random, so its module-level PRNG
    // state is present in a memory image. Refresh that one default generator
    // from OS entropy once per fresh runtime, before any user code is loaded.
    // Never reseed in execute/evaluateModule: explicit user seeds and the
    // sequence shared by nested functions/modules must remain deterministic.
    runtime.runPython('__import__("random").seed()');
    // Package installation is intentionally not automatic. Saved Python modules
    // and the bundled standard library are available without an internet link.
    return runtime;
  }finally{
    globalThis.fetch=originalFetch;
    for(const url of urls)URL.revokeObjectURL(url);
  }
}

/** Self-contained adapter preserving the existing JavaScript transaction APIs. */
export function createPythonExecutor(runtime) {
  let destroyed=false;
  const retained=new Set();
  const facade=runtime.runPython(`
import json as _mp_json
import inspect as _mp_inspect
from pyodide.ffi import to_js as _mp_to_js, jsnull as _mp_jsnull, JsException as _mp_JsException, JsProxy as _mp_JsProxy

def _mp_scope(bridge, input_json, module_name):
    class _Object:
        def __init__(self, reference):
            object.__setattr__(self, '_reference', reference)
        def __getattr__(self, name):
            return decode(bridge.member(self._reference, name))
        def __getitem__(self, key):
            return decode(bridge.member(self._reference, str(key)))
        def __setattr__(self, name, value):
            bridge.assign(self._reference, name, convert(value))
        def __setitem__(self, key, value):
            bridge.assign(self._reference, str(key), convert(value))
        def __delitem__(self, key):
            bridge.remove(self._reference, str(key))
        def __iter__(self):
            if bridge.is_array(self._reference):
                return (self[index] for index in range(len(self)))
            return iter(_mp_json.loads(bridge.keys(self._reference)))
        def __len__(self):
            return len(_mp_json.loads(bridge.keys(self._reference)))
        def __bool__(self):
            return True
        def __repr__(self):
            return bridge.snapshot(self._reference)
        def to_dict(self):
            return _mp_json.loads(bridge.snapshot(self._reference))
    class _Pending:
        def __init__(self, promise):
            self._promise = promise
        def __await__(self):
            async def complete():
                return decode(await self._promise)
            return complete().__await__()
    class _Callable:
        def __init__(self, reference):
            self._reference = reference
        def __call__(self, *args, **kwargs):
            if kwargs:
                raise TypeError('MiniPost API の引数は位置引数または辞書で指定してください。')
            result = bridge.invoke(self._reference, convert(list(args)))
            if bridge.is_promise(result):
                return _Pending(result)
            return decode(result)
    def prepare(value):
        if value is None:
            return _mp_jsnull
        if isinstance(value, _Object):
            return bridge.value(value._reference)
        if isinstance(value, (list, tuple)):
            return [prepare(item) for item in value]
        if isinstance(value, dict):
            return {key: prepare(item) for key, item in value.items()}
        if callable(value):
            def failure(error):
                return bridge.callback_failure(str(error), error.js_error if isinstance(error, _mp_JsException) else _mp_jsnull)
            def guarded(*args):
                try:
                    result = value(*[item.to_py() if isinstance(item, _mp_JsProxy) else item for item in args])
                    if _mp_inspect.isawaitable(result):
                        async def complete():
                            try:
                                return bridge.callback_success(convert(await result))
                            except Exception as error:
                                return failure(error)
                        return complete()
                    return bridge.callback_success(convert(result))
                except Exception as error:
                    return failure(error)
            return bridge.make_callback(_mp_to_js(guarded))
        return value
    def convert(value):
        return _mp_to_js(prepare(value), dict_converter=bridge.make_object)
    def decode(value):
        packet = _mp_json.loads(value)
        if packet['type'] == 'function':
            return _Callable(packet['id'])
        if packet['type'] == 'object':
            return _Object(packet['id'])
        return packet.get('value')
    def output_default(value):
        if isinstance(value, _Object):
            return value.to_dict()
        raise TypeError('戻り値には JSON で表せる Python の値を指定してください。')
    def validate_output(value, seen=None):
        if isinstance(value, int) and not isinstance(value, bool) and abs(value) > 9007199254740991:
            raise ValueError('戻り値の整数が JavaScript で正確に表せる範囲を超えています。文字列に変換してください。')
        if isinstance(value, (list, tuple, dict)):
            seen = set() if seen is None else seen
            if id(value) in seen:
                raise ValueError('戻り値に循環参照は使用できません。')
            seen.add(id(value))
            for item in (value.values() if isinstance(value, dict) else value):
                validate_output(item, seen)
            seen.remove(id(value))
    async def invoke(function, args):
        value = function(*args)
        if _mp_inspect.isawaitable(value):
            value = await value
        validate_output(value)
        return _mp_json.dumps(value, ensure_ascii=False, allow_nan=False, default=output_default)
    scope = {'__name__': module_name, '__builtins__': __builtins__,
        'input': _mp_json.loads(input_json), '_mp_invoke': invoke,
        '_mp_isfunction': _mp_inspect.isfunction}
    for name in _mp_json.loads(bridge.bindings()):
        if name != 'input':
            scope[name] = decode(bridge.binding(name))
    return scope
_mp_scope
`);
  retained.add(facade);
  function check(){if(destroyed)throw new Error('Python 実行環境は終了しています。');}
  function json(value){
    const result=JSON.stringify(value===undefined?null:value,(_key,current)=>{
      if(typeof current==='number'&&!Number.isFinite(current))throw new TypeError('Python へ渡す数値は有限の値で指定してください。');
      if(typeof current==='bigint'||typeof current==='symbol')throw new TypeError('Python には JSON の値を渡してください。');
      return current;
    });
    if(result===undefined)throw new TypeError('Python には JSON の値を渡してください。');
    return result;
  }
  function scope(bindings,id){
    check();
    const references=new Map(),objects=new WeakMap();let next=0;
    const register=(value,owner)=>{
      if(owner===undefined&&objects.has(value))return objects.get(value);
      const key=String(++next);references.set(key,{value,owner});
      if(owner===undefined)objects.set(value,key);
      return key;
    };
    const hasMethods=(value,seen=new WeakSet())=>{
      if(typeof value==='function')return true;
      if(!value||typeof value!=='object'||seen.has(value))return false;
      seen.add(value);
      return Object.keys(value).some(key=>hasMethods(value[key],seen));
    };
    const encode=(value,{reference=false,owner}={})=>{
      if(typeof value==='function')return json({type:'function',id:register(value,owner)});
      if(value&&typeof value==='object'&&(reference||hasMethods(value)))return json({type:'object',id:register(value)});
      return json({type:'value',value:value===undefined?null:value});
    };
    const record=key=>{check();const value=references.get(String(key));if(!value)throw new Error('Python API の参照がありません。');return value;};
    const keyAllowed=key=>{if(['__proto__','prototype','constructor'].includes(String(key)))throw new TypeError('この API プロパティは利用できません。');return String(key);};
    const bridge={
      make_object:entries=>Object.fromEntries(entries),
      callback_success:value=>({ok:true,value}),
      callback_failure:(message,error)=>({ok:false,error:error||new Error(message)}),
      make_callback:callback=>{
        const owned=typeof callback.copy==='function'?callback.copy():callback;
        retained.add(owned);
        const unwrap=value=>{if(!value?.ok)throw value?.error||new Error('Python コールバックを実行できません。');return value.value;};
        return (...args)=>{const result=owned(...args);return result&&typeof result.then==='function'?Promise.resolve(result).then(unwrap):unwrap(result);};
      },
      bindings:()=>json(Object.keys(bindings)),
      binding:name=>encode(bindings[name],{reference:typeof bindings[name]==='object'&&bindings[name]!==null}),
      member:(key,name)=>{
        const owner=record(key).value;
        let field=keyAllowed(name);
        if(!Object.hasOwn(owner,field)&&['import_','import_module','load'].includes(field)&&Object.hasOwn(owner,'import'))field='import';
        if(!Object.hasOwn(owner,field)&&field==='assert_'&&Object.hasOwn(owner,'assert'))field='assert';
        if(!Object.hasOwn(owner,field)){
          if(field==='get'&&owner&&typeof owner==='object')return encode((name,fallback=null)=>Object.hasOwn(owner,name)?owner[name]:fallback);
          if(field==='append'&&Array.isArray(owner))return encode(value=>{owner.push(value);});
          if(field==='keys'&&owner&&typeof owner==='object')return encode(()=>Object.keys(owner));
          if(field==='values'&&owner&&typeof owner==='object')return encode(()=>Object.values(owner));
          if(field==='items'&&owner&&typeof owner==='object')return encode(()=>Object.entries(owner));
          throw new TypeError(`API の項目がありません: ${field}`);
        }
        return encode(owner[field],{owner,reference:typeof owner[field]==='object'&&owner[field]!==null});
      },
      assign:(key,name,value)=>{record(key).value[keyAllowed(name)]=value;},
      remove:(key,name)=>{delete record(key).value[keyAllowed(name)];},
      keys:key=>json(Object.keys(record(key).value)),
      is_array:key=>Array.isArray(record(key).value),
      snapshot:key=>json(record(key).value),
      value:key=>record(key).value,
      invoke:(key,args)=>{
        const {value,owner}=record(key);
        if(typeof value!=='function')throw new TypeError('この API は呼び出せません。');
        const result=Reflect.apply(value,owner,Array.from(args));
        return result&&typeof result.then==='function'?Promise.resolve(result).then(value=>encode(value)):encode(result);
      },
      is_promise:value=>Boolean(value&&typeof value.then==='function')
    };
    runtime.setStdout({batched:value=>bindings.console?.log?.(value)});
    runtime.setStderr({batched:value=>bindings.console?.error?.(value)});
    const result=facade(bridge,json(bindings.input),`minipost_${String(id).replace(/\W/g,'_')}`);
    retained.add(result);return result;
  }
  function release(value){if(!value)return;retained.delete(value);try{value.destroy?.();}catch{}}
  async function invoke(function_,args,namespace){
    check();
    const values=runtime.toPy(JSON.parse(json(args))),helper=namespace.get('_mp_invoke');
    try{
      const task=helper(function_,values);
      try{return JSON.parse(await task);}finally{task.destroy?.();}
    }finally{values.destroy?.();helper.destroy?.();}
  }
  return {
    async execute(source,bindings,{kind='script',params=[],args=[],id='manual'}={}){
      const namespace=scope(bindings,id);
      let function_;
      try{
        const names=kind==='function'?params:[];
        if(!Array.isArray(names)||names.some(name=>typeof name!=='string'||!/^[_a-zA-Z][_a-zA-Z0-9]*$/.test(name))||new Set(names).size!==names.length)throw new TypeError('Python の引数名が不正です。');
        const body=String(source||'').split('\n').map(line=>'    '+line).join('\n');
        await runtime.runPythonAsync(`async def _minipost_entry(${names.join(',')}):\n${body}\n    pass\n`,{globals:namespace,filename:`minipost-${id}.py`});
        function_=namespace.get('_minipost_entry');
        return await invoke(function_,kind==='function'?args:[],namespace);
      }finally{function_?.destroy?.();release(namespace);}
    },
    async evaluateModule(source,bindings,{id='module'}={}){
      const namespace=scope(bindings,id);
      try{
        await runtime.runPythonAsync(String(source||''),{globals:namespace,filename:`minipost-${id}.py`});
        const names=runtime.runPython("[name for name, value in globals().items() if not name.startswith('_') and _mp_isfunction(value) and value.__module__ == __name__]",{globals:namespace});
        let exports;
        try{exports=names.toJs();}finally{names.destroy();}
        const output=Object.create(null);
        if(exports.includes('then'))throw new TypeError('Python モジュールの公開関数名に then は使用できません。');
        for(const name of exports){
          const function_=namespace.get(name);retained.add(function_);
          output[name]=(...args)=>invoke(function_,args,namespace);
        }
        return output;
      }catch(error){release(namespace);throw error;}
    },
    destroy(){destroyed=true;for(const value of retained)try{value.destroy?.();}catch{}retained.clear();}
  };
}
