import {loadPythonRuntime,createPythonExecutor,snapshotPythonRuntime} from '../static/python-runtime.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {newRequest,clone} from '../static/core.mjs';
import {newScript,validScripts,applyScriptWrites} from '../static/scripts.mjs';
import {validateActions} from '../static/no-code-actions.mjs';
import {executeScript,scriptExecutorSource} from '../static/script-worker.mjs';
import {makeScriptContext,createScriptHost} from '../static/script-host.mjs';
import {PrimaryVariables} from '../static/runtime.mjs';
import {executeRequest} from '../static/execution.mjs';
import {exportWorkspace,readWorkspaceBundle} from '../static/workspace-data.mjs';
import {updateSavedScriptActions} from '../static/embedded-script-editor.mjs';
import {createScriptRelationRunner} from '../static/script-relations.mjs';
import {newRelation,newRelationStep} from '../static/relations.mjs';
import {newRelationRequest} from '../static/relation-requests.mjs';

const literal=(value,valueType='text')=>({source:'literal',value:String(value),valueType,path:''});
const rule=(name,path,value,valueType='number',source='response',operator='eq')=>({id:name,name,source,path,operator,value:String(value),valueType,enabled:true});
const saved=(id,actions,extra={})=>({...newScript(id,{mode:'actions'}),id,actions,...extra});
const wire=(body={id:7})=>({status:200,status_text:'OK',body:JSON.stringify(body),body_encoding:'text',headers:[{key:'Content-Type',value:'application/json'}],elapsed_ms:12,size:20,url:'https://example.test/items',content_type:'application/json'});
function fixture(scripts=[]) {
  const request=newRequest();request.url='https://example.test/items';
  const workspace={version:2,collections:[{_mpId:'api',info:{name:'API'},item:[{_mpId:'get',name:'Get',request:clone(request),settings:{}}]}],
    tabs:[{id:'draft',name:'Draft',request,settings:{}}],history:[],environments:[{id:'test',name:'Test',values:[{key:'token',value:'original'}]}],environmentId:'test',globals:[],scripts,scriptData:{},scriptBindings:{},relations:[],relationRuns:[]};
  return {workspace,primary:new PrimaryVariables(),tab:workspace.tabs[0]};
}
async function run(state,id,input,options={}) {
  const script=state.workspace.scripts.find(row=>row.id===id),context=makeScriptContext(state.workspace,state.primary,{scriptId:id,input});
  return executeScript(script.source,context,options);
}

test('action scripts round-trip with retained JavaScript and reject malformed declarative values',()=>{
  const script=saved('steps',[{type:'set',target:'primary',key:'draft',...literal('')}],{source:'return "kept";'}),state=fixture([script]);
  assert.equal(validScripts(state.workspace.scripts),true);
  assert.deepEqual(readWorkspaceBundle(exportWorkspace(state.workspace)).workspace.scripts,[script]);
  for(const corrupt of [item=>item.mode='unknown',item=>item.actions={},item=>item.actions[0].type='eval',item=>item.actions[0].value={injected:1},item=>item.actions[0].source='code']){
    const value=clone(script);corrupt(value);assert.equal(validScripts([value]),false);
  }
  assert.equal(validateActions([{type:'request',requestRef:''}]),true);
  assert.throws(()=>validateActions([{type:'request',requestRef:''}],{complete:true}),/選択/);
});

test('typed actions extract input and share pending variables and data without running retained source',async()=>{
  const state=fixture([saved('steps',[
    {type:'set',target:'primary',key:'value',...literal('0','number')},
    {type:'extract',target:'data',key:'selected',source:'input',path:'/item',missing:'error'},
    {type:'set',target:'environment',key:'label',...literal('value={{value}}')},
    {type:'set',target:'globals',key:'disabled',...literal('false','boolean')},
    {type:'assert',assertions:[rule('zero','value','0','text','primary'),rule('input false','/item/active','false','boolean','input'),rule('typed data','/selected/active','false','boolean','data')]}
  ],{source:'throw new Error("retained code must not run");'})]);
  const output=await run(state,'steps',{item:{active:false,count:0,nil:null}});
  assert.equal(output.assertions.length,3);assert.ok(output.assertions.every(row=>row.passed));
  assert.equal(state.primary.get('value'),undefined);assert.deepEqual(state.workspace.scriptData,{});
  applyScriptWrites(state.workspace,state.primary,state.workspace.environments[0],output);
  assert.equal(state.primary.get('value'),'0');assert.equal(state.workspace.environments[0].values.find(row=>row.key==='label').value,'value=0');
  assert.equal(state.workspace.globals[0].value,'false');assert.deepEqual(state.workspace.scriptData.selected,{active:false,count:0,nil:null});
});

test('every enabled assertion is recorded and a failure rolls back the whole action transaction',async()=>{
  const state=fixture([saved('steps',[
    {type:'set',target:'primary',key:'leak',...literal('never')},
    {type:'assert',assertions:[rule('first','/count','5','number','input'),rule('second','/active','true','boolean','input'),rule('missing','/absent','','text','input','exists'),{...rule('disabled','/count','0','number','input'),enabled:false}]},
    {type:'set',target:'data',key:'alsoLeak',...literal('true','boolean')}
  ])]),before=clone(state.workspace),live=[];
  await assert.rejects(run(state,'steps',{count:0,active:false},{onAssertion:row=>live.push(row)}),error=>{
    assert.equal(error.name,'AssertionError');assert.equal(error.assertions.length,3);assert.equal(error.assertions[0].expected,5);assert.equal(error.assertions[0].actual,0);assert.equal(error.assertions[2].actualPresent,false);return true;
  });
  assert.equal(live.length,3);assert.equal(state.primary.get('leak'),undefined);assert.deepEqual(state.workspace,before);
});

test('missing, null, empty and false remain distinct and missing keep does not replace an earlier value',async()=>{
  const state=fixture([saved('steps',[
    {type:'set',target:'primary',key:'kept',...literal('old')},
    {type:'extract',target:'primary',key:'kept',source:'input',path:'/absent',missing:'keep'},
    {type:'extract',target:'primary',key:'empty',source:'input',path:'/absent',missing:'empty'},
    {type:'extract',target:'data',key:'nil',source:'input',path:'/nil',missing:'error'},
    {type:'assert',assertions:[rule('null','/nil','','null','data'),rule('false','/flag','false','boolean','input'),rule('missing','/absent','','text','input','missing')]}
  ])]);
  const output=await run(state,'steps',{nil:null,flag:false});applyScriptWrites(state.workspace,state.primary,state.workspace.environments[0],output);
  assert.equal(state.primary.get('kept'),'old');assert.equal(state.primary.get('empty'),'');assert.equal(state.workspace.scriptData.nil,null);
});

test('saved no-code before and after hooks execute with empty source, mutate HTTP data and retain assertions',async()=>{
  const state=fixture([
    saved('before',[
      {type:'requestEdit',part:'method',...literal('POST')},
      {type:'requestEdit',part:'query',key:'id',...literal('7','number')},
      {type:'requestEdit',part:'header',key:'X-Test',...literal('checked')},
      {type:'requestEdit',part:'json',key:'active',...literal('false','boolean')}
    ]),
    saved('after',[
      {type:'responseEdit',part:'json',key:'id',...literal('9','number')},
      {type:'responseEdit',part:'status',...literal('201','number')},
      {type:'extract',target:'primary',key:'nextId',source:'response',path:'/body/id',missing:'error'},
      {type:'assert',assertions:[rule('status','/status','201'),rule('processed body','/body/id','9')]}
    ])
  ]);state.tab.request._minipost={beforeScriptId:'before',afterScriptId:'after'};let sent;
  const result=await executeRequest({...state,script:executeScript,send:async payload=>{sent=payload;return wire();}});
  assert.equal(sent.method,'POST');assert.deepEqual(sent.query,[{key:'id',value:'7'}]);assert.equal(sent.headers.find(row=>row.key==='X-Test').value,'checked');assert.deepEqual(JSON.parse(sent.body),{active:false});
  assert.equal(result.status,201);assert.deepEqual(JSON.parse(result.body),{id:9});assert.equal(state.primary.get('nextId'),'9');assert.equal(result.assertions.length,2);assert.ok(result.assertions.every(row=>row.passed&&row.phase==='after'));
});

test('a failed after-hook exposes all checks on the unchanged response and commits no action writes',async()=>{
  const state=fixture([saved('after',[
    {type:'responseEdit',part:'json',key:'id',...literal('99','number')},
    {type:'extract',target:'primary',key:'leak',source:'response',path:'/body/id'},
    {type:'assert',assertions:[rule('status','/status','201'),rule('body','/body/id','100')]}
  ])]);state.tab.request._minipost={afterScriptId:'after'};
  const result=await executeRequest({...state,script:executeScript,send:async()=>wire()});
  assert.deepEqual(JSON.parse(result.body),{id:7});assert.equal(state.primary.get('leak'),undefined);assert.equal(result.assertions.length,2);assert.ok(result.assertions.every(row=>!row.passed));assert.match(result.automationErrors.join(' '),/2 件/);
});

test('replacing a JSON response root with a string keeps valid wire JSON and a typed assertion value',async()=>{
  const state=fixture([saved('after',[
    {type:'responseEdit',part:'json',key:'',...literal('string value')},
    {type:'assert',assertions:[rule('string root','/body','string value','text')]}
  ])]);state.tab.request._minipost={afterScriptId:'after'};
  const result=await executeRequest({...state,script:executeScript,send:async()=>wire()});
  assert.equal(result.body,'"string value"');assert.equal(JSON.parse(result.body),'string value');assert.equal(result.assertions[0].actual,'string value');assert.equal(result.assertions[0].passed,true);assert.deepEqual(result.automationErrors,[]);
});

test('JavaScript callers and no-code children share pending transactional data and test output',async()=>{
  const child=saved('child',[{type:'extract',target:'data',key:'child',source:'input',path:'/value'},{type:'assert',assertions:[rule('child value','/child','false','boolean','data')]}]);
  const parent=saved('parent',[],{mode:'javascript',source:'await scripts.run("child", {value:false}); pm.test("parent", () => pm.expect(store.get("child")).to.equal(false)); return store.get("child");'}),state=fixture([parent,child]);
  const output=await run(state,'parent',null);assert.equal(output.result,false);assert.equal(output.assertions.length,2);assert.ok(output.assertions.every(row=>row.passed));
  assert.deepEqual(output.logs.map(row=>row.message),['PASS child value','PASS parent']);
  await assert.rejects(executeScript('pm.test("failure", () => pm.expect(0).to.equal(1));',{}),error=>{assert.equal(error.assertions[0].actual,0);assert.equal(error.assertions[0].expected,1);assert.equal(error.assertions[0].passed,false);return true;});
});

test('a request action exposes its received response to following extraction and assertions',async()=>{
  const state=fixture([saved('sequence',[
    {type:'request',requestRef:'api:get',resultVariable:'received'},
    {type:'extract',target:'primary',key:'id',source:'response',path:'/body/id'},
    {type:'assert',assertions:[rule('wire status','/status','200'),rule('wire id','/body/id','7')]}
  ])]);let count=0;
  const host=createScriptHost({...state,send:async()=>{count++;return wire();}}),output=await run(state,'sequence',null,{onCall:host});
  assert.equal(count,1);assert.equal(output.assertions.length,2);applyScriptWrites(state.workspace,state.primary,state.workspace.environments[0],output);
  assert.equal(state.primary.get('id'),'7');assert.equal(JSON.parse(state.primary.get('received')).body.id,7);
});

test('cancelling a wait preserves completed checks and discards pending variable writes',async()=>{
  const state=fixture([saved('waiting',[
    {type:'set',target:'primary',key:'leak',...literal('no')},
    {type:'assert',assertions:[rule('ready','/ready','true','boolean','input')]},
    {type:'wait',delayMs:1000}
  ])]),controller=new AbortController();
  await assert.rejects(run(state,'waiting',{ready:true},{signal:controller.signal,onAssertion:()=>setTimeout(()=>controller.abort(),10)}),error=>{assert.equal(error.name,'AbortError');assert.equal(error.assertions.length,1);assert.equal(error.assertions[0].passed,true);return true;});
  assert.equal(state.primary.get('leak'),undefined);
});

test('the serialized Worker executes action factories without any hidden module dependency',async()=>{
  const state=fixture([saved('serialized',[{type:'extract',target:'data',key:'number',source:'input',path:'/number'},{type:'assert',assertions:[rule('value','/number','0','number','data')]}])]);
  const execute=Function(scriptExecutorSource()+'\nreturn executeScript;')();
  const output=await execute('',makeScriptContext(state.workspace,state.primary,{scriptId:'serialized',input:{number:0}}));
  assert.equal(output.assertions.length,1);assert.equal(output.assertions[0].passed,true);
});

test('embedded action edits reject stale writers while preserving retained JavaScript',()=>{
  const script=saved('edited',[{type:'wait',delayMs:1}],{source:'return 42;'}),state=fixture([script]),baseline=JSON.stringify(script.actions);
  const changes=[{type:'wait',delayMs:2}];assert.equal(updateSavedScriptActions(state.workspace,'edited',changes,baseline).changed,true);
  assert.throws(()=>updateSavedScriptActions(state.workspace,'edited',[{type:'wait',delayMs:3}],baseline),/別の操作/);
  assert.equal(script.actions[0].delayMs,2);assert.equal(script.source,'return 42;');assert.equal(changes[0].delayMs,2);
});

function failedRelationFixture(){
  const state=fixture([saved('sequence',[
    {type:'assert',assertions:[rule('local check','/ready','true','boolean','input')]},
    {type:'request',requestRef:'api:flow'}
  ])]),relation=newRelation('Failing relation');
  relation.steps=[{...newRelationStep('assert'),assertions:[rule('child environment','token','wrong','text','environment')]}];
  state.workspace.collections[0].item.push({_mpId:'flow',name:relation.name,request:newRelationRequest(relation.name,relation),settings:{}});
  const host=createScriptHost({...state,runRelation:createScriptRelationRunner({script:executeScript})});
  return {...state,host};
}

test('a failed relation request keeps child assertions alongside earlier script checks',async()=>{
  const state=failedRelationFixture();
  await assert.rejects(run(state,'sequence',{ready:true},{onCall:state.host}),error=>{
    assert.equal(error.assertions.length,2);assert.equal(error.assertions[0].passed,true);assert.equal(error.assertions[1].name,'child environment');assert.equal(error.assertions[1].actual,'original');assert.equal(error.assertions[1].expected,'wrong');assert.equal(error.assertions[1].passed,false);return true;
  });
});

test('a no-code relation call inherits successful child checks and rejects completed-with-errors',async()=>{
  const state=failedRelationFixture(),relation=state.workspace.collections[0].item.at(-1).request.relation;
  relation.stopOnError=false;
  state.host=createScriptHost({...state,runRelation:createScriptRelationRunner({script:executeScript})});
  await assert.rejects(run(state,'sequence',{ready:true},{onCall:state.host}),error=>{
    assert.equal(error.name,'AssertionError');assert.equal(error.assertions.length,2);assert.equal(error.assertions[1].passed,false);assert.equal(error.assertions[1].expected,'wrong');return true;
  });
  assert.equal(state.workspace.relationRuns.length,0);
  relation.steps[0].assertions[0].value='original';
  state.host=createScriptHost({...state,runRelation:createScriptRelationRunner({script:executeScript})});
  const output=await run(state,'sequence',{ready:true},{onCall:state.host});
  assert.equal(output.assertions.length,2);assert.ok(output.assertions.every(row=>row.passed));assert.equal(output.result.type,'relation');assert.equal(output.result.run.status,'succeeded');
});

test('transport errors fail a no-code send while an explicitly expected 401 remains testable',async()=>{
  const state=fixture([saved('send',[{type:'request',requestRef:'api:get'},{type:'assert',assertions:[rule('unauthorized','/status','401')]}])]);
  const failed=createScriptHost({...state,send:async()=>({error:'connection refused'})});
  await assert.rejects(run(state,'send',null,{onCall:failed}),/connection refused/);
  const unauthorized=createScriptHost({...state,send:async()=>({...wire(),status:401})});
  const output=await run(state,'send',null,{onCall:unauthorized});assert.equal(output.assertions.length,1);assert.equal(output.assertions[0].passed,true);assert.equal(output.assertions[0].actual,401);
});

test('browser host call-result and serialized Worker preserve nested assertion failures with empty source',async()=>{
  const state=failedRelationFixture(),listeners=new Set();let module;
  const browser={addEventListener:(type,listener)=>{if(type==='message')listeners.add(listener);},removeEventListener:(type,listener)=>listeners.delete(listener)};
  const document={
    createElement(){
      const frame={setAttribute(){},remove(){frame.removed=true;}};let channel,self;
      frame.contentWindow={postMessage(message){
        if(message.abort)return;
        if(message.type==='start'){
          channel=message.channel;self={postMessage:reply=>queueMicrotask(()=>{if(!frame.removed)for(const listener of [...listeners])listener({source:frame.contentWindow,data:{channel,...structuredClone(reply)}});})};
          Function('self',module.workerSource)(self);
        }
        if(self)queueMicrotask(()=>self.onmessage({data:structuredClone(message)}));
      }};
      return frame;
    },
    body:{append(frame){queueMicrotask(()=>{for(const listener of [...listeners])listener({source:frame.contentWindow,data:{ready:true}});});}}
  };
  const source=await readFile(new URL('../static/script-runner.mjs',import.meta.url),'utf8');
  module=Function('scriptExecutorSource','loadPythonRuntime','createPythonExecutor','snapshotPythonRuntime','document','window','crypto',source.replace(/^import .*;$/gm,'').replace(/export function /g,'function ')+'\nreturn {runScript,workerSource};')(scriptExecutorSource,loadPythonRuntime,createPythonExecutor,snapshotPythonRuntime,document,browser,webcrypto);
  const context=makeScriptContext(state.workspace,state.primary,{scriptId:'sequence',input:{ready:true}}),seen=[];
  await assert.rejects(module.runScript('',context,{timeoutMs:2000,onCall:state.host,onAssertion:row=>seen.push(row)}),error=>{
    assert.equal(error.name,'Error',error.message);assert.ok(Array.isArray(error.assertions),`relation failure must retain its assertion results: ${error.message}`);
    assert.equal(error.assertions.length,2);assert.equal(error.assertions[1].name,'child environment');assert.equal(error.assertions[1].actual,'original');return true;
  });
  assert.equal(seen.length,2);assert.equal(listeners.size,0);
});
