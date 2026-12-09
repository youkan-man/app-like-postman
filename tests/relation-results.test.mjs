import test from 'node:test';
import assert from 'node:assert/strict';
import {relationDisplayEntries,relationEntryFailed,relationResultRows} from '../static/relation-results.mjs';

test('failure filtering keeps recorded assertion failures even before the step finishes',()=>{
  assert.equal(relationEntryFailed({status:'running',assertions:[{passed:true},{passed:false}]}),true);
  assert.equal(relationEntryFailed({status:'running',assertions:[{passed:true}]}),false);
});

test('failure filtering retains execution failures without an assertion and nested control failures',()=>{
  assert.equal(relationEntryFailed({status:'failed',error:'Connection refused'}),true);
  assert.equal(relationEntryFailed({status:'succeeded',relationRun:{status:'completed_with_errors',summary:{assertions:{failed:0},cases:{failed:1}}}}),true);
  assert.equal(relationEntryFailed({status:'running',relationRun:{status:'running',summary:{assertions:{failed:1}}}}),true);
});

test('expected HTTP error responses and a manual stop are not classified as failed tests',()=>{
  assert.equal(relationEntryFailed({status:'succeeded',httpStatus:401,assertions:[{passed:true}]}),false);
  assert.equal(relationEntryFailed({status:'cancelled',error:'Stopped by the user'}),false);
  assert.equal(relationEntryFailed({status:'succeeded',relationRun:{status:'succeeded',summary:{assertions:{failed:0},cases:{failed:0}}}}),false);
});

test('a control failure before the first leaf remains visible between the correct cases',()=>{
  const first={stepId:'request',caseId:'first',status:'succeeded'},last={stepId:'request',caseId:'last',status:'succeeded'};
  const run={entries:[first,last],cases:[{id:'first',status:'succeeded'},
    {id:'empty',name:'Invalid list',status:'failed',error:'The input is not an array'},
    {id:'last',status:'succeeded'}]};
  const display=relationDisplayEntries(run);
  assert.equal(display[0],first);assert.equal(display[2],last);
  assert.equal(display[1].caseName,'Invalid list');assert.equal(display[1].error,'The input is not an array');
  assert.equal(display[1].stepId,undefined);assert.equal(relationEntryFailed(display[1]),true);
  assert.deepEqual(run.entries,[first,last]);
});

test('case errors do not duplicate failed leaves and retain interruption without a cancelled leaf',()=>{
  const failure={caseId:'failure',status:'failed',error:'Wrong status'},success={caseId:'stopped',status:'succeeded'};
  const run={entries:[failure,success],cases:[{id:'failure',status:'failed',error:'Wrong status'},
    {id:'stopped',name:'Interrupted',status:'cancelled',error:'Stopped during a loop'}]};
  const display=relationDisplayEntries(run);
  assert.equal(display.length,3);assert.equal(display[0],failure);assert.equal(display[1],success);
  assert.equal(display[2].status,'cancelled');assert.equal(display[2].error,'Stopped during a loop');
  assert.equal(relationEntryFailed(display[2]),false);
});

test('a recovered request attempt does not turn a successful logical step into a failed case',()=>{
  const entry={status:'succeeded',httpStatus:200,assertions:[{passed:true}],attempts:[
    {number:1,status:'failed',httpStatus:503,assertions:[{passed:false}]},
    {number:2,status:'succeeded',httpStatus:200,assertions:[{passed:true}]}
  ]};
  assert.equal(relationEntryFailed(entry),false);
});

test('case filters share source rows across environments and rounds while execution identifiers stay distinct',()=>{
  const cases=[
    {id:'staging:a:1',rowId:'a',name:'Valid login',environmentId:'staging',environmentName:'Staging',round:1},
    {id:'prod:a:1',rowId:'a',name:'Valid login',environmentId:'prod',environmentName:'Production',round:1},
    {id:'staging:a:2',rowId:'a',name:'Valid login',environmentId:'staging',environmentName:'Staging',round:2},
    {id:'staging:b:1',rowId:'b',name:'Invalid login',environmentId:'staging',environmentName:'Staging',round:1}
  ];
  const entries=cases.map(value=>({stepId:'login',caseId:value.id,status:'succeeded'}));
  const rows=relationResultRows({cases,entries});
  assert.deepEqual(rows.map(row=>row.environmentId),['staging','prod','staging','staging']);
  assert.deepEqual(rows.map(row=>row.caseKey),['"a"','"a"','"a"','"b"']);
  assert.deepEqual(rows.map(row=>row.caseName),['Valid login','Valid login','Valid login','Invalid login']);
  assert.equal(new Set(rows.map(row=>row.entry.caseId)).size,4);
  assert.equal(rows[0].entry,entries[0]);
});

test('control failures preserve the captured matrix environment and case scope with no recorded HTTP step',()=>{
  const run={environmentId:'wrong-current',environmentName:'Current environment',entries:[],cases:[
    {id:'saved:b:1',rowId:'b',name:'Failed preparation',status:'failed',error:'Missing input',environmentId:'saved',environmentName:'Saved environment'}
  ]};
  const [row]=relationResultRows(run);
  assert.equal(row.entry.type,'case');assert.equal(row.entry.environmentId,'saved');
  assert.equal(row.environmentId,'saved');assert.equal(row.environmentName,'Saved environment');
  assert.equal(row.caseKey,'"b"');assert.equal(relationEntryFailed(row.entry),true);
  assert.deepEqual(run.entries,[]);
});

test('legacy result scopes use run metadata and explicit no-environment entries never inherit it',()=>{
  const entries=[{stepId:'one',status:'succeeded'},{stepId:'two',status:'succeeded',environmentId:'',environmentName:''}];
  const [legacy,none]=relationResultRows({environmentId:'prod',environmentName:'Production',entries});
  assert.equal(legacy.environmentId,'prod');assert.equal(legacy.environmentName,'Production');assert.equal(legacy.caseKey,'');
  assert.equal(none.environmentId,'');assert.equal(none.environmentName,'環境なし');
});

test('matrix cases skipped after failure remain inspectable without being counted as additional failed requests',()=>{
  const run={entries:[],cases:[{id:'prod:b:1',rowId:'b',name:'Not reached',environmentId:'prod',environmentName:'Production',status:'skipped',skipReason:'previous_failure'}]};
  const [row]=relationResultRows(run);
  assert.equal(row.entry.status,'skipped');assert.match(row.entry.error,/前のケースが失敗/);
  assert.equal(row.environmentId,'prod');assert.equal(row.caseName,'Not reached');
  assert.equal(relationEntryFailed(row.entry),false);
});
