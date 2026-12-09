import test from 'node:test';
import assert from 'node:assert/strict';
import {loadCallableCatalog,callableMembers,callableSignature,moduleExportNames,prepareCallArguments,argumentValue} from '../static/script-callables.mjs';

const module=(source,mode='javascript')=>({id:'module',kind:'module',mode,source});

test('the JavaScript AST discovers object exports, aliases and literal computed names without phantom comments',async()=>{
  const script=module(`
    // exports.phantom = (wrong) => wrong;
    const text = "exports.alsoPhantom = value => value";
    function hidden() { exports.nested = value => value; }
    const plus = (left, right = 2) => left + right;
    module.exports = {plus, total(amount, rate = 0.1) { return amount * (1 + rate); }, alias: plus, version: 1};
    module.exports['later'] = async (payload, ...items) => payload;
  `);
  const members=await loadCallableCatalog(script);
  assert.deepEqual(members.map(member=>member.name),['plus','total','alias','later']);
  assert.deepEqual(members[0].parameters.map(parameter=>[parameter.name,parameter.optional,parameter.defaultValue]),[['left',false,undefined],['right',true,2]]);
  assert.equal(members[1].parameters[1].valueType,'number');
  assert.equal(members[3].parameters[1].rest,true);
  assert.deepEqual(moduleExportNames(script),['plus','total','alias','later']);
});

test('CommonJS replacement detaches exports until it is explicitly rebound',async()=>{
  const script=module('exports.first = value => value; module.exports = {current(value) {return value;}}; exports.detached = () => 0; module.exports["later"] = value => value;');
  assert.deepEqual((await loadCallableCatalog(script)).map(member=>member.name),['current','later']);
  script.source+=' exports = module.exports; exports.reattached = value => value;';
  assert.deepEqual(callableMembers(script).map(member=>member.name),['current','later','reattached']);
  script.source='exports.first = value => value; exports = {second(value) {return value;}}; module.exports = exports;';
  assert.deepEqual(callableMembers(script).map(member=>member.name),['second']);
  script.source='module.exports = exports = {both(value) {return value;}}; exports.third = value => value;';
  assert.deepEqual(callableMembers(script).map(member=>member.name),['both','third']);
});

test('computed identifier names and dynamic replacement objects do not invent public names',async()=>{
  const script=module('const name = getName(); exports[name] = value => value; exports["literal"] = value => value;');
  assert.deepEqual((await loadCallableCatalog(script)).map(member=>member.name),['literal']);
  script.source='module.exports = makeApi();';assert.deepEqual(callableMembers(script),[]);
});

test('default function exports and object aliases are resolved while a replacement removes stale exports',async()=>{
  const script=module('exports.old = () => 0; const echo = value => value; module.exports = echo;');
  assert.deepEqual((await loadCallableCatalog(script)).map(member=>[member.name,member.parameters[0].name]),[['default','value']]);
  script.source='const shared = { run(value = {label:"a,b", enabled:false}) {return value;} }; module.exports = shared;';
  const [member]=await loadCallableCatalog(script);
  assert.equal(member.name,'run');assert.deepEqual(member.parameters[0].defaultValue,{label:'a,b',enabled:false});
  assert.equal(member.parameters[0].valueType,'json');
});

test('discovery does not evaluate source and retains unknown callable assignments for manual arguments',async()=>{
  delete globalThis.__callableDiscoveryExecuted;
  const members=await loadCallableCatalog(module('globalThis.__callableDiscoveryExecuted = true; exports.dynamic = createFunction(); exports.safe = value => value;'));
  assert.equal(globalThis.__callableDiscoveryExecuted,undefined);
  assert.deepEqual(members.map(member=>[member.name,member.known]),[['dynamic',false],['safe',true]]);
});

test('Python signatures skip comments, docstrings, private and nested functions and parse multiline defaults',()=>{
  const script=module(`
"""
def phantom(value): pass
"""
# def comment(value): pass
class Service:
    def nested(self, value): pass
def _private(value): pass
async def total(
    amount: float,
    rate: float = 0.1,
    label: str = 'a,b',
    flags = [True, False],
):
    return amount * (1 + rate)
def collect(first, /, *values, limit: int = 5, **options):
    return values
`,'python');
  const members=callableMembers(script);
  assert.deepEqual(members.map(member=>member.name),['total','collect']);
  assert.deepEqual(members[0].parameters.map(parameter=>parameter.name),['amount','rate','label','flags']);
  assert.equal(members[0].parameters[0].valueType,'number');
  assert.equal(members[0].parameters[1].defaultValue,0.1);assert.equal(members[0].parameters[2].defaultValue,'a,b');
  assert.equal(members[0].parameters[3].defaultSource,'[True, False]');
  assert.equal(members[1].parameters[1].rest,true);
  assert.equal(members[1].parameters[2].keywordOnly,true);
});

test('Python annotations and defaults keep nested commas, quoted delimiters and decorators intact',()=>{
  const [member]=callableMembers(module(`
@decorate('ignore,(this)')
def validate(value: dict[str, tuple[int, int]], pattern: str = r'[(,)]', active: bool = False, empty=None):
    return value
`,'python'));
  assert.equal(member.parameters.length,4);
  assert.equal(member.parameters[0].annotation,'dict[str, tuple[int, int]]');assert.equal(member.parameters[0].valueType,'json');
  assert.equal(member.parameters[1].defaultSource,"r'[(,)]'");
  assert.equal(member.parameters[2].defaultValue,false);assert.equal(member.parameters[3].defaultValue,null);
});

test('function definitions guide typed arguments from saved positional or named input',()=>{
  const script={id:'f',kind:'function',params:['amount','active','payload'],inputFormat:'json',input:'{"amount":0,"active":false,"payload":{"id":1}}'};
  const signature=callableSignature(script);
  assert.deepEqual(signature.parameters.map(parameter=>parameter.valueType),['number','boolean','json']);
  script.input='[10,true,[1,2]]';assert.deepEqual(callableSignature(script).parameters.map(parameter=>parameter.valueType),['number','boolean','json']);
});

test('argument preparation leaves trailing defaults omitted and preserves entered references on target changes',async()=>{
  const script=module('exports.total = (amount, rate = 0.1, enabled = false) => amount;');await loadCallableCatalog(script);
  const call={arguments:[]},signature=callableSignature(script,'total');prepareCallArguments(call,signature);
  assert.equal(call.arguments.length,1);
  call.arguments[0]={source:'response',path:'/body/total',value:'0',valueType:'number'};
  const saved=structuredClone(call.arguments[0]);prepareCallArguments(call,{known:true,parameters:[{name:'first'},{name:'second',valueType:'number'}]});
  assert.deepEqual(call.arguments[0],saved);assert.equal(call.arguments.length,2);
  prepareCallArguments(call,{known:true,parameters:[]});assert.equal(call.arguments.length,2);
  assert.deepEqual(argumentValue(signature.parameters[1]),{source:'literal',path:'',value:'0.1',valueType:'number'});
  assert.deepEqual(argumentValue(signature.parameters[2]),{source:'literal',path:'',value:'false',valueType:'boolean'});
});

test('catalog results are independent copies and refresh after edits',async()=>{
  const script=module('exports.first = value => value;');const first=await loadCallableCatalog(script);first[0].parameters[0].name='mutated';
  assert.equal(callableMembers(script)[0].parameters[0].name,'value');
  script.source='exports.second = (input, options = {}) => input;';
  assert.deepEqual(callableMembers(script).map(member=>member.name),['second']);
});
