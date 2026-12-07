import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {createAssertionEngine,validateRules,validateValue,resolveValue,evaluate,ASSERTION_OPERATORS,VALUE_SOURCES} from '../static/test-assertions.mjs';

const rule = changes => ({id:'check',name:'判定',source:'response',path:'/body/value',operator:'eq',value:'200',valueType:'number',...changes});
const check = (actual,changes={}) => evaluate([rule(changes)],{response:{body:{value:actual}},variables:{}})[0];

test('default rule records an HTTP status, its numeric expectation and the verdict',()=>{
  const rows = evaluate([{}],{response:{status:200}});
  assert.equal(rows.length,1);
  assert.deepEqual(rows[0],{id:'1',name:'/status',source:'response',path:'/status',operator:'eq',expected:200,actual:200,actualPresent:true,passed:true});
});

test('typed equality does not confuse false, zero, null or their text',()=>{
  assert.equal(check(0,{value:'0'}).passed,true);
  assert.equal(check(-0,{value:'0'}).passed,true);
  assert.equal(check('0',{value:'0'}).passed,false);
  assert.equal(check(false,{value:'false',valueType:'boolean'}).passed,true);
  assert.equal(check('false',{value:'false',valueType:'boolean'}).passed,false);
  assert.equal(check(null,{value:'',valueType:'null'}).passed,true);
  assert.equal(check('null',{value:'',valueType:'null'}).passed,false);
  assert.equal(check(0,{value:'0',valueType:'text'}).passed,true);
  assert.equal(check(false,{value:'false',valueType:'text'}).passed,true);
});

test('JSON equality ignores object key order and preserves array order and scalar types',()=>{
  assert.equal(check({b:[false,null],a:1},{value:'{"a":1,"b":[false,null]}',valueType:'json'}).passed,true);
  assert.equal(check({a:'1',b:[false,null]},{value:'{"a":1,"b":[false,null]}',valueType:'json'}).passed,false);
  assert.equal(check([1,2],{value:'[2,1]',valueType:'json'}).passed,false);
  assert.equal(check({a:1},{value:'[1]',valueType:'json'}).passed,false);
  assert.equal(check(Array(1),{value:'[]',valueType:'json'}).passed,false);
});

test('JSON Pointer escapes, dot paths and numeric bracket paths read response values',()=>{
  const context = {response:{body:{'a/b':{'~name':0},items:[{id:false}],empty:null}}};
  assert.equal(resolveValue({source:'response',path:'/body/a~1b/~0name'},context),0);
  assert.equal(resolveValue({source:'response',path:'$.body.items[0].id'},context),false);
  assert.equal(resolveValue({source:'response',path:'body.empty'},context),null);
  assert.equal(resolveValue({source:'response',path:'/body/items/7/id'},context),undefined);
  assert.equal(resolveValue({source:'response',path:'$'},context),context.response);
  assert.equal(resolveValue({source:'response',path:''},context),context.response);
  assert.equal(resolveValue({source:'input',path:'[0].id'},{input:[{id:0}]}),0);
  assert.equal(resolveValue({source:'input',path:'$[0].id'},{input:[{id:0}]}),0);
});

test('complete variable keys win over paths; nested JSON variable reads retain stored text',()=>{
  const context = {primary:{'user.id':'exact',user:'{"id":7,"tags":[false]}','/raw':'slash'},variables:{payload:'{"items":[{"id":4}]}'}};
  assert.equal(resolveValue({source:'primary',path:'user.id'},context),'exact');
  assert.equal(resolveValue({source:'primary',path:'/user/id'},context),7);
  assert.equal(resolveValue({source:'primary',path:'user.tags[0]'},context),false);
  assert.equal(resolveValue({source:'primary',path:'/raw'},context),'slash');
  assert.equal(resolveValue({source:'variables',path:'payload.items[0].id'},context),4);
  assert.equal(resolveValue({source:'variables',path:'payload'},context),'{'+'"items":[{"id":4}]'+'}');
  assert.equal(context.primary.user,'{"id":7,"tags":[false]}');
});

test('paths cannot read inherited properties, invoke getters or reach prototype keys',()=>{
  let calls = 0;
  const value = Object.create({inherited:'secret'});
  Object.defineProperty(value,'computed',{enumerable:true,get(){calls++;return 'secret';}});
  const context = {response:value};
  assert.equal(resolveValue({source:'response',path:'/inherited'},context),undefined);
  assert.throws(()=>resolveValue({source:'response',path:'/computed'},context),/取得処理/);
  for (const path of ['/constructor/prototype','/__proto__','prototype']) assert.throws(()=>resolveValue({source:'response',path},context),/予約/);
  assert.throws(()=>resolveValue({source:'primary',path:'__proto__'},{primary:JSON.parse('{"__proto__":"hidden"}')}),/予約/);
  assert.equal(calls,0);
});

test('invalid path expressions and malformed Pointer escapes fail before evaluation',()=>{
  for (const path of ['body[process.exit()]','body["name"]','/body/a~2b','body..id','body[0]name']) assert.throws(()=>validateValue({source:'response',path}));
  assert.throws(()=>validateValue({source:'response',path:12}));
});

test('literal values interpolate recursively and convert only after substitution',()=>{
  const context = {variables:{status:'201',enabled:'false',payload:{id:0},name:'世界',outer:'Hello {{name}}'}};
  assert.equal(resolveValue({source:'literal',value:'{{status}}',valueType:'number'},context),201);
  assert.equal(resolveValue({source:'literal',value:'{{enabled}}',valueType:'boolean'},context),false);
  assert.deepEqual(resolveValue({source:'literal',value:'{{payload}}',valueType:'json'},context),{id:0});
  assert.equal(resolveValue({source:'literal',value:'{{outer}}',valueType:'text'},context),'Hello 世界');
  assert.equal(resolveValue({source:'literal',value:'unused',valueType:'null'},context),null);
  assert.equal(resolveValue({source:'response',path:'/status',valueType:'text'},{response:{status:201}}),201);
});

test('literal validation checks concrete values and defers interpolated types',()=>{
  for (const valueType of ['number','boolean','json']) {
    assert.equal(validateValue({source:'literal',value:'{{later}}',valueType}),true);
    assert.throws(()=>validateValue({source:'literal',value:'invalid',valueType}));
  }
  assert.throws(()=>validateValue({source:'literal',value:'Infinity',valueType:'number'}));
  assert.throws(()=>validateValue({source:'literal',value:'',valueType:'number'}));
  assert.throws(()=>validateValue({source:'literal',value:'0x10',valueType:'number'}));
  assert.throws(()=>validateValue({source:'literal',value:'{"value":1e999}',valueType:'json'}));
  assert.throws(()=>validateValue({source:'literal',value:200,valueType:'number'}));
  assert.equal(validateValue({source:'literal',value:'-1.25e2',valueType:'number'}),true);
});

test('undefined and cyclic placeholders fail explicitly without changing caller variables',()=>{
  assert.throws(()=>resolveValue({source:'literal',value:'{{missing}}'},{}),/変数がありません/);
  const variables = {a:'{{b}}',b:'{{a}}'};
  assert.throws(()=>resolveValue({source:'literal',value:'{{a}}'},{variables}),/循環/);
  assert.deepEqual(variables,{a:'{{b}}',b:'{{a}}'});
  assert.throws(()=>resolveValue({source:'literal',value:'{{value}}'},{variables:{value:undefined}}),/値がありません/);
  assert.throws(()=>resolveValue({source:'literal',value:'{{toString}}'},{variables:{}}),/変数がありません/);
});

test('all checks run and record unresolved expectations rather than hiding later verdicts',()=>{
  const rows = evaluate([
    rule({id:'a',value:'{{missing}}'}),
    rule({id:'b',value:'0'}),
    rule({id:'c',value:'{{cycle}}'})
  ],{response:{body:{value:0}},variables:{cycle:'{{cycle}}'}});
  assert.deepEqual(rows.map(row=>row.passed),[false,true,false]);
  assert.equal(rows[0].actual,0);
  assert.equal(rows[0].actualPresent,true);
  assert.match(rows[0].error,/変数がありません/);
  assert.match(rows[2].error,/循環/);
});

test('missing is distinct from null and never passes inequality or numeric comparison',()=>{
  for (const operator of ['eq','ne','gt','gte','lt','lte','contains','notContains','notEmpty']) {
    const row = evaluate([rule({path:'/absent',operator,value:'0'})],{response:{}})[0];
    assert.equal(row.passed,false,operator);
    assert.equal(row.actualPresent,false,operator);
    assert.match(row.error,/値がありません/);
  }
  assert.equal(check(undefined,{operator:'missing',value:'{{unused}}'}).passed,true);
  assert.equal(check(null,{operator:'missing',value:'{{unused}}'}).passed,false);
  for (const actual of [null,false,0,'']) assert.equal(check(actual,{operator:'exists',value:'{{unused}}'}).passed,true);
});

test('numeric comparisons accept numeric variable text but reject booleans, blanks and objects',()=>{
  assert.equal(check('10',{operator:'gt',value:'9'}).passed,true);
  assert.equal(check(-1,{operator:'lte',value:'-1'}).passed,true);
  for (const actual of [true,false,null,'',[],[1],{},'abc','Infinity']) assert.equal(check(actual,{operator:'gte',value:'0'}).passed,false);
  assert.throws(()=>validateRules([rule({operator:'gte',value:'true',valueType:'boolean'})]),/数値/);
  const result = evaluate([rule({operator:'gte',value:'{{value}}',valueType:'json'})],{response:{body:{value:1}},variables:{value:'true'}})[0];
  assert.equal(result.passed,false);
  assert.match(result.error,/数値/);
});

test('contains handles substrings and typed array members without serial substring accidents',()=>{
  assert.equal(check('日本語の本文',{operator:'contains',value:'日本語',valueType:'text'}).passed,true);
  assert.equal(check([1,2],{operator:'contains',value:'1'}).passed,true);
  assert.equal(check(['1',2],{operator:'contains',value:'1'}).passed,false);
  assert.equal(check([{id:1}],{operator:'contains',value:'{"id":1}',valueType:'json'}).passed,true);
  assert.equal(check([10],{operator:'contains',value:'1'}).passed,false);
  assert.equal(check([0,false],{operator:'notContains',value:'null',valueType:'json'}).passed,true);
  assert.equal(check({id:1},{operator:'notContains',value:'1'}).passed,false);
});

test('empty and type checks distinguish arrays, objects, null and ordinary scalars',()=>{
  for (const actual of ['',[],{},null]) assert.equal(check(actual,{operator:'empty'}).passed,true);
  for (const actual of [0,false,'0',[0],{id:0}]) assert.equal(check(actual,{operator:'empty'}).passed,false);
  for (const [actual,value] of [[[], 'array'],[{},'object'],[null,'null'],[0,'number'],[false,'boolean'],['','string']]) {
    assert.equal(check(actual,{operator:'type',value,valueType:'text'}).passed,true);
  }
  assert.equal(check([],{operator:'type',value:'object',valueType:'text'}).passed,false);
  assert.throws(()=>validateRules([rule({operator:'type',value:'undefined',valueType:'text'})]),/型/);
});

test('disabled drafts are ignored; invalid enabled rules cannot silently pass',()=>{
  assert.equal(validateRules([]),true);
  assert.deepEqual(evaluate([{enabled:false,operator:'draft',valueType:'unfinished'}]),[]);
  for (const rules of [{},[null],[{enabled:'false'}],[rule({operator:'unknown'})],[rule({source:'window'})],[rule({valueType:'function'})]]) assert.throws(()=>validateRules(rules));
  assert.ok(ASSERTION_OPERATORS.some(([value])=>value==='type'));
  assert.ok(VALUE_SOURCES.some(([value])=>value==='input'));
});

test('evaluation never changes rules or nested source objects',()=>{
  const rules = [rule({source:'input',path:'/items',value:'[{"id":0}]',valueType:'json'})];
  const context = {input:{items:[{id:0}]},variables:{}};
  const before = structuredClone({rules,context});
  assert.equal(evaluate(rules,context)[0].passed,true);
  assert.deepEqual({rules,context},before);
});

test('factory runs from serialized source in an isolated VM without module dependencies',()=>{
  const isolated = vm.runInNewContext('('+createAssertionEngine.toString()+')()');
  assert.equal(isolated.validateValue({source:'literal',value:'{{status}}',valueType:'number'}),true);
  const rows = isolated.evaluate([rule({value:'{{expected}}'})],{response:{body:{value:201}},variables:{expected:'201'}});
  assert.equal(rows[0].passed,true);
  assert.equal(rows[0].expected,201);
  assert.equal(isolated.resolveValue({source:'primary',path:'user.items[0]'},{primary:{user:'{"items":[false]}'}}),false);
});
