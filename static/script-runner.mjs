/** Explicit JavaScript/Python execution in an opaque-origin, network-denied Worker. */
import {scriptExecutorSource} from './script-worker.mjs';
import {loadPythonAssets,loadPythonRuntime,createPythonExecutor,snapshotPythonRuntime} from './python-runtime.mjs';

const workerSource = `
${scriptExecutorSource()}
const loadPythonRuntime = ${loadPythonRuntime.toString()};
const createPythonExecutor = ${createPythonExecutor.toString()};
const snapshotPythonRuntime = ${snapshotPythonRuntime.toString()};
const pendingCalls = new Map();
let callId = 0, started = false, python;
const hostCall = (method,args,context={}) => new Promise((resolve,reject) => {
  const id=++callId;pendingCalls.set(id,{resolve,reject});
  try{self.postMessage({type:'call',id,method,args,...context});}
  catch(error){pendingCalls.delete(id);reject(error);}
});
const getPythonExecutor=()=>python ||= (async()=>{
  self.postMessage({type:'phase',phase:'preparing',language:'python'});
  const executor=createPythonExecutor(await loadPythonRuntime(await hostCall('python.runtime.assets',[])));
  self.postMessage({type:'phase',phase:'running',language:'python'});
  return executor;
})();
self.onmessage = async ({data}) => {
  if (data?.type === 'call-result') {
    const pending = pendingCalls.get(data.id);
    if (!pending) return;
    pendingCalls.delete(data.id);
    if (data.ok) pending.resolve(data.value);
    else { const error = new Error(data.error || '操作を実行できません。'); error.name = data.name || 'Error';if(Array.isArray(data.assertions))error.assertions=data.assertions;if(Array.isArray(data.logs))error.logs=data.logs;pending.reject(error); }
    return;
  }
  if(data?.type==='prepare'&&!started&&!python){
    try{
      const runtime=await loadPythonRuntime(data.assets);
      let snapshot;
      // This branch has received no source or context. Only its pristine image
      // is allowed into the host cache; user-execution Workers cannot publish it.
      if(!data.assets.snapshot)try{snapshot=snapshotPythonRuntime(runtime);}catch{}
      python=Promise.resolve(createPythonExecutor(runtime));
      self.postMessage({type:'prepared',snapshot},snapshot?[snapshot.buffer]:[]);
    }catch(error){self.postMessage({type:'prepare-error',error:String(error?.message||error)});}
    return;
  }
  if (data?.type !== 'start' || started) return;
  started = true;
  try {
    const result = await executeScript(data.source, data.context, {
      getPythonExecutor,
      onLog:log => self.postMessage({type:'log', log}),
      onAssertion:assertion => self.postMessage({type:'assertion', assertion}),
      onCall:(method, args, {variables,primaryRows,workspace,requestRef,ribbonScopeId}) => new Promise((resolve, reject) => {
        const id = ++callId; pendingCalls.set(id, {resolve, reject});
        try { self.postMessage({type:'call', id, method, args, variables,primaryRows,workspace,requestRef,ribbonScopeId}); }
        catch (error) { pendingCalls.delete(id); reject(error); }
      })
    });
    self.postMessage({type:'result', result});
  } catch (error) {
    self.postMessage({type:'result', result:{ok:false, error:String(error?.message || error), name:error?.name, stack:error?.stack, logs:error?.logs || [],assertions:error?.assertions || []}});
  }
};`;

const bridgeSource = `
let active = null, channel = null;
const transferables=value=>{
  const buffers=new Set(),assets=value.assets||(value.type==='call-result'&&value.value?.version==='314.0.8'?value.value:null);
  // Only bootstrap buffers need ownership transfer. Walking an arbitrary
  // workspace or large response here would add cost to every JavaScript call.
  const values=assets?[...Object.values(assets.files||{}),assets.snapshot]:value.type==='prepared'?[value.snapshot]:[];
  for(const current of values){
    if(current instanceof ArrayBuffer)buffers.add(current);
    else if(ArrayBuffer.isView(current)&&current.buffer instanceof ArrayBuffer)buffers.add(current.buffer);
  }
  return [...buffers];
};
addEventListener('message', event => {
  if (event.source !== parent) return;
  const data = event.data;
  if (data?.channel === channel && data.abort) { active?.terminate(); active = null; return; }
  if (data?.channel === channel && ['call-result','start'].includes(data.type)&&active) { active.postMessage(data,transferables(data)); return; }
  if (active || !['start','prepare'].includes(data?.type)) return;
  channel = data.channel;
  const url = URL.createObjectURL(new Blob([${JSON.stringify(workerSource)}], {type:'text/javascript'}));
  try {
    active = new Worker(url); URL.revokeObjectURL(url);
    active.onmessage = event => {
      const message={...event.data,channel};parent.postMessage(message, '*',transferables(message));
      if (['result','prepare-error'].includes(event.data?.type)) { active?.terminate(); active = null; }
    };
    active.onerror = event => {
      parent.postMessage({channel, type:'result', result:{ok:false, error:event.message}}, '*');
      active?.terminate(); active = null;
    };
    const message={type:data.type,source:data.source,context:data.context,assets:data.assets};
    active.postMessage(message,transferables(message));
  } catch (error) {
    URL.revokeObjectURL(url);
    parent.postMessage({channel, type:'result', result:{ok:false, error:String(error.message)}}, '*');
    active?.terminate(); active = null;
  }
});
parent.postMessage({ready:true}, '*');`;

let pythonImage = null, pythonSpare = null;
const PYTHON_SPARE_IDLE_MS = 30000;

function sandboxFrame(className='script-sandbox'){
  const frame=document.createElement('iframe');
  const channel=Array.from(crypto.getRandomValues(new Uint8Array(16)),value=>value.toString(16).padStart(2,'0')).join('');
  frame.className=className;frame.hidden=true;frame.title='スクリプト実行';frame.setAttribute('sandbox','allow-scripts');
  frame.srcdoc=`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; connect-src blob:;"><script>${bridgeSource.replace(/<\/script/gi,'<\\/script')}<\/script>`;
  return {frame,channel};
}

function waitForPreparation(promise,signal){
  signal?.throwIfAborted();
  if(!signal)return promise;
  return new Promise((resolve,reject)=>{
    const abort=()=>{signal.removeEventListener('abort',abort);reject(signal.reason||new DOMException('スクリプトを停止しました。','AbortError'));};
    signal.addEventListener('abort',abort,{once:true});
    promise.then(value=>{signal.removeEventListener('abort',abort);signal.aborted?abort():resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(error);});
  });
}

function createPythonSpare(){
  const slot={...sandboxFrame('script-runtime-preparation'),claimed:false,disposed:false};
  const {frame,channel}=slot,loading=new AbortController();
  let resolveReady,rejectReady,resolveFrame,prepared=false,idleTimer;
  const frameReady=new Promise(resolve=>{resolveFrame=resolve;});
  slot.ready=new Promise((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
  // A spare can outlive the editor that requested it; its errors are reported
  // to actual waiters, never as unhandled promises after navigation or Stop.
  slot.ready.catch(()=>{});
  const bootTimer=setTimeout(()=>slot.dispose(new Error('Python の実行準備がタイムアウトしました。')),30000);
  slot.dispose=(error=new DOMException('スクリプトを停止しました。','AbortError'))=>{
    if(slot.disposed)return;
    slot.disposed=true;clearTimeout(bootTimer);clearTimeout(idleTimer);loading.abort();
    window.removeEventListener('message',receive);
    try{frame.contentWindow?.postMessage({channel,abort:true},'*');}catch{}
    frame.remove();if(pythonSpare===slot)pythonSpare=null;
    if(!prepared)rejectReady(error);
  };
  slot.claim=()=>{slot.claimed=true;clearTimeout(idleTimer);frame.className='script-sandbox';if(pythonSpare===slot)pythonSpare=null;};
  const receive=event=>{
    if(slot.disposed||event.source!==frame.contentWindow)return;
    const data=event.data;
    if(data?.ready){resolveFrame();return;}
    if(data?.channel!==channel)return;
    if(data.type==='prepare-error'||data.type==='result'&&!data.result?.ok){slot.dispose(new Error(data.error||data.result?.error||'Python の実行準備に失敗しました。'));return;}
    if(data.type!=='prepared'||prepared)return;
    // The listener is removed BEFORE any user source is sent to this Worker.
    // Thus a script cannot replace the pristine cache by forging a message.
    prepared=true;clearTimeout(bootTimer);window.removeEventListener('message',receive);
    const image=data.snapshot;
    if(!pythonImage&&ArrayBuffer.isView(image)&&image.byteLength>0&&image.byteLength<=64*1024*1024)pythonImage=image;
    if(!slot.claimed)idleTimer=setTimeout(()=>slot.dispose(),PYTHON_SPARE_IDLE_MS);
    resolveReady();
  };
  window.addEventListener('message',receive);
  Promise.all([frameReady,loadPythonAssets({signal:loading.signal})]).then(([,assets])=>{
    if(slot.disposed)return;
    frame.contentWindow.postMessage({channel,type:'prepare',assets:pythonImage?{...assets,snapshot:pythonImage}:assets},'*');
  }).catch(error=>slot.dispose(error));
  document.body.append(frame);
  return slot;
}

function ensurePythonSpare(){
  if(!pythonSpare||pythonSpare.disposed)pythonSpare=createPythonSpare();
  return pythonSpare;
}

/** Warm one pristine, single-use Python Worker while the user edits. Cancelling
 * a waiter never hands a partly initialized image to an execution. */
export function prepareScriptRuntime({python=false,signal}={}){
  if(!python)return Promise.resolve();
  if(signal?.aborted)return Promise.reject(signal.reason||new DOMException('スクリプトを停止しました。','AbortError'));
  return waitForPreparation(ensurePythonSpare().ready,signal);
}

async function pythonAssetsForExecution(signal){
  const assets=await loadPythonAssets({signal});
  if(!pythonImage)await waitForPreparation(ensurePythonSpare().ready,signal);
  signal?.throwIfAborted();
  return pythonImage?{...assets,snapshot:pythonImage}:assets;
}

export function runScript(source, context = {}, {signal, timeoutMs = 5000, onLog, onCall, onAssertion, onPhase} = {}) {
  if (signal?.aborted) {
    const error = new DOMException('スクリプトを停止しました。', 'AbortError'); error.logs = [];error.assertions=[];
    return Promise.reject(error);
  }
  const saved=context.scriptId?(context.workspace?.scripts||context.scripts||[]).find(script=>script.id===context.scriptId):context.inlineScript;
  if (!String(source || '').trim()&&saved?.mode!=='actions'&&saved?.kind!=='module') return Promise.resolve({ok:true, result:undefined, assertions:[],writes:{primary:[], environment:[], globals:[]}, dataWrites:[], ribbonScopeId:context.ribbonScopeId ?? null, ribbonWrites:[], logs:[],...(context.workspace?{workspaceTransaction:true,workspaceWrites:[],primaryExpected:[],changedRequests:[]}: {})});
  return new Promise((resolve, reject) => {
    const python=saved?.mode==='python',language=python?'python':saved?.mode==='actions'?'actions':'javascript';
    const slot=python?ensurePythonSpare():null;
    slot?.claim();
    const {frame,channel}=slot||sandboxFrame();
    const calls = new AbortController(), logs = [], assertions = [],seenCalls = new Set();
    let settled = false, started = false, timer;
    const phase=(phase,kind=language)=>{try{const pending=onPhase?.({phase,language:kind});pending?.catch?.(()=>{});}catch{}};
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      window.removeEventListener('message', receive); signal?.removeEventListener('abort', abort);
      calls.abort();
      if(slot)slot.dispose();
      else {try { frame.contentWindow?.postMessage({channel, abort:true}, '*'); } catch {}frame.remove();}
      if (error) { error.logs = error.logs?.length ? error.logs : logs.slice();error.assertions=error.assertions?.length?error.assertions:assertions.slice();reject(error); }
      else resolve(value);
    };
    const abort = () => finish(new DOMException('スクリプトを停止しました。', 'AbortError'));
    const answerCall = async data => {
      if (seenCalls.has(data.id)) return;
      seenCalls.add(data.id);
      let reply;
      try {
        if (!Array.isArray(data.args)) throw new Error('スクリプトの操作引数が不正です。');
        if (data.method!=='python.runtime.assets'&&typeof onCall !== 'function') throw new Error(`この実行環境では ${data.method} を利用できません。`);
        const value = data.method==='python.runtime.assets'?await pythonAssetsForExecution(calls.signal):await onCall(data.method, data.args, {signal:calls.signal, variables:data.variables,primaryRows:data.primaryRows,workspace:data.workspace,requestRef:data.requestRef,ribbonScopeId:data.ribbonScopeId});
        reply = {ok:true, value};
      } catch (error) { reply = {ok:false, error:String(error?.message || error), name:error?.name || 'Error',...(Array.isArray(error?.assertions)?{assertions:error.assertions}:{}),...(Array.isArray(error?.logs)?{logs:error.logs}:{})}; }
      if (settled) return;
      try { frame.contentWindow?.postMessage({channel, type:'call-result', id:data.id, ...reply}, '*'); }
      catch (error) {
        try { frame.contentWindow?.postMessage({channel, type:'call-result', id:data.id, ok:false, error:String(error.message)}, '*'); }
        catch (failure) { finish(failure); }
      }
    };
    const receive = event => {
      if (settled || event.source !== frame.contentWindow) return;
      const data = event.data;
      if (data?.ready && !started) {
        started = true;
        try { frame.contentWindow.postMessage({channel, type:'start', source:String(source), context}, '*');if(!settled)phase('running'); }
        catch (error) { finish(error); }
        return;
      }
      if (data?.channel !== channel) return;
      if(data.type==='phase'&&['preparing','running'].includes(data.phase)){phase(data.phase,data.language==='python'?'python':language);return;}
      if(data.type==='assertion'){
        if(!data.assertion||typeof data.assertion.passed!=='boolean')return;
        assertions.push(data.assertion);try{const pending=onAssertion?.(structuredClone(data.assertion));pending?.catch?.(()=>{});}catch{}return;
      }
      if (data.type === 'log') {
        if (!data.log || typeof data.log.message !== 'string') return;
        logs.push(data.log);
        try { const pending = onLog?.(structuredClone(data.log)); pending?.catch?.(() => {}); } catch {}
        return;
      }
      if (data.type === 'call') { void answerCall(data); return; }
      if (data.type !== 'result') return;
      const result = data.result;
      if (!result?.ok) {
        const error = new Error(result?.error || 'スクリプトを実行できません。');
        error.name = result?.name || 'Error'; error.logs = result?.logs || logs;error.assertions=result?.assertions || assertions;
        if (result?.stack) error.stack = result.stack;
        finish(error);
      } else if (!result.writes || !['primary', 'environment', 'globals'].every(key => Array.isArray(result.writes[key])) || !Array.isArray(result.dataWrites) || result.ribbonScopeId !== (context.ribbonScopeId ?? null) || (result.ribbonWrites !== undefined && !Array.isArray(result.ribbonWrites)) || !Array.isArray(result.logs) || (Boolean(result.workspaceTransaction)!==Boolean(context.workspace)) || (result.workspaceTransaction&&!Array.isArray(result.workspaceWrites))) {
        finish(new Error('スクリプトの結果形式が不正です。'));
      } else finish(null, result);
    };
    signal?.addEventListener('abort', abort, {once:true});
    if (timeoutMs > 0) timer = setTimeout(() => finish(new Error(`スクリプトが${timeoutMs} msの制限時間を超えました。`)), timeoutMs);
    phase('preparing');
    if(settled)return;
    if(slot){
      slot.ready.then(()=>{
        if(settled)return;
        window.addEventListener('message',receive);
        receive({source:frame.contentWindow,data:{ready:true}});
        // Prepare at most one fresh successor, never reusing a Worker that has
        // executed user code. Fast repeated runs still use the cached image.
        if(!settled)ensurePythonSpare().ready.catch(()=>{});
      },error=>finish(error));
    }else {window.addEventListener('message',receive);document.body.append(frame);}
  });
}
