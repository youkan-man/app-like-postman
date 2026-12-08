import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {loadPyodide} from '../static/vendor-pyodide/pyodide.mjs';
import {createPythonExecutor} from '../static/python-runtime.mjs';
import {executeScript} from '../static/script-worker.mjs';

let runtime,python;
before(async()=>{
  runtime=await loadPyodide({indexURL:new URL('../static/vendor-pyodide/',import.meta.url).pathname,
    jsglobals:Object.create(null),convertNullToNone:true,stdout:()=>{},stderr:()=>{}});
  python=createPythonExecutor(runtime);
});
after(()=>python?.destroy());
const saved=(id,source,extra={})=>({id,name:id,source,input:'null',inputFormat:'json',timeoutMs:0,mode:'python',...extra});
const run=(source,{scripts=[],...context}={},options={})=>{
  const script=saved('python-test',source);
  return executeScript(source,{...context,scriptId:script.id,scripts:[script,...scripts]},
    {getPythonExecutor:()=>python,...options});
};

test('vendored runtime executes CPython and the offline standard library',async()=>{
  const result=await run('import sys, math, json, decimal, datetime\nreturn {"version": list(sys.version_info[:2]), "sqrt": math.sqrt(81), "decimal": str(decimal.Decimal("0.1") + decimal.Decimal("0.2")), "date": datetime.date(2026, 12, 8).isoformat()}');
  assert.deepEqual(result.result,{version:[3,14],sqrt:9,decimal:'0.3',date:'2026-12-08'});
});

test('Python dictionaries, lists, None, false and zero cross both API boundaries intact',async()=>{
  const result=await run('store.set("payload", input)\nvars.set("zero", 0)\nvars.set("false", False)\nvars.set("null", None)\nreturn store.get("payload")',
    {input:{zero:0,no:false,nothing:null,items:[null,false,0,'日本語']}});
  assert.deepEqual(result.result,{zero:0,no:false,nothing:null,items:[null,false,0,'日本語']});
  assert.deepEqual(result.dataWrites,[{key:'payload',value:result.result}]);
  assert.deepEqual(result.writes.primary.map(row=>[row.key,row.value]),[['zero','0'],['false','false'],['null','null']]);
});

test('Python print logs and explicit failure retain diagnostics without returning staged writes',async()=>{
  await assert.rejects(run('vars.set("pending", "discard")\nstore.set("pending", {"ok":True})\nprint("before failure")\nraise ValueError("stop here")'),error=>{
    assert.match(error.message,/stop here/);
    assert.deepEqual(error.logs,[{level:'log',message:'before failure'}]);
    assert.equal(error.writes,undefined);return true;
  });
});

test('Python saved functions accept named positional parameters',async()=>{
  const result=await run('return await functions.call("add", 7, 4)',{scripts:[saved('add','return left + right',{kind:'function',params:['left','right']})]});
  assert.equal(result.result,11);
});

test('Python modules expose public sync and async functions and keep their own state',async()=>{
  const module=saved('counter','count = 0\ndef next(value):\n    global count\n    count += value\n    return count\nasync def wrapped(value):\n    return {"value":next(value),"none":None}\ndef _hidden():\n    return "private"',{kind:'module'});
  const result=await run('helper = await modules.import_module("counter")\nfirst = await helper.next(2)\nsecond = await modules.call("counter", "wrapped", 3)\nreturn {"first":first,"second":second}',{scripts:[module]});
  assert.deepEqual(result.result,{first:2,second:{value:5,none:null}});
  await assert.rejects(run('return await modules.call("counter", "_hidden")',{scripts:[module]}),/見つかりません|公開/);
});

test('Python can await JavaScript functions and modules inside the same transaction',async()=>{
  const scripts=[saved('js-add','vars.set("from_js",left+right);return {sum:left+right,empty:null};',{kind:'function',params:['left','right'],mode:'javascript'}),
    saved('js-module','exports.double = value => value * 2;',{kind:'module',mode:'javascript'})];
  const result=await run('added = await functions.call("js-add", 2, 5)\ndoubled = await modules.call("js-module", "double", added["sum"])\nreturn [doubled, vars.get("from_js"), added["empty"]]',{scripts});
  assert.deepEqual(result.result,[14,'7',null]);
});

test('JavaScript can enter Python, await JavaScript and re-enter another Python function',async()=>{
  const scripts=[saved('caller','return await modules.call("py-module","compute",5);',{mode:'javascript'}),
    saved('py-module','async def compute(value):\n    result = await functions.call("js-bridge", value)\n    return {"value":result,"empty":None}',{kind:'module'}),
    saved('js-bridge','return await functions.call("py-final",value);',{kind:'function',params:['value'],mode:'javascript'}),
    saved('py-final','return value*3',{kind:'function',params:['value']})];
  const result=await executeScript(scripts[0].source,{scriptId:'caller',scripts},{getPythonExecutor:()=>python});
  assert.deepEqual(result.result,{value:15,empty:null});
});

test('Python pm.test lambdas and async callbacks retain structured assertion outcomes',async()=>{
  const result=await run('pm.test("zero", lambda: pm.expect(0).to.equal(0))\nasync def later():\n    import asyncio\n    await asyncio.sleep(0)\n    pm.expect({"ok":True, "nothing":None}).to.eql({"ok":True, "nothing":None})\nawait pm.test("async data", later)\nreturn True');
  assert.equal(result.result,true);
  assert.deepEqual(result.assertions.map(row=>[row.name,row.passed]),[['zero',true],['async data',true]]);
});

test('Python failed test records actual and expected values before rejecting',async()=>{
  await assert.rejects(run('pm.test("mismatch", lambda: pm.expect(3).to.equal(4))'),error=>{
    assert.equal(error.assertions.length,1);assert.equal(error.assertions[0].passed,false);
    assert.equal(error.assertions[0].actual,3);assert.equal(error.assertions[0].expected,4);return true;
  });
});

test('Python tools.assert_ exposes assertions without a reserved-keyword syntax error',async()=>{
  const result=await run('tools.assert_.equal(2, 2)\npm.test("tools equal", lambda: tools.assert_.equal(3, 3))\nreturn True');
  assert.equal(result.result,true);assert.equal(result.assertions[0].passed,true);
  await assert.rejects(run('pm.test("tools mismatch", lambda: tools.assert_.equal(2, 3))'),error=>{
    assert.equal(error.assertions[0].passed,false);assert.match(error.message,/equal|等|一致|Expected/);return true;
  });
});

test('Python request and response access uses existing live editor objects',async()=>{
  const result=await run('request.url = "https://example.test/updated"\nrequest.header.append({"key":"X-Test","value":"old"})\nrequest.header[0]["value"] = "new"\nrequest.body["raw"] = "updated"\nresponse.status = 201\nresponse.headers["x-answer"] = "yes"\nreturn [request.url, response["status"], pm.response.code]',
    {request:{method:'GET',url:'https://example.test/original',header:[],body:{mode:'raw',raw:'old'}},response:{status:200,body:'{}',body_json:{},headers:{}}});
  assert.deepEqual(result.result,['https://example.test/updated',201,201]);
  assert.equal(result.request.url,'https://example.test/updated');assert.equal(result.response.status,201);
  assert.deepEqual(result.request.header,[{key:'X-Test',value:'new'}]);
  assert.equal(result.request.body.raw,'updated');assert.equal(result.response.headers['x-answer'],'yes');
});

test('Python awaits host request calls with typed payloads',async()=>{
  const calls=[];
  const result=await run('result = await minipost.requests.send("saved-request", {"input": {"empty":None,"ok":False}})\nreturn result["body_json"]',{},
    {onCall:async(method,args)=>{calls.push({method,args});return {status:200,body_json:{items:[0,false,null]}};}});
  assert.deepEqual(calls,[{method:'requests.send',args:['saved-request',{input:{empty:null,ok:false}}]}]);
  assert.deepEqual(result.result,{items:[0,false,null]});
});

test('Python source namespaces do not leak between runs',async()=>{
  await run('global secret\nsecret = "first"\nreturn secret');
  await assert.rejects(run('return secret'),/NameError/);
});

test('Python syntax errors identify the saved script filename',async()=>{
  await assert.rejects(run('if True\n    return 1'),error=>/SyntaxError/.test(error.message)&&/minipost-python-test.py/.test(error.message));
});

test('Python modules reject an exported then before Promise assimilation',async()=>{
  await assert.rejects(run('return await modules.call("bad", "then")',{scripts:[saved('bad','def then(resolve):\n    return "unsafe"',{kind:'module'})]}),/then/);
});

test('Python bridge rejects prototype access and non-JSON outputs',async()=>{
  await assert.rejects(run('return vars.constructor'),/プロパティ/);
  await assert.rejects(run('return {1,2,3}'),/JSON/);
  await assert.rejects(run('return float("inf")'),/Out of range/);
  await assert.rejects(run('return {"large":2**80}'),/正確に表せる範囲/);
  assert.equal((await run('return str(2**80)')).result,'1208925819614629174706176');
});

test('Python empty and comment-only scripts execute without an artificial indentation error',async()=>{
  assert.equal((await run('')).result,null);
  assert.equal((await run('# A valid Python comment')).result,null);
});
