import test from 'node:test';
import assert from 'node:assert/strict';
import {relationDisplayEntries,relationEntryFailed} from '../static/relation-results.mjs';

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
