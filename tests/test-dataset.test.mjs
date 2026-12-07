import test from 'node:test';
import assert from 'node:assert/strict';
import {parseDatasetCsv,datasetCsv} from '../static/test-dataset.mjs';

test('CSV cases preserve Unicode, quoted newlines, quotes, empty cells and literal variable values',()=>{
  const dataset=parseDatasetCsv('\uFEFFユーザー,期待値,token\r\n"岡部,龍哉","行1\n行2","a""b"\r\n,0,{{token}}\r\n');
  assert.deepEqual(dataset.columns,['ユーザー','期待値','token']);
  assert.deepEqual(dataset.rows.map(row=>row.values),[
    {'ユーザー':'岡部,龍哉','期待値':'行1\n行2',token:'a"b'},
    {'ユーザー':'','期待値':'0',token:'{{token}}'}
  ]);
  const restored=parseDatasetCsv(datasetCsv(dataset));
  assert.deepEqual(restored.rows.map(row=>row.values),dataset.rows.map(row=>row.values));
  assert.equal(new Set(dataset.rows.map(row=>row.id)).size,2);
});
test('CSV refuses duplicate or empty columns, invalid quotes, ragged rows and headers without cases',()=>{
  for(const csv of ['a,a\n1,2',',b\n1,2','a\n"unterminated','a\n"closed"tail','a,b\n1','a\nb"c','a,b\n'])assert.throws(()=>parseDatasetCsv(csv),Error,csv);
});
test('single-column empty rows and trailing empty cells are real cases',()=>{
  assert.equal(parseDatasetCsv('a\n\n').rows[0].values.a,'');
  assert.deepEqual(parseDatasetCsv('a,b\n1,').rows[0].values,{a:'1',b:''});
});
