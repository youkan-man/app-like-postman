/** Report exports are derived from recorded results; they never rerun an API. */
export function assertionValue(value,present=true) {
  if(!present||value===undefined)return '（存在しない）';
  if(typeof value==='string')return value===''?'""':value;
  try{return JSON.stringify(value);}catch{return String(value);}
}

export function reportCases(run,prefix='') {
  const cases=[];
  for(const entry of run?.entries||[]){
    const scope=[prefix,entry.caseName,entry.round>1?`${entry.round}回目`:'',entry.stepPath,entry.requestName].filter(Boolean).join(' / ');
    const nested=entry.relationRun?reportCases(entry.relationRun,scope):[];
    if(nested.length)cases.push(...nested);
    const checks=entry.assertions||[];
    for(const [index,check] of checks.entries())cases.push({
      name:[scope,check.name||check.path||`検証 ${index+1}`].filter(Boolean).join(' / '),
      // A multi-assertion step has one measured duration. Allocate it once so
      // summing testcase times does not multiply the actual execution time.
      elapsed_ms:index===0&&!entry.relationRun?entry.elapsed_ms||0:0,caseId:entry.caseId,
      status:check.passed?'succeeded':'failed',
      message:check.error||`${check.path||check.source||''} ${check.operator||''}\n期待値: ${assertionValue(check.expected)}\n実測値: ${assertionValue(check.actual,check.actualPresent!==false)}`,
      assertion:check
    });
    // Preserve transport/script failures even when every assertion passed.
    if(!checks.length&&!entry.relationRun||entry.status==='failed'&&checks.every(check=>check.passed)&&!nested.some(item=>item.status==='failed')||entry.status==='cancelled'&&!nested.some(item=>item.status==='cancelled'))cases.push({
      name:scope||'実行',elapsed_ms:checks.length||entry.relationRun?0:entry.elapsed_ms||0,status:entry.status,message:entry.error||'',caseId:entry.caseId
    });
  }
  for(const testCase of run?.cases||[]){
    const entries=(run.entries||[]).filter(entry=>entry.caseId===testCase.id),failed=['failed','completed_with_errors'].includes(testCase.status),cancelled=testCase.status==='cancelled';
    // A loop/branch can fail before a leaf is entered. Retain that case failure
    // even when other data rows ran normally and the top-level run has no error.
    if(!entries.length||failed&&!entries.some(entry=>entry.status==='failed')||cancelled&&!entries.some(entry=>entry.status==='cancelled'))cases.push({
      name:[prefix,testCase.name,testCase.round>1?`${testCase.round}回目`:''].filter(Boolean).join(' / ')||'ケース',elapsed_ms:0,
      status:failed?'failed':testCase.status,message:testCase.error||'',caseId:testCase.id
    });
  }
  if((run?.error||['failed','completed_with_errors','cancelled'].includes(run?.status))&&!cases.some(item=>item.status==='failed'||item.status==='cancelled'))cases.push({name:[prefix,run.name,'実行'].filter(Boolean).join(' / '),elapsed_ms:0,status:run.status==='cancelled'?'cancelled':'failed',message:run.error||'実行に失敗しました。'});
  return cases;
}

export function relationRunJson(run) {
  return JSON.stringify({format:'minipost-test-report',version:1,run},null,2);
}

export function relationRunJUnit(run) {
  const clean=value=>String(value??'').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g,'\uFFFD');
  const xml=value=>clean(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&apos;');
  const cases=reportCases(run),failed=cases.filter(item=>item.status==='failed').length,skipped=cases.filter(item=>['cancelled','running','skipped'].includes(item.status)).length;
  const duration=Date.parse(run.finishedAt)-Date.parse(run.startedAt),seconds=Number.isFinite(duration)?Math.max(0,duration/1000):cases.reduce((sum,item)=>sum+item.elapsed_ms/1000,0);
  const attributes=`name="${xml(run.name)}" tests="${cases.length}" failures="${failed}" errors="0" skipped="${skipped}" time="${seconds.toFixed(3)}" timestamp="${xml(run.startedAt)}"`;
  const rows=cases.map(item=>{
    const attrs=`name="${xml(item.name)}" classname="${xml(run.name)}" time="${Math.max(0,Number(item.elapsed_ms)||0)/1000}"`;
    if(item.status==='failed')return `    <testcase ${attrs}><failure message="${xml(item.message.split('\n')[0])}">${xml(item.message)}</failure></testcase>`;
    if(['cancelled','running','skipped'].includes(item.status))return `    <testcase ${attrs}><skipped message="${xml(item.message||'未完了')}"/></testcase>`;
    return `    <testcase ${attrs}/>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="${cases.length}" failures="${failed}" errors="0" skipped="${skipped}" time="${seconds.toFixed(3)}">\n  <testsuite ${attributes}>\n${rows.join('\n')}\n  </testsuite>\n</testsuites>\n`;
}
