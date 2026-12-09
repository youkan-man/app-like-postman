import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {createScriptLibraries,validateScriptLibraryFields,functionArguments} from '../static/script-libraries.mjs';
import {moduleExportNames} from '../static/script-callables.mjs';
import {newScript,validScripts,applyScriptWrites} from '../static/scripts.mjs';
import {createWorkspaceModel} from '../static/workspace-api.mjs';
import {exportWorkspace,readWorkspaceBundle,mergeWorkspace} from '../static/workspace-data.mjs';
import {createScriptIntelligence} from '../static/script-intelligence.mjs';
import {executeScript,scriptExecutorSource} from '../static/script-worker.mjs';
import {makeScriptContext} from '../static/script-host.mjs';
import {PrimaryVariables} from '../static/runtime.mjs';

const saved=(id,kind,source,extra={})=>({...newScript(id),id,kind,source,...extra});
const workspace=scripts=>({version:2,collections:[],environments:[],globals:[],tabs:[],history:[],scripts,scriptBindings:{},scriptData:{},relations:[],revisions:{},settingHistory:{}});
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
function fixture(scripts,{bindings={},checkActive=()=>{},factory=createScriptLibraries,onModule=()=>{}}={}){
  const library=factory({getScripts:()=>scripts,getBindings:id=>bindings[id],checkActive,
    invokeFunction:async(script,args,scope)=>new AsyncFunction('scope','args',`const {functions,modules}=scope;return (async function(${(script.params||[]).join(',')}){${script.source}\n})(...args);`)(scope,args),
    evaluateModule:async(script,scope)=>{
      onModule(script);const module={exports:{}};
      await new AsyncFunction('functions','modules','exports','module',script.source)(scope.functions,scope.modules,module.exports,module);
      if(Object.hasOwn(module.exports,'then'))throw new TypeError('then export is not supported');
      return module.exports;
    }
  });
  return library.forBinding();
}

test('saved function arguments preserve positional and named types, missing values and mutation isolation',()=>{
  const script={params:['count','enabled','payload']},input={count:0,enabled:false,payload:{items:[1]}};
  const args=functionArguments(script,input);args[2].items.push(2);
  assert.deepEqual(args,[0,false,{items:[1,2]}]);assert.deepEqual(input.payload.items,[1]);
  assert.deepEqual(functionArguments(script,{count:null}),[null,undefined,undefined]);
  assert.deepEqual(functionArguments(script,[]),[]);assert.deepEqual(functionArguments(script,null),[]);
  assert.throws(()=>functionArguments(script,'text'),/JSON/);
  assert.throws(()=>functionArguments({kind:'module'},{key:'value'}),/JSON配列/);
});

test('functions expose typed arguments, async results, child calls and cloned return values',async()=>{
  const scripts=[saved('add','function','return left+right;',{params:['left','right']}),
    saved('twice','function','return await functions.call("add", value, value);',{params:['value']}),
    saved('copy','function','value.items.push(3);return value;',{params:['value']})];
  const {functions}=fixture(scripts),input={items:[1]};
  assert.equal(await functions.call('twice',3),6);assert.deepEqual(await functions.call('copy',input),{items:[1,3]});assert.deepEqual(input,{items:[1]});
  assert.deepEqual(functions.list().map(({id,params})=>({id,params})),[{id:'add',params:['left','right']},{id:'twice',params:['value']},{id:'copy',params:['value']}]);
});

test('module exports preserve closures and initialize once for concurrent and later imports',async()=>{
  let evaluations=0;
  const scripts=[saved('counter','module','let count=0;exports.next=()=>++count;exports.label="counter";')];
  const {modules}=fixture(scripts,{onModule:()=>evaluations++});
  const [left,right]=await Promise.all([modules.import('counter'),modules.import('counter')]);
  assert.equal(left,right);assert.equal(evaluations,1);assert.equal(left.label,'counter');
  assert.equal(await left.next(),1);assert.equal(await modules.call('counter','next'),2);assert.equal(evaluations,1);
  assert.equal(Object.getPrototypeOf(left),null);assert.equal(Object.isFrozen(left),true);
});

test('CommonJS object replacement and a default callable work',async()=>{
  const {modules}=fixture([saved('math','module','module.exports={add:(a,b)=>a+b};'),saved('default','module','module.exports=value=>value*2;')]);
  assert.equal(await modules.call('math','add',2,4),6);assert.equal(await modules.call('default','default',5),10);
});

test('module functions and saved functions use their own import binding group',async()=>{
  const scripts=[saved('original','function','return "original";',{name:'Shared'}),saved('copy','function','return "copy";',{name:'Shared'}),
    saved('module','module','exports.run=()=>functions.call("Shared");',{bindingId:'imported'}),
    saved('parent','function','return await modules.call("old-module","run");',{bindingId:'parent'})];
  const {functions,modules}=fixture(scripts,{bindings:{imported:{Shared:'copy'},parent:{'old-module':'module'}}});
  assert.equal(await functions.call('parent'),'copy');assert.equal(await modules.call('module','run'),'copy');
  await assert.rejects(()=>functions.call('Shared'),/重複/);
});

test('missing references, wrong kinds, missing exports and stale bound targets fail clearly',async()=>{
  const scripts=[saved('script','script','return 1;'),saved('function','function','return 2;'),saved('module','module','exports.value=3;')];
  const {functions,modules}=fixture(scripts);
  await assert.rejects(()=>functions.call('missing'),/見つかりません/);
  await assert.rejects(()=>functions.call('script'),/関数ではありません/);
  await assert.rejects(()=>modules.call('function','run'),/モジュールではありません/);
  await assert.rejects(()=>modules.call('module','value'),/公開関数/);
  await assert.rejects(()=>modules.call('module','missing'),/公開関数/);
  await assert.rejects(()=>modules.call('module','a.b'),/関数名/);
  const bound=createScriptLibraries({getScripts:()=>scripts,getBindings:()=>({module:'deleted'})}).forBinding('bound');
  await assert.rejects(()=>bound.modules.import('module'),/見つかりません/);
});

test('direct and concurrent circular module initialization rejects instead of hanging',async()=>{
  const scripts=[saved('a','module','const b=await modules.import("b");exports.run=()=>b.run();'),
    saved('b','module','const a=await modules.import("a");exports.run=()=>a.run();')];
  await assert.rejects(()=>fixture(scripts).modules.import('a'),/循環/);
  const {modules}=fixture(scripts);
  await assert.rejects(()=>Promise.all([modules.import('a'),modules.import('b')]),/循環/);
  await assert.rejects(()=>fixture([saved('self','module','await modules.import("self");')]).modules.import('self'),/循環/);
});

test('acyclic nested imports and importing a loaded module from its function work',async()=>{
  const {modules}=fixture([saved('base','module','exports.value=()=>4;'),saved('use','module','const base=await modules.import("base");exports.run=async()=>{const self=await modules.import("use");return base.value();};')]);
  assert.equal(await modules.call('use','run'),4);
});

test('failed initialization can retry and editing a loaded source invalidates its cache',async()=>{
  let attempts=0;
  const scripts=[saved('edit','module','throw new Error("broken");')],{modules}=fixture(scripts,{onModule:()=>attempts++});
  await assert.rejects(()=>modules.import('edit'),/broken/);await assert.rejects(()=>modules.import('edit'),/broken/);
  assert.equal(attempts,2);scripts[0].source='exports.value=()=>5;';assert.equal(await modules.call('edit','value'),5);
  scripts[0].source='exports.value=()=>8;';assert.equal(await modules.call('edit','value'),8);assert.equal(attempts,4);
});

test('module accessors, noncallable exports, unsafe names and uncloneable results are rejected',async()=>{
  const scripts=[saved('getter','module','Object.defineProperty(exports,"get",{enumerable:true,get(){throw new Error("must not invoke");}});'),
    saved('bad','module','exports.constructor=()=>1;'),saved('clone','module','exports.run=()=>()=>1;')];
  const {modules}=fixture(scripts);
  await assert.rejects(()=>modules.import('getter'),/getter/);await assert.rejects(()=>modules.import('bad'),/関数名/);
  await assert.rejects(()=>modules.call('clone','run'),error=>error.name==='DataCloneError');
});

test('cancellation is checked before and after every saved function and module call',async()=>{
  let stopped=false;
  const checkActive=()=>{if(stopped)throw Object.assign(new Error('stopped'),{name:'AbortError'});};
  const {functions,modules}=fixture([saved('f','function','return 1;'),saved('m','module','exports.run=()=>2;')],{checkActive});
  const loaded=await modules.import('m');stopped=true;
  await assert.rejects(()=>functions.call('f'),{name:'AbortError'});await assert.rejects(()=>loaded.run(),{name:'AbortError'});
  assert.throws(()=>modules.list(),{name:'AbortError'});
});

test('the serialized factory has no ambient module dependencies',async()=>{
  const factory=vm.runInNewContext(`(${createScriptLibraries.toString()})`,{structuredClone});
  const {functions,modules}=fixture([saved('f','function','return input+1;',{params:['input']}),saved('m','module','exports.call=()=>functions.call("f",2);')],{factory});
  assert.equal(await functions.call('f',2),3);assert.equal(await modules.call('m','call'),3);
});

test('module export suggestions cover JS assignments and top-level Python definitions without evaluating code',()=>{
  assert.deepEqual(moduleExportNames({source:'exports.add=(a,b)=>a+b; module.exports.other = async()=>1;exports.add=()=>2;'}),['add','other']);
  assert.deepEqual(moduleExportNames({mode:'python',source:'def add(a,b):\n    return a+b\nasync def fetch():\n    pass\ndef _private(): pass\nclass C:\n    def method(self): pass'}),['add','fetch']);
});

test('workspace, saved script and revision validators agree on optional library metadata',()=>{
  const valid=[{kind:'function',params:['input','response'],mode:'python'},{kind:'module',mode:'javascript',entryPoint:'run'},{kind:'function',mode:'actions',params:[]}];
  for(const fields of valid){const script=saved('valid',fields.kind,'',fields);assert.equal(validateScriptLibraryFields(script),true);assert.equal(validScripts([script]),true);assert.equal(createWorkspaceModel(workspace([script])).validate(),true);}
  const invalid=[{kind:'unknown'},{mode:'ruby'},{kind:'module',mode:'actions'},{params:['same','same']},{params:['return']},{params:['a-b']},{params:'input'},{entryPoint:'x.y'},{entryPoint:'then'}];
  for(const fields of invalid){
    const script=saved('bad','function','',fields);assert.throws(()=>validateScriptLibraryFields(script));assert.equal(validScripts([script]),false);assert.throws(()=>createWorkspaceModel(workspace([script])).validate());
    const ws=workspace([saved('current','script','')]);ws.revisions['script:current']=[{value:fields}];assert.throws(()=>readWorkspaceBundle(exportWorkspace(ws)));
  }
});

test('full export and repeated merge preserve module sources, params and declarative call references',()=>{
  const module=saved('module','module','exports.run=(value)=>value+1;',{name:'Reusable',entryPoint:'run'});
  const fn=saved('function','function','return value*2;',{name:'Double',params:['value'],mode:'python'});
  const caller=saved('caller','script','',{mode:'actions',actions:[{id:'call',type:'call',moduleRef:'Reusable',functionName:'run',arguments:[{source:'literal',value:'2',valueType:'number'}],resultVariable:'answer'}]});
  const source=workspace([module,fn,caller]);source.revisions['script:caller']=[{value:structuredClone(caller)}];
  source.settingHistory['script:caller']=[{before:structuredClone(caller),after:structuredClone(caller)}];
  const restored=readWorkspaceBundle(exportWorkspace(source)).workspace;assert.deepEqual(restored,source);
  const target=workspace([saved('existing','module','exports.run=()=>99;',{name:'Reusable'})]);
  mergeWorkspace(target,source);mergeWorkspace(target,source);
  for(const offset of [1,4]){
    const imported=target.scripts[offset],call=target.scripts[offset+2];assert.notEqual(imported.id,'module');assert.equal(call.actions[0].moduleRef,imported.id);
    const versions=[target.revisions['script:'+call.id][0].value,target.settingHistory['script:'+call.id][0].before,target.settingHistory['script:'+call.id][0].after];
    for(const previous of versions)assert.equal(previous.actions[0].moduleRef,imported.id);
  }
  assert.notEqual(target.scripts[1].id,target.scripts[4].id);assert.equal(source.scripts[2].actions[0].moduleRef,'Reusable');
});

test('imported missing, ambiguous and bound missing call targets stay dangling',()=>{
  const call=(id,moduleRef)=>saved(id,'script','',{mode:'actions',actions:[{type:'call',moduleRef,functionName:'run',arguments:[]}]});
  const source=workspace([saved('a','module','',{name:'Duplicate'}),saved('b','module','',{name:'Duplicate'}),call('missing','Existing'),call('ambiguous','Duplicate'),{...call('bound','a'),bindingId:'broken'}]);
  source.scriptBindings.broken={a:'deleted'};
  const target=workspace([saved('Existing','module','exports.run=()=>1;'),saved('Duplicate','module','exports.run=()=>2;')]);mergeWorkspace(target,source);
  for(const script of target.scripts.slice(4))assert.equal(target.scripts.some(other=>other.id===script.actions[0].moduleRef),false);
});

test('language service provides function parameters, module globals and bound library names',()=>{
  const service=createScriptIntelligence();
  try{
    const scripts=[saved('f','function','return response.name;',{name:'Lookup',params:['response'],input:'[{"name":"A","count":2}]'}),saved('m','module','exports.run=()=>1;',{name:'Helpers'}),saved('py','function','return 1',{mode:'python',params:[]})];
    const context={scripts,scriptId:'f',inputSource:scripts[0].input,inputFormat:'json'};
    const source='return response.';
    const result=service.analyze(source,source.length,{context,explicit:true});assert.deepEqual(result.completion.items.map(item=>item.label),['count','name']);
    const names='await functions.call("';assert.ok(service.analyze(names,names.length,{context,explicit:true}).completion.items.some(item=>item.label==='Lookup'));
    const moduleSource='exports.run=()=>modules.call("Helpers","run");';
    assert.equal(service.analyze(moduleSource,moduleSource.length,{context:{...context,scriptId:'m'}}).diagnostics.filter(item=>item.severity==='error').length,0);
    const code='const helpers=await modules.import("Helpers"); helpers.';
    assert.ok(service.analyze(code,code.length,{context,explicit:true}).completion.items.some(item=>item.label==='run'));
  }finally{service.dispose();}
});

function runFixture(scripts){
  const state=workspace(scripts),primary=new PrimaryVariables();
  return {state,primary,run:async(id,input,options={})=>executeScript(scripts.find(script=>script.id===id)?.source||'',makeScriptContext(state,primary,{scriptId:id,input}),options)};
}

test('actual Worker executor shares cached module closures, functions and scripts.run in one committed transaction',async()=>{
  const scripts=[saved('counter','module','let count=0;exports.next=(amount)=>{count+=amount;vars.set("count",count);store.set("count",count);pm.test("count updated",()=>pm.expect(vars.get("count")).to.equal(String(count)));return count;};',{name:'Counter',entryPoint:'next'}),
    saved('add','function','return await modules.call("Counter","next",amount);',{params:['amount']}),
    saved('parent','script','const counter=await modules.import("Counter");return [await counter.next(1),await scripts.run("add",{amount:2}),await scripts.run("counter",[3])];')];
  const {state,primary,run}=runFixture(scripts),output=await run('parent');
  assert.deepEqual(output.result,[1,3,6]);assert.equal(output.assertions.length,3);assert.ok(output.assertions.every(row=>row.passed));
  assert.equal(primary.get('count'),undefined);assert.deepEqual(state.scriptData,{});
  applyScriptWrites(state,primary,null,output);assert.equal(primary.get('count'),'6');assert.equal(state.scriptData.count,6);
});

test('module initialization cycles through scripts.run fail promptly instead of waiting on their own load',async()=>{
  for(const child of [
    saved('child','script','return await modules.call("module","run");'),
    saved('child','function','return await modules.call("module","run");'),
    saved('child','module','await modules.call("module","run"); exports.run=()=>1;',{entryPoint:'run'})
  ]){
    const scripts=[saved('module','module','store.set("pending",true); await scripts.run("child"); exports.run=()=>1;', {entryPoint:'run'}),child];
    const {state,primary,run}=runFixture(scripts),before=structuredClone(state);
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),500);
    try{await assert.rejects(()=>run('module',null,{signal:controller.signal}),/モジュールの読み込みが循環/);}
    finally{clearTimeout(timer);}
    assert.deepEqual(state,before);assert.equal(primary.get('pending'),undefined);
  }
});

test('actual function and module failures retain checks and discard every nested write',async()=>{
  const scripts=[saved('module','module','exports.verify=async()=>{vars.set("pending","module");store.set("pending",true);pm.test("first",()=>pm.expect(1).to.equal(1));await pm.test("mismatch",async()=>pm.expect(2).to.equal(3));};'),
    saved('function','function','minipost.globals.set("pending","function");return await modules.call("module","verify");'),
    saved('parent','script','vars.set("before","parent");return await functions.call("function");')];
  const {state,primary,run}=runFixture(scripts),before=structuredClone(state),checks=[];
  await assert.rejects(()=>run('parent',null,{onAssertion:check=>checks.push(check)}),error=>{assert.equal(error.assertions.length,2);assert.equal(error.assertions[1].expected,3);assert.equal(error.assertions[1].actual,2);return true;});
  assert.equal(checks.length,2);assert.deepEqual(state,before);assert.equal(primary.get('before'),undefined);assert.equal(primary.get('pending'),undefined);
});

test('module calls await tests started inside exported async functions even when not explicitly awaited by user code',async()=>{
  const scripts=[saved('module','module','exports.run=()=>{pm.test("async check",async()=>{await tools.flow.delay(1);pm.expect(false).to.equal(true);});return 1;};'),saved('parent','script','return modules.call("module","run");')];
  const {run}=runFixture(scripts);
  await assert.rejects(()=>run('parent'),error=>{assert.equal(error.assertions.length,1);assert.equal(error.assertions[0].passed,false);return true;});
});

test('no-code function and module actions resolve typed arguments and expose outputs to later checks',async()=>{
  const scripts=[saved('function','function','return {count:value,enabled:flag};',{params:['value','flag']}),
    saved('module','module','exports.format=value=>String(value.count)+":"+value.enabled;'),
    saved('actions','script','',{mode:'actions',actions:[
      {id:'function-call',type:'call',moduleRef:'function',functionName:'',arguments:[{source:'literal',value:'0',valueType:'number'},{source:'literal',value:'false',valueType:'boolean'}],resultVariable:'value'},
      {id:'module-call',type:'call',moduleRef:'module',functionName:'format',arguments:[{source:'result',path:''}],resultVariable:'formatted'},
      {id:'assert',type:'assert',assertions:[{name:'formatted output',source:'result',path:'',operator:'eq',value:'0:false',valueType:'text'}]}
    ]})];
  const {state,primary,run}=runFixture(scripts),output=await run('actions');
  assert.equal(output.result,'0:false');assert.equal(output.assertions.length,1);assert.equal(output.assertions[0].passed,true);
  applyScriptWrites(state,primary,null,output);assert.equal(primary.get('formatted'),'0:false');assert.equal(primary.get('value'),'{"count":0,"enabled":false}');
});

test('function params can shadow host names and standalone module execution reports exports or invokes its entry point',async()=>{
  const scripts=[saved('shadow','function','return [input, response, request];',{params:['input','response','request']}),saved('m','module','exports.echo=value=>value;')];
  const {run}=runFixture(scripts);
  assert.deepEqual((await run('shadow',{input:0,response:false,request:null})).result,[0,false,null]);
  assert.deepEqual((await run('m')).result,{exports:['echo']});scripts[1].entryPoint='echo';
  assert.equal((await run('m',['value'])).result,'value');
});

test('actual imported JS aliases and declarative calls stay within each copied library group',async()=>{
  const source=workspace([saved('fn','function','return "source";',{name:'Shared'}),saved('module','module','exports.run=()=>functions.call("Shared");',{name:'Module'}),
    saved('caller','script','return modules.call("Module","run");')]);
  const target=workspace([saved('fn','function','return "original";',{name:'Shared'}),saved('module','module','exports.run=()=>"original";',{name:'Module'})]);
  mergeWorkspace(target,source);mergeWorkspace(target,source);
  const primary=new PrimaryVariables();
  for(const script of target.scripts.filter(script=>script.name==='caller')){
    assert.equal((await executeScript(script.source,makeScriptContext(target,primary,{scriptId:script.id}))).result,'source');
  }
});

test('serialized Worker executor invokes saved libraries without imports or host globals',async()=>{
  const scripts=[saved('f','function','return amount*2;',{params:['amount']}),saved('m','module','exports.run=amount=>functions.call("f",amount);'),saved('parent','script','return modules.call("m","run",3);')];
  const {state,primary}=runFixture(scripts),context=makeScriptContext(state,primary,{scriptId:'parent'});
  const isolated=new AsyncFunction('source','context',`${scriptExecutorSource()}\nreturn await executeScript(source,context);`);
  assert.equal((await isolated(scripts[2].source,context)).result,6);
});
