import test from 'node:test';
import assert from 'node:assert/strict';
import {assertionValue,reportCases,relationRunJson,relationRunJUnit,relationRunHTML} from '../static/test-report.mjs';

const run=()=>({id:'run',name:'API & <試験>',status:'completed_with_errors',startedAt:'2026-12-07T01:00:00Z',finishedAt:'2026-12-07T01:00:01Z',entries:[
  {stepPath:'1',requestName:'作成',caseName:'正常系',round:1,status:'failed',elapsed_ms:20,assertions:[
    {name:'状態',path:'/status',operator:'eq',expected:201,actual:201,actualPresent:true,passed:true},
    {name:'名前',path:'/body/name',operator:'eq',expected:'<name>',actual:'"wrong"',actualPresent:true,passed:false}
  ]},
  {stepPath:'2',requestName:'次へ',status:'failed',elapsed_ms:30,error:'connection refused',assertions:[{name:'状態',expected:200,actual:200,passed:true}]},
  {stepPath:'3',requestName:'待機',status:'cancelled',elapsed_ms:10,error:'停止'}
]});
test('report includes every assertion, independent transport failures, and interrupted steps',()=>{
  const cases=reportCases(run());assert.equal(cases.length,5);
  assert.deepEqual(cases.map(item=>item.status),['succeeded','failed','succeeded','failed','cancelled']);
  assert.equal(cases.reduce((sum,item)=>sum+item.elapsed_ms,0),60);
  assert.match(cases[1].message,/期待値: <name>/);assert.match(cases[1].message,/実測値: "wrong"/);
});
test('JUnit is escaped XML and preserves aggregate failure counts and duration',()=>{
  const output=relationRunJUnit(run());
  assert.match(output,/tests="5" failures="2" errors="0" skipped="1" time="1.000"/);
  assert.match(output,/API &amp; &lt;試験&gt;/);assert.match(output,/&lt;name&gt;/);assert.match(output,/&quot;wrong&quot;/);
  assert.equal((output.match(/<testcase /g)||[]).length,5);
  assert.equal((output.match(/<failure /g)||[]).length,2);
  assert.deepEqual(JSON.parse(relationRunJson(run())).run,run());
});
test('nested runs are flattened without counting the wrapper twice; planning errors are represented',()=>{
  const child=run(),parent={...run(),entries:[{stepPath:'1',requestName:'子試験',relationRun:child}]};
  assert.equal(reportCases(parent).length,5);assert.match(reportCases(parent)[0].name,/子試験/);
  const empty={...run(),entries:[],status:'failed',error:'実行前に失敗'};
  assert.equal(reportCases(empty)[0].message,'実行前に失敗');assert.match(relationRunJUnit(empty),/tests="1" failures="1"/);
});
test('zero, false, null, blank text and missing values remain distinguishable',()=>{
  assert.deepEqual([0,false,null,'',undefined].map(value=>assertionValue(value)),['0','false','null','""','（存在しない）']);
});
test('parent assertions and control-block case failures cannot disappear behind nested or empty entries',()=>{
  const child={...run(),status:'succeeded',entries:[{stepPath:'1',requestName:'Fetch',status:'succeeded',elapsed_ms:1}]};
  const parent={...run(),entries:[{stepPath:'1',requestName:'子試験',status:'failed',relationRun:child,assertions:[{name:'親の検証',path:'/run/status',expected:'failed',actual:'succeeded',actualPresent:true,passed:false}]}]};
  assert.equal(reportCases(parent).length,2);assert.equal(reportCases(parent)[1].status,'failed');assert.match(relationRunJUnit(parent),/failures="1"/);
  const empty={...run(),entries:[],cases:[{id:'bad:1',name:'配列ではない',round:1,status:'failed',error:'参照先は配列ではありません。'},{id:'empty:1',name:'空配列',round:1,status:'succeeded'}]};
  assert.equal(reportCases(empty).length,2);assert.equal(reportCases(empty)[0].status,'failed');assert.match(relationRunJUnit(empty),/tests="2" failures="1"/);
});

test('matrix exports attribute equal-named cases to distinct environment identities and count a recovered retry once',()=>{
  const recorded={...run(),name:'Matrix',status:'succeeded',entries:['qa','prod'].map(id=>({
    type:'request',stepPath:'1',requestName:'Fetch',environmentId:id,environmentName:'同じ環境名',caseId:id+':case',caseName:'同じケース名',round:2,
    status:'succeeded',elapsed_ms:30,assertions:[{name:'Ready',expected:true,actual:true,passed:true}],
    attempts:[{number:1,status:'failed',assertions:[{name:'Ready',passed:false}]},{number:2,status:'succeeded',assertions:[{name:'Ready',passed:true}]}]
  }))};
  const cases=reportCases(recorded),xml=relationRunJUnit(recorded);
  assert.deepEqual(cases.map(value=>value.environmentId),['qa','prod']);assert.equal(cases.length,2);
  assert.match(xml,/tests="2" failures="0"/);assert.match(xml,/classname="Matrix \/ 同じ環境名 \/ qa"/);assert.match(xml,/classname="Matrix \/ 同じ環境名 \/ prod"/);
  assert.equal(cases.reduce((sum,value)=>sum+value.elapsed_ms,0),60);
});

test('HTML exports historical original and processed evidence, attempts, omissions and rerun lineage as inert text',()=>{
  const hostile='</pre><script>globalThis.compromised=true</script><img src="https://attacker.test/track">';
  const evidence={sent_requests:[{url:'https://api.test/exact?id=2',headers:[{key:'X-Case',value:'2'}]}],
    response:{status:200,body:'processed-response'},original_response:{status:202,body:hostile},truncated:true,omissions:[{path:'/original_response/body',reason:'field_limit'}]};
  const recorded={...run(),name:hostile,retryParentRunId:'previous<&run',entries:[{type:'request',requestName:'Fetch',caseName:'Case2',environmentName:'QA',status:'failed',
    assertions:[{name:hostile,passed:false,expected:true,actual:false}],attempts:[{number:1,status:'failed',evidence}]}]};
  const before=JSON.stringify(recorded),html=relationRunHTML(recorded);
  assert.equal(JSON.stringify(recorded),before);assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(!html.includes('<script>'));assert.ok(!html.includes('<img '));assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('Content-Security-Policy'));assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes('exact?id=2'));assert.ok(html.includes('processed-response'));assert.ok(html.includes('処理後のレスポンス'));
  assert.ok(html.includes('試行 1'));assert.ok(html.includes('保存上限'));assert.ok(html.includes('previous&lt;&amp;run'));
});

test('queued or skipped matrix cases are exported as incomplete with environment attribution, never a pass',()=>{
  const recorded={...run(),status:'cancelled',entries:[],cases:[{id:'unit',name:'未実行ケース',round:3,environmentId:'prod',environmentName:'Production',status:'queued'}]};
  const xml=relationRunJUnit(recorded),html=relationRunHTML(recorded);
  assert.match(xml,/skipped="2"/);assert.match(xml,/Production \/ 未実行ケース \/ 3回目/);assert.ok(html.includes('未実行ケース'));
});
