import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const bytes=value=>value.buffer.slice(value.byteOffset,value.byteOffset+value.byteLength);

test('simultaneous Python preparations share verified asset reads and one cancelled waiter cannot poison the others',async t=>{
  const original=globalThis.fetch,calls=[];
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  globalThis.fetch=async url=>{
    calls.push(String(url));await gate;
    const data=await readFile(url);
    return {ok:true,status:200,arrayBuffer:async()=>bytes(data)};
  };
  t.after(()=>{globalThis.fetch=original;});
  const {loadPythonAssets}=await import('../static/python-runtime.mjs?coalesced-preparation');
  const controller=new AbortController();
  const cancelled=loadPythonAssets({signal:controller.signal}),surviving=loadPythonAssets();
  controller.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  release();
  const assets=await surviving;
  assert.equal(assets.version,'314.0.8');
  assert.equal(calls.length,Object.keys(assets.files).length);
  assert.equal(new Set(calls).size,calls.length);
  assert.strictEqual(await loadPythonAssets(),assets);
  await assert.rejects(loadPythonAssets({signal:controller.signal}),{name:'AbortError'});
  assert.equal(calls.length,Object.keys(assets.files).length);
});

test('a failed Python integrity check leaves no partial cache and the next preparation can retry',async t=>{
  const original=globalThis.fetch,calls=new Map();let corrupt=true;
  globalThis.fetch=async url=>{
    const key=String(url);calls.set(key,(calls.get(key)||0)+1);
    const data=corrupt&&key.endsWith('/pyodide.mjs')?new Uint8Array():await readFile(url);
    return {ok:true,status:200,arrayBuffer:async()=>bytes(data)};
  };
  t.after(()=>{globalThis.fetch=original;});
  const {loadPythonAssets}=await import('../static/python-runtime.mjs?retry-preparation');
  await assert.rejects(loadPythonAssets(),/検証に失敗.*pyodide\.mjs/);
  corrupt=false;
  const assets=await loadPythonAssets();
  assert.ok(assets.files['pyodide.asm.wasm'].byteLength>0);
  assert.equal(calls.size,Object.keys(assets.files).length);
  assert.ok([...calls.values()].every(count=>count===2));
});
