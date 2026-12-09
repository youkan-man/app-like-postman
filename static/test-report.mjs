/** Report exports are derived from recorded results; they never rerun an API. */
export function assertionValue(value,present=true) {
  if(!present||value===undefined)return '（存在しない）';
  if(typeof value==='string')return value===''?'""':value;
  try{return JSON.stringify(value);}catch{return String(value);}
}

export function reportCases(run,prefix='',inheritedEnvironment={}) {
  const cases=[];
  for(const entry of run?.entries||[]){
    const environment=entry.environmentId!==undefined?{environmentId:entry.environmentId,environmentName:entry.environmentName||entry.environmentId||'環境なし'}:inheritedEnvironment;
    const scope=[prefix,entry.environmentId!==undefined?environment.environmentName:'',entry.caseName,entry.round>1?`${entry.round}回目`:'',entry.stepPath,entry.requestName].filter(Boolean).join(' / ');
    const nested=entry.relationRun?reportCases(entry.relationRun,scope,environment):[];
    if(nested.length)cases.push(...nested);
    const checks=entry.assertions||[];
    for(const [index,check] of checks.entries())cases.push({
      name:[scope,check.name||check.path||`検証 ${index+1}`].filter(Boolean).join(' / '),
      // A multi-assertion step has one measured duration. Allocate it once so
      // summing testcase times does not multiply the actual execution time.
      elapsed_ms:index===0&&!entry.relationRun?entry.elapsed_ms||0:0,caseId:entry.caseId,...environment,
      status:check.passed?'succeeded':'failed',
      message:check.error||`${check.path||check.source||''} ${check.operator||''}\n期待値: ${assertionValue(check.expected)}\n実測値: ${assertionValue(check.actual,check.actualPresent!==false)}`,
      assertion:check
    });
    // Preserve transport/script failures even when every assertion passed.
    if(!checks.length&&!entry.relationRun||entry.status==='failed'&&checks.every(check=>check.passed)&&!nested.some(item=>item.status==='failed')||entry.status==='cancelled'&&!nested.some(item=>item.status==='cancelled'))cases.push({
      name:scope||'実行',elapsed_ms:checks.length||entry.relationRun?0:entry.elapsed_ms||0,status:entry.status,message:entry.error||'',caseId:entry.caseId,...environment
    });
  }
  for(const testCase of run?.cases||[]){
    const entries=(run.entries||[]).filter(entry=>entry.caseId===testCase.id),failed=['failed','completed_with_errors'].includes(testCase.status),cancelled=testCase.status==='cancelled';
    // A loop/branch can fail before a leaf is entered. Retain that case failure
    // even when other data rows ran normally and the top-level run has no error.
    if(!entries.length||failed&&!entries.some(entry=>entry.status==='failed')||cancelled&&!entries.some(entry=>entry.status==='cancelled'))cases.push({
      name:[prefix,testCase.environmentName,testCase.name,testCase.round>1?`${testCase.round}回目`:''].filter(Boolean).join(' / ')||'ケース',elapsed_ms:0,
      status:failed?'failed':testCase.status,message:testCase.error||testCase.skipReason||'',caseId:testCase.id,
      ...(testCase.environmentId!==undefined?{environmentId:testCase.environmentId,environmentName:testCase.environmentName||testCase.environmentId||'環境なし'}:inheritedEnvironment)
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
  const cases=reportCases(run),failed=cases.filter(item=>item.status==='failed').length,skipped=cases.filter(item=>['cancelled','running','queued','skipped'].includes(item.status)).length;
  const duration=Date.parse(run.finishedAt)-Date.parse(run.startedAt),seconds=Number.isFinite(duration)?Math.max(0,duration/1000):cases.reduce((sum,item)=>sum+item.elapsed_ms/1000,0);
  const attributes=`name="${xml(run.name)}" tests="${cases.length}" failures="${failed}" errors="0" skipped="${skipped}" time="${seconds.toFixed(3)}" timestamp="${xml(run.startedAt)}"`;
  const rows=cases.map(item=>{
    const attrs=`name="${xml(item.name)}" classname="${xml([run.name,item.environmentName,item.environmentId].filter(Boolean).join(' / '))}" time="${Math.max(0,Number(item.elapsed_ms)||0)/1000}"`;
    if(item.status==='failed')return `    <testcase ${attrs}><failure message="${xml(item.message.split('\n')[0])}">${xml(item.message)}</failure></testcase>`;
    if(['cancelled','running','queued','skipped'].includes(item.status))return `    <testcase ${attrs}><skipped message="${xml(item.message||'未完了')}"/></testcase>`;
    return `    <testcase ${attrs}/>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="${cases.length}" failures="${failed}" errors="0" skipped="${skipped}" time="${seconds.toFixed(3)}">\n  <testsuite ${attributes}>\n${rows.join('\n')}\n  </testsuite>\n</testsuites>\n`;
}

/** A portable, read-only report. Captured HTML and script text are always escaped. */
export function relationRunHTML(run){
  const escape=value=>String(value??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
  const json=value=>escape(JSON.stringify(value,null,2));
  const labels={succeeded:'成功',failed:'失敗',completed_with_errors:'失敗あり',cancelled:'停止',skipped:'未実行',queued:'未実行',running:'実行中'};
  const status=value=>escape(labels[value]||value||'記録なし'),tone=value=>['failed','completed_with_errors'].includes(value)?'failure':'normal';
  const cases=reportCases(run),failed=cases.filter(value=>value.status==='failed').length,passed=cases.filter(value=>value.status==='succeeded').length;
  const evidence=value=>{
    if(!value)return '<p>この結果には送受信内容の記録がありません。</p>';
    const raw=value.original_response||value.response;
    return `<h5>送信内容</h5><pre>${value.sent_requests===null?'送信記録なし':json(value.sent_requests)}</pre><h5>受信内容</h5><pre>${raw?json(raw):'レスポンス未受信'}</pre>`+
      (value.original_response?`<details><summary>処理後のレスポンス</summary><pre>${json(value.response)}</pre></details>`:'')+
      (value.truncated?`<p class="notice">保存上限により一部の内容を省略しています。</p><pre>${json(value.omissions)}</pre>`:'');
  };
  const checks=values=>values?.length?`<table><thead><tr><th>検証</th><th>結果</th><th>期待値</th><th>実測値</th></tr></thead><tbody>${values.map(value=>`<tr class="${value.passed?'normal':'failure'}"><td>${escape(value.name||value.path||'検証')}${value.error?'<p>'+escape(value.error)+'</p>':''}</td><td>${value.passed?'成功':'失敗'}</td><td><pre>${escape(assertionValue(value.expected))}</pre></td><td><pre>${escape(assertionValue(value.actual,value.actualPresent!==false))}</pre></td></tr>`).join('')}</tbody></table>`:'';
  const entries=values=>(values||[]).map(entry=>{
    const title=[entry.environmentName,entry.caseName,entry.round>1?entry.round+'回目':'',entry.stepPath,entry.requestName||entry.type].filter(Boolean).join(' / ');
    return `<details class="entry ${tone(entry.status)}"><summary>${status(entry.status)} · ${escape(title)} · ${escape(entry.elapsed_ms??0)} ms</summary>`+
      (entry.error?'<p class="notice">'+escape(entry.error)+'</p>':'')+checks(entry.assertions)+
      (entry.attempts?.length?entry.attempts.map((attempt,index)=>`<details class="attempt"><summary>試行 ${escape(attempt.number||index+1)} · ${status(attempt.status)} · ${escape(attempt.elapsed_ms??0)} ms</summary>${attempt.error?'<p>'+escape(attempt.error)+'</p>':''}${checks(attempt.assertions)}${evidence(attempt.evidence)}</details>`).join(''):entry.type==='request'||entry.evidence?evidence(entry.evidence):'')+
      (entry.relationRun?entries(entry.relationRun.entries):'')+'</details>';
  }).join('');
  const caseTable=run.cases?.length?`<h2>試験ケース</h2><table><thead><tr><th>環境</th><th>ケース</th><th>回</th><th>結果</th><th>時間 ms</th></tr></thead><tbody>${run.cases.map(value=>`<tr class="${tone(value.status)}"><td>${escape(value.environmentName||run.environmentName||'')}</td><td>${escape(value.name)}${value.error?'<p>'+escape(value.error)+'</p>':''}</td><td>${escape(value.round||1)}</td><td>${status(value.status)}</td><td>${escape(value.elapsed_ms??'—')}</td></tr>`).join('')}</tbody></table>`:'';
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>${escape(run.name)} · MiniPost 試験結果</title>
<style>body{font:14px/1.6 system-ui,sans-serif;color:#26303c;background:#fff;margin:0;padding:28px;max-width:1180px;margin-inline:auto}h1{font-size:23px}h2{font-size:18px;margin-top:26px}h5{font-size:13px;margin:12px 0 5px}p{overflow-wrap:anywhere}.meta{color:#596472}.counts{padding:10px 14px;background:#f4f6f8;border:1px solid #dfe4e9}table{border-collapse:collapse;width:100%;font-size:12px}th,td{text-align:left;border-bottom:1px solid #dfe4e9;padding:7px;vertical-align:top;overflow-wrap:anywhere}th{background:#f4f6f8}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.6 ui-monospace,monospace;margin:5px 0;max-height:400px;overflow:auto;background:#f7f8fa;padding:8px;border-radius:3px}.entry{border:1px solid #dfe4e9;margin:9px 0;padding:9px 12px}.attempt{margin:8px 0;padding-left:10px;border-left:2px solid #dfe4e9}summary{cursor:pointer;overflow-wrap:anywhere;font-weight:500}.failure>summary,.failure>td:nth-last-child(2),.notice{color:#aa2935}.entry>table{margin:9px 0}@media(max-width:600px){body{padding:12px}th,td{padding:5px}table{table-layout:fixed}.entry{padding:7px}}@media print{pre{max-height:none}.entry{break-inside:avoid}}</style></head>
<body><h1>${escape(run.name)}</h1><p class="meta">MiniPost 試験結果 · ${status(run.status)}<br>開始 ${escape(run.startedAt)} / 終了 ${escape(run.finishedAt)}<br>実行ID ${escape(run.id)}${run.retryParentRunId?'<br>再試験元 '+escape(run.retryParentRunId):''}</p><p class="counts">検証・実行結果 ${cases.length}件 · 成功 ${passed} · 失敗 ${failed} · 未完了 ${cases.length-passed-failed}</p>${run.error?'<p class="notice">'+escape(run.error)+'</p>':''}${caseTable}<h2>送受信・検証・試行の詳細</h2><p class="meta">実行時に保存した内容です。各項目を開いて確認できます。</p>${entries(run.entries)}<h2>検証一覧</h2><table><thead><tr><th>対象 / 検証</th><th>結果</th><th>詳細</th></tr></thead><tbody>${cases.map(value=>`<tr class="${tone(value.status)}"><td>${escape(value.name)}</td><td>${status(value.status)}</td><td><pre>${escape(value.message)}</pre></td></tr>`).join('')}</tbody></table></body></html>`;
}
