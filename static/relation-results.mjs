/** Incremental relation results. A progress update never replaces a reading surface. */
import {relationStatusLabel} from './sent-history.mjs';
import {assertionValue} from './test-report.mjs';
import {END,NEXT} from './relations.mjs';

const node=(tag,className='',value)=>{
  const element=document.createElement(tag);
  element.className=className;
  if(value!==undefined)text(element,value);
  return element;
};

// Keep the existing Text node, including the browser's native selection, alive.
function text(element,value) {
  const next=String(value??'');
  const current=element.firstChild;
  if(current?.nodeType===3&&element.childNodes.length===1){
    if(current.data===next)return;
    if(next.startsWith(current.data))current.appendData(next.slice(current.data.length));
    else current.data=next;
  }else if(element.textContent!==next||!current)element.textContent=next;
}

const button=(label,run,className='button')=>{
  const element=node('button',className,label);
  element.type='button';element.onclick=run;
  return element;
};
const own=(value,key)=>Object.prototype.hasOwnProperty.call(value||{},key);
const failed=value=>['failed','completed_with_errors'].includes(value?.status);
const statusLabel=status=>({pending:'待機中',queued:'待機中',skipped:'未実行'}[status]||relationStatusLabel(status));

export function relationEntryFailed(entry) {
  return failed(entry)||(entry.assertions||[]).some(check=>check.passed===false)||
    failed(entry.relationRun)||(entry.relationRun?.summary?.assertions?.failed||0)>0||
    (entry.relationRun?.summary?.cases?.failed||0)>0;
}

/** Show failures that happen before a case enters a leaf, without inventing a
 * persisted step execution or duplicating an error already recorded by a leaf. */
export function relationDisplayEntries(run) {
  const entries=run?.entries||[],cases=run?.cases||[];
  if(!cases.length)return entries;
  const positions=new Map(),nextPositions=new Map(),insertions=new Map();
  for(const [index,entry] of entries.entries()){
    if(!entry.caseId)continue;
    const position=positions.get(entry.caseId)||{first:index,last:index,failed:false,cancelled:false};
    position.last=index;position.failed ||=relationEntryFailed(entry);position.cancelled ||=entry.status==='cancelled';
    positions.set(entry.caseId,position);
  }
  let next=entries.length;
  for(let index=cases.length-1;index>=0;index--){
    const value=cases[index],position=positions.get(value.id);
    nextPositions.set(value.id,next);if(position)next=position.first;
  }
  for(const value of cases){
    const failure=failed(value),cancelled=value.status==='cancelled',skipped=value.status==='skipped',position=positions.get(value.id);
    if(!failure&&!cancelled&&!skipped||failure&&position?.failed||cancelled&&position?.cancelled||skipped&&position)continue;
    const fallback=skipped?(value.skipReason==='previous_failure'?'前のケースが失敗したため実行されませんでした。':'停止したため実行されませんでした。'):cancelled?'ケースの実行を停止しました。':'ケースの実行に失敗しました。';
    const at=position?position.last+1:nextPositions.get(value.id),list=insertions.get(at)||[];
    list.push({id:'case:'+value.id,caseId:value.id,caseName:value.name||'ケース',type:'case',round:value.round||1,
      requestName:'ケースの実行',status:value.status,error:value.error||fallback,
      startedAt:value.startedAt,elapsed_ms:value.elapsed_ms,
      ...(own(value,'rowId')?{rowId:value.rowId}:{}),...(own(value,'environmentId')?{environmentId:value.environmentId,environmentName:value.environmentName||''}:{})});
    insertions.set(at,list);
  }
  if(!insertions.size)return entries;
  const result=[];
  for(let index=0;index<=entries.length;index++){
    result.push(...insertions.get(index)||[]);if(index<entries.length)result.push(entries[index]);
  }
  return result;
}

/** A case filter follows its source row across environments and repeated rounds.
 * Execution case IDs remain distinct, including synthetic control failures. */
export function relationResultRows(run) {
  const cases=new Map((run?.cases||[]).map(value=>[value.id,value]));
  return relationDisplayEntries(run).map(entry=>{
    const testCase=cases.get(entry.caseId),environmentId=entry.environmentId??testCase?.environmentId??run?.environmentId??'';
    const environmentName=entry.environmentName||testCase?.environmentName||(environmentId===run?.environmentId?run.environmentName:'')||'環境なし';
    const rowId=own(testCase,'rowId')?testCase.rowId:own(entry,'rowId')?entry.rowId:entry.caseId;
    return {entry,environmentId,environmentName,caseKey:entry.caseId?JSON.stringify(rowId??null):'',caseName:entry.caseName||testCase?.name||'ケース'};
  });
}

function entryKey(entry,index) {
  // Entries are append-only during a run. Include the occurrence because loops
  // can execute the same step more than once, with the same displayed path.
  return JSON.stringify([entry.id||'',entry.stepId||'',entry.caseId||'',entry.round||1,
    entry.stepPath||'',entry.iteration||1,entry.loops||[],index]);
}

function detailText(entry) {
  if(entry.error)return entry.error;
  const branch=entry.branch;
  if(branch){
    const target=branch.target===NEXT?'次へ':branch.target===END?'全体の次の回へ':
      Number.isInteger(branch.targetIndex)&&branch.targetIndex>=0?'ステップ '+(branch.targetIndex+1):'次へ';
    return (branch.matched?'成立':'不成立')+' → '+target;
  }
  return (entry.loops||[]).map(loop=>loop.iteration+' 周目').join(' / ');
}

function formatted(value) {
  if(value===undefined)return '（存在しない）';
  if(typeof value==='string')return value===''?'""':value;
  try{return JSON.stringify(value,null,2)??String(value);}catch{return String(value);}
}

function assertionTable() {
  const table=node('table','assertion-results'),head=node('thead'),labels=node('tr'),body=node('tbody');
  for(const title of ['検証','対象','期待値','実測値','判定']){
    const th=node('th','',title);th.scope='col';labels.append(th);
  }
  head.append(labels);table.append(head,body);
  const rows=[];
  function update(assertions=[]) {
    for(const [index,check] of assertions.entries()){
      let record=rows[index];
      if(!record){
        const row=node('tr'),cells=Array.from({length:5},()=>node('td'));
        const verdict=node('span'),error=node('div','test-check-error');
        cells[4].append(verdict,error);row.append(...cells);body.append(row);
        record={row,cells,verdict,error};rows.push(record);
      }
      record.row.className=check.passed?'test-pass':'test-fail';
      record.row.dataset.assertionId=check.id||'';
      record.row.dataset.passed=String(check.passed===true);
      const values=[check.name||'検証',check.path||check.source||'',assertionValue(check.expected),
        assertionValue(check.actual,check.actualPresent!==false)];
      values.forEach((value,at)=>text(record.cells[at],value));
      text(record.verdict,check.passed?'合格':'不合格');
      text(record.error,check.error||'');record.error.hidden=!check.error;
    }
    while(rows.length>assertions.length)rows.pop().row.remove();
  }
  return {element:table,update};
}

function valueSection(title,className) {
  const element=node('section','relation-result-section'),heading=node('h3','',title),value=node('pre',className);
  value.tabIndex=0;element.append(heading,value);
  return {element,value};
}

function updateOptions(control,choices) {
  const prior=control.value,existing=new Map([...control.options].map(option=>[option.value,option]));
  let previous=null;
  for(const [value,label] of choices){
    const option=existing.get(value)||node('option');option.value=value;text(option,label);existing.delete(value);
    const next=previous?previous.nextSibling:control.firstChild;if(next!==option)control.insertBefore(option,next);
    previous=option;
  }
  for(const option of existing.values())option.remove();
  if(choices.some(([value])=>value===prior))control.value=prior;
  else control.value=choices[0]?.[0]||'';
}

function detailTable(title,className='') {
  const element=node('section','relation-result-section '+className),heading=node('h4','',title);
  const table=node('table','relation-evidence-table'),body=node('tbody'),rows=[];
  table.append(body);element.append(heading,table);
  function update(values){
    for(const [index,[key,value]] of values.entries()){
      let row=rows[index];
      if(!row){const element=node('tr'),label=node('th'),content=node('td');label.scope='row';element.append(label,content);body.append(element);row={element,label,content};rows.push(row);}
      text(row.label,key);text(row.content,value);
    }
    while(rows.length>values.length)rows.pop().element.remove();
    element.hidden=!values.length;
  }
  return {element,update};
}

const headerValues=headers=>Array.isArray(headers)?headers.map(row=>Array.isArray(row)?[row[0],row[1]]:[row?.key??row?.name??'',row?.value??'']):headers&&typeof headers==='object'?Object.entries(headers):[];

function httpMessage(kind) {
  const sent=kind==='request',element=node('section','relation-http-message');element.dataset.evidenceMessage=kind;
  const heading=node('h3','',sent?'送信内容':'受信内容'),address=node('pre','relation-evidence-address'),notice=node('p','relation-evidence-notice');address.tabIndex=0;
  const headers=detailTable('ヘッダー','relation-evidence-headers'),parts=detailTable('本文 · form-data','relation-evidence-parts');
  const body=valueSection('本文','relation-result-value relation-evidence-body'),file=detailTable('本文 · バイナリ','relation-evidence-file');
  const bodyNote=node('p','relation-evidence-notice'),missing=node('p','relation-evidence-notice');
  body.element.append(bodyNote);element.append(heading,address,notice,headers.element,parts.element,body.element,file.element,missing);
  function update(message,{knownEmpty=false,processed=false}={}){
    text(heading,sent?'送信内容':processed?'処理後のレスポンス':'受信内容');
    missing.hidden=Boolean(message);
    text(missing,sent?(knownEmpty?'送信は行われていません。':'送信内容の記録はありません。'):'レスポンスの記録はありません。');
    for(const section of [address,notice,headers.element,parts.element,body.element,file.element])section.hidden=!message;
    if(!message)return;
    text(address,sent?`${message.method||''} ${message.url||''}`.trim():[`${message.status??''} ${message.status_text||''}`.trim(),message.url].filter(Boolean).join('\n'));
    let warning='';
    if(sent&&message.transmission&&message.transmission!=='sent')warning=message.transmission==='incomplete'?'送信途中で通信が終了しました。以下はその送信で使用した値です。':'送信は完了していません。以下は送信準備時の値です。';
    text(notice,warning);notice.hidden=!warning;
    headers.update(headerValues(message.headers));parts.update([]);file.update([]);
    const mode=sent?(message.body_mode||(message.body!=null?'text':'none')):'text';
    body.element.hidden=false;body.value.hidden=false;
    let note='';
    if(mode==='multipart'){
      parts.update((message.multipart||[]).map(part=>[part.key,part.filename!=null?[part.filename,part.content_type,part.size!=null?`${part.size} bytes`:''].filter(Boolean).join('\n'):part.value??'']));
      note=(message.multipart||[]).some(part=>part.filename!=null)?'ファイルの内容は記録されていません。':'';body.value.hidden=true;
    }else if(mode==='binary'){
      const info=message.file||{};file.update([['ファイル名',info.filename||'—'],['Content-Type',info.content_type||'—'],['サイズ',`${info.size??message.body_size??0} bytes`]]);
      note='ファイルの内容は記録されていません。';body.value.hidden=true;
    }else if(mode==='none'){
      note='本文なし';body.value.hidden=true;
    }else if(!own(message,'body')){
      note='本文の記録はありません。';body.value.hidden=true;
    }else{
      text(body.value,typeof message.body==='string'?message.body:formatted(message.body));
      if(message.body==='')note='空の本文';
      if(message.body_encoding==='base64')note='本文は Base64 で記録されています。';
      if(message.body_truncated)note+=(note?' ':'')+'本文は一部のみ記録されています。';
    }
    text(bodyNote,note);bodyNote.hidden=!note;
    body.element.hidden=body.value.hidden&&!note;
  }
  return {element,update};
}

function requestEvidence(onSelectionChange) {
  const element=node('section','relation-request-evidence');element.setAttribute('aria-label','実行時の送受信');
  const attempts=node('div','relation-result-attempts'),attemptStatus=node('p','relation-attempt-status'),attemptError=node('p','relation-result-error');
  attempts.setAttribute('aria-label','試行の履歴');
  const controls=node('div','relation-evidence-controls'),sendLabel=node('label'),sendSelect=node('select');sendSelect.setAttribute('aria-label','記録した送信');
  sendLabel.append(node('span','','送信'),sendSelect);
  const responseLabel=node('label'),responseSelect=node('select');responseSelect.setAttribute('aria-label','記録したレスポンスの表示');
  updateOptions(responseSelect,[['received','受信時'],['processed','処理後']]);responseLabel.append(node('span','','レスポンス'),responseSelect);
  controls.append(sendLabel,responseLabel);
  const request=httpMessage('request'),response=httpMessage('response'),omissions=node('p','relation-evidence-notice'),error=node('p','relation-result-error');
  element.append(attempts,attemptStatus,attemptError,controls,request.element,response.element,omissions,error);
  let entry=null,selectedIndex=null;const attemptButtons=[];
  const selected=()=>selectedIndex===null?null:entry?.attempts?.[selectedIndex]||null;
  function paint(){
    const attempt=selected(),evidence=attempt?attempt.evidence:entry?.evidence;
    for(const [index,control] of attemptButtons.entries())control.setAttribute('aria-pressed',String(index===selectedIndex));
    attemptStatus.hidden=!attempt;
    const state=attempt?.status==='pending'?'条件待ち':statusLabel(attempt?.status);
    text(attemptStatus,attempt?[`${attempt.number??selectedIndex+1}回目`,attempt.httpStatus!==undefined?`HTTP ${attempt.httpStatus}`:'',state,attempt.elapsed_ms!==undefined?`${attempt.elapsed_ms} ms`:''].filter(Boolean).join(' · '):'');
    text(attemptError,attempt?.error||'');attemptError.hidden=!attempt?.error;
    const sends=Array.isArray(evidence?.sent_requests)?evidence.sent_requests:[];
    updateOptions(sendSelect,sends.map((sent,index)=>[String(index),`${index+1}. ${sent.method||''} ${sent.url||''}`.trim()]));sendLabel.hidden=sends.length<2;
    responseLabel.hidden=!evidence?.original_response;
    if(responseLabel.hidden)responseSelect.value='received';
    controls.hidden=sendLabel.hidden&&responseLabel.hidden;
    request.update(sends[Number(sendSelect.value)||0],{knownEmpty:Array.isArray(evidence?.sent_requests)&&!sends.length});
    const processed=responseSelect.value==='processed'&&Boolean(evidence?.original_response);
    response.update(processed?evidence?.response:evidence?.original_response||evidence?.response,{processed});
    const truncated=evidence?.truncated||(evidence?.omissions||[]).length>0;
    text(omissions,truncated?'送受信の記録には省略された内容があります。':'');omissions.hidden=!truncated;
    text(error,evidence?.error?.message||'');error.hidden=!evidence?.error?.message||evidence.error.message===attempt?.error||evidence.error.message===entry?.error;
  }
  sendSelect.onchange=paint;responseSelect.onchange=paint;
  function update(next){
    entry=next;const values=entry.attempts||[];
    if(values.length&&(selectedIndex===null||selectedIndex>=values.length))selectedIndex=values.length-1;
    if(!values.length)selectedIndex=null;
    for(const [index,value] of values.entries()){
      let control=attemptButtons[index];
      if(!control){control=button('',()=>{selectedIndex=index;sendSelect.value='0';responseSelect.value='received';paint();onSelectionChange();},'button relation-attempt');attemptButtons.push(control);attempts.append(control);}
      text(control,`${value.number??index+1}回目 · ${value.httpStatus??(value.status==='pending'?'条件待ち':statusLabel(value.status))}`);
      control.setAttribute('aria-label',`${value.number??index+1}回目の送受信内容`);control.dataset.attemptNumber=String(value.number??index+1);
      control.dataset.attemptStatus=value.status||'';
    }
    while(attemptButtons.length>values.length)attemptButtons.pop().remove();
    attempts.hidden=!values.length;paint();
  }
  return {element,update,selected};
}

function entryDetails(options,initialEntry,initialRun,openNested) {
  const element=node('div','relation-result-details'),actions=node('div','relation-result-actions');
  let entry=initialEntry,run=initialRun;
  const addAction=(label,callback,enabled)=>{
    if(typeof callback!=='function')return null;
    const action=button(label,()=>callback(entry,run));
    action.hidden=!enabled;actions.append(action);return action;
  };
  const edit=addAction('ステップを編集',options.onEditStep,Boolean(entry.stepId));
  const request=addAction('リクエストを開く',options.onOpenRequest,entry.type==='request');
  const script=addAction('スクリプトを開く',options.onOpenScript,entry.type==='script');
  const nested=button('子リレーションの結果',()=>openNested(entry,run));actions.append(nested);
  element.append(actions);
  const metadata=node('dl','relation-result-metadata'),metadataValues=new Map();
  for(const [key,label] of [['status','結果'],['environment','環境'],['case','ケース'],['step','ステップ'],['round','回'],['duration','時間'],['started','開始時刻']]){
    const pair=node('div'),term=node('dt','',label),value=node('dd');
    pair.append(term,value);metadata.append(pair);metadataValues.set(key,{pair,value});
  }
  const error=node('p','relation-result-error error');
  const checksSection=node('section','relation-result-section'),checksHeading=node('h3','','検証'),checks=assertionTable();
  checksSection.append(checksHeading,checks.element);
  const evidence=requestEvidence(paintChecks);
  function paintChecks(){
    const attempt=entry.type==='request'?evidence.selected():null,values=attempt?.assertions||entry.assertions||[];
    text(checksHeading,attempt?`検証 · ${attempt.number}回目`:'検証');checks.update(values);checksSection.hidden=!values.length;
  }
  const input=valueSection('入力','relation-result-value'),result=valueSection('戻り値','relation-result-value');
  const writes=node('section','relation-result-section'),writeTable=node('table','relation-result-writes');
  const writeHead=node('thead'),writeLabels=node('tr'),writeBody=node('tbody'),writeRows=[];
  for(const label of ['変数','操作','値']){const th=node('th','',label);th.scope='col';writeLabels.append(th);}
  writeHead.append(writeLabels);writeTable.append(writeHead,writeBody);writes.append(node('h3','','変数への書き込み'),writeTable);
  const logs=valueSection('ログ','relation-result-logs');
  element.append(metadata,error,checksSection,evidence.element,input.element,result.element,writes,logs.element);
  function update(nextEntry,nextRun) {
    entry=nextEntry;run=nextRun;
    if(edit)edit.hidden=!entry.stepId;
    if(request)request.hidden=entry.type!=='request';
    if(script)script.hidden=entry.type!=='script';
    nested.hidden=!entry.relationRun;
    actions.hidden=[...actions.children].every(child=>child.hidden);
    const testCase=run.cases?.find(value=>value.id===entry.caseId),environmentId=entry.environmentId??testCase?.environmentId??run.environmentId??'';
    const values={status:(entry.httpStatus!==undefined?entry.httpStatus+' · ':'')+statusLabel(entry.status),
      environment:entry.environmentName||testCase?.environmentName||(environmentId===run.environmentId?run.environmentName:'')||'環境なし',
      case:entry.caseName||'',step:entry.type==='case'?'':entry.stepPath||String((entry.index??0)+1),round:entry.round??1,
      duration:entry.elapsed_ms!==undefined?entry.elapsed_ms+' ms':'',started:entry.startedAt||''};
    for(const [key,record] of metadataValues){text(record.value,values[key]);record.pair.hidden=values[key]==='';}
    text(error,entry.error||'');error.hidden=!entry.error;
    evidence.element.hidden=entry.type!=='request'||Boolean(entry.relationRun);
    if(!evidence.element.hidden)evidence.update(entry);paintChecks();
    for(const [key,section] of [['input',input],['result',result]]){
      section.element.hidden=!own(entry,key)&&!entry[key+'Omitted'];
      if(entry[key+'Omitted'])text(section.value,(key==='input'?'入力':'戻り値')+'が大きいため記録されていません。');
      else if(own(entry,key))text(section.value,formatted(entry[key]));
    }
    const assignments=entry.assignments||[];writes.hidden=!assignments.length;
    for(const [index,assignment] of assignments.entries()){
      let record=writeRows[index];
      if(!record){const row=node('tr'),cells=Array.from({length:3},()=>node('td'));row.append(...cells);writeBody.append(row);record={row,cells};writeRows.push(record);}
      const values=[assignment.key,assignment.remove?'削除':'設定',assignment.remove?'—':assertionValue(assignment.value)];
      values.forEach((value,at)=>text(record.cells[at],value));
    }
    while(writeRows.length>assignments.length)writeRows.pop().row.remove();
    logs.element.hidden=!entry.logs?.length;
    text(logs.value,(entry.logs||[]).map(line=>{
      if(typeof line==='string')return line;
      const prefix=line?.level==='warn'?'WARN ':line?.level==='error'?'ERROR ':'';
      return prefix+String(line?.message??formatted(line));
    }).join('\n'));
  }
  update(entry,run);return {element,update};
}

/**
 * Callbacks receive the selected entry and its owning run (including nested runs).
 * showDetails({title,content}) opens the supplied content in the application's modal.
 */
export function createRelationResults(options={}) {
  const element=node('section','relation-log relation-results');element.setAttribute('aria-label','実行ログ');
  const toolbar=node('div','test-result-tools'),counts=node('span','test-result-counts');
  counts.setAttribute('role','status');
  const total=node('span'),passed=node('span'),failure=node('span'),cases=node('span','test-case-count');
  counts.append(total,passed,failure);
  let run=null,runKey=null,onlyFailures=false,disposed=false,activeDetail=null;
  const filter=button('失敗のみ',()=>{onlyFailures=!onlyFailures;applyFilter();},'button relation-result-filter');
  filter.setAttribute('aria-label','失敗した処理のみ表示');filter.setAttribute('aria-pressed','false');
  const rerun=button('失敗ケースを再実行',()=>options.onRerunFailures?.(run),'button relation-result-rerun');
  rerun.title='この実行で失敗したケースを、同じ環境で最新の定義を使って再実行します。';
  toolbar.append(counts,cases,filter,rerun);
  const selectors=node('div','relation-results-filters'),environmentLabel=node('label'),environmentSelect=node('select'),caseLabel=node('label'),caseSelect=node('select'),visibleCount=node('span','relation-result-visible');
  environmentSelect.setAttribute('aria-label','結果の環境');caseSelect.setAttribute('aria-label','結果のケース');
  environmentLabel.append(node('span','','環境'),environmentSelect);caseLabel.append(node('span','','ケース'),caseSelect);
  selectors.append(environmentLabel,caseLabel,visibleCount);
  environmentSelect.onchange=applyFilter;caseSelect.onchange=applyFilter;
  const scroll=node('div','relation-results-scroll'),table=node('table','run-table'),head=node('thead'),labels=node('tr'),body=node('tbody');
  for(const title of ['ケース','回','ステップ','処理','結果','時間','詳細']){
    const th=node('th','',title);th.scope='col';labels.append(th);
  }
  table.append(head,body);head.append(labels);scroll.append(table);
  const empty=node('p','relation-result-empty'),error=node('p','error relation-result-error');
  element.append(toolbar,selectors,scroll,empty,error);
  const records=new Map();
  function showDetail(content,title,record) {
    if(typeof options.showDetails!=='function')return;
    if(activeDetail?.nested)activeDetail.view.destroy();
    activeDetail=record;
    options.showDetails({title,content});
  }
  function openNested(entry,ownerRun) {
    if(!entry.relationRun)return;
    const view=createRelationResults(options);view.update(entry.relationRun);
    const key=[...records].find(([,record])=>record.entry===entry)?.[0];
    showDetail(view.element,entry.relationRun.name||entry.requestName||'リレーションの結果',
      {nested:true,view,element:view.element,key,runKey:ownerRun.id||ownerRun.startedAt});
  }
  function openEntry(record) {
    const view=entryDetails(options,record.entry,run,openNested);
    showDetail(view.element,(record.entry.requestName||'処理')+' の実行内容',
      {view,element:view.element,key:record.key,runKey});
  }
  function createRecord(key) {
    const row=node('tr'),cells=Array.from({length:7},()=>node('td'));
    const open=button('',()=>openEntry(record),'relation-result-open');
    cells[3].append(open);row.append(...cells);
    const checksRow=node('tr','test-check-row'),checksCell=node('td'),checks=assertionTable();
    checksCell.append(checks.element);checksRow.append(checksCell);
    const record={key,row,cells,open,checksRow,checksCell,checks,entry:null,scope:null};
    body.append(row,checksRow);return record;
  }
  function updateCounts() {
    const summary=run?.summary,checks=summary?.assertions;
    if(checks?.total){
      text(total,`検証 ${checks.total}件`);text(passed,`合格 ${checks.passed}`);text(failure,`不合格 ${checks.failed}`);
      failure.className=checks.failed?'test-fail':'';passed.hidden=false;failure.hidden=false;
    }else{
      const entries=run?.entries||[],finished=entries.filter(entry=>entry.status!=='running').length;
      text(total,`処理 ${finished} / ${entries.length}`);passed.hidden=true;failure.hidden=true;
    }
    cases.hidden=!summary?.cases?.total;
    const caseCounts=summary?.cases;
    text(cases,caseCounts?.total?`ケース ${caseCounts.passed}/${caseCounts.total} 合格`+(caseCounts.failed?` · 失敗 ${caseCounts.failed}`:'')+(caseCounts.skipped?` · 未実行 ${caseCounts.skipped}`:''):'');
    rerun.hidden=typeof options.onRerunFailures!=='function'||!run?.testPlan?.units?.length||!(run.cases||[]).some(failed);
    rerun.disabled=run?.status==='running';
  }
  function applyFilter() {
    filter.setAttribute('aria-pressed',String(onlyFailures));
    let visible=0;
    for(const record of records.values()){
      const hide=onlyFailures&&!relationEntryFailed(record.entry)||environmentSelect.value&&environmentSelect.value!==JSON.stringify(record.scope.environmentId)||caseSelect.value&&caseSelect.value!==record.scope.caseKey;
      record.row.hidden=hide;record.checksRow.hidden=hide||!record.entry.assertions?.length;
      if(!hide)visible++;
    }
    empty.hidden=!run||visible>0||Boolean(run.error);
    const selected=Boolean(environmentSelect.value||caseSelect.value);
    text(empty,onlyFailures?'表示する失敗はありません':selected?(run?.status==='running'?'選択した条件の実行待ちです。':'条件に一致する処理はありません。'):run?.status==='running'?'実行中':'実行された処理はありません');
    visibleCount.hidden=!selected&&!onlyFailures;text(visibleCount,`表示 ${visible}件`);
    scroll.hidden=!visible;toolbar.hidden=!run;
    selectors.hidden=!run||environmentLabel.hidden&&caseLabel.hidden&&visibleCount.hidden;
  }
  function update(nextRun) {
    if(disposed)return;
    const nextKey=nextRun?(nextRun.id||nextRun.startedAt||nextRun.relationId||'run'):null;
    if(nextKey!==runKey){
      records.clear();body.replaceChildren();onlyFailures=false;environmentSelect.value='';caseSelect.value='';
      // A modal may continue showing the previous run, but must not be rebound
      // to a new execution that happens to reuse the same step identifiers.
      activeDetail=null;runKey=nextKey;
    }
    run=nextRun;
    element.dataset.runStatus=run?.status||'idle';
    const rows=relationResultRows(run),hasCases=Boolean(run?.cases?.length||rows.some(({entry})=>entry.caseId));
    const environments=new Map(),caseChoices=new Map();
    for(const scope of rows){environments.set(scope.environmentId,scope.environmentName);if(scope.caseKey)caseChoices.set(scope.caseKey,scope.caseName);}
    for(const value of run?.cases||[]){
      const id=value.environmentId??run?.environmentId??'';environments.set(id,value.environmentName||(id===run?.environmentId?run?.environmentName:'')||'環境なし');
      caseChoices.set(JSON.stringify(own(value,'rowId')?value.rowId:value.id),value.name||'ケース');
    }
    updateOptions(environmentSelect,[['','すべての環境'],...[...environments].map(([id,name])=>[JSON.stringify(id),name])]);
    updateOptions(caseSelect,[['','すべてのケース'],...[...caseChoices]]);
    environmentLabel.hidden=environments.size<2;caseLabel.hidden=caseChoices.size<2;
    const hasEnvironments=Boolean(run?.testPlan&&environments.size||environments.size>1);
    element.dataset.hasCases=String(hasCases);
    element.dataset.hasEnvironments=String(hasEnvironments);
    labels.firstChild.hidden=!hasCases&&!hasEnvironments;text(labels.firstChild,hasEnvironments?(hasCases?'ケース / 環境':'環境'):'ケース');
    const seen=new Set();let previous=null;
    for(const [index,scope] of rows.entries()){
      const {entry}=scope;
      const key=entryKey(entry,index);seen.add(key);
      let record=records.get(key);
      if(!record){record=createRecord(key);records.set(key,record);}
      record.entry=entry;record.scope=scope;record.row.className=entry.status||'';
      record.row.dataset.stepId=entry.stepId||'';record.row.dataset.entryKey=key;
      record.row.dataset.resultStatus=entry.status||'';
      record.row.dataset.environmentId=scope.environmentId;record.row.dataset.caseId=entry.caseId||'';
      record.cells[0].hidden=!hasCases&&!hasEnvironments;record.checksCell.colSpan=6+Number(hasCases||hasEnvironments);
      const values=[hasEnvironments?[entry.caseName,scope.environmentName].filter(Boolean).join('\n'):entry.caseName||'',entry.round??1,entry.type==='case'?'—':entry.stepPath||index+1,null,
        (entry.httpStatus!==undefined?entry.httpStatus+' · ':'')+statusLabel(entry.status),
        entry.elapsed_ms!==undefined?entry.elapsed_ms+' ms':'',detailText(entry)];
      values.forEach((value,at)=>{if(at!==3)text(record.cells[at],value);});
      text(record.open,entry.requestName||'処理');
      record.open.setAttribute('aria-label',(entry.requestName||'処理')+' の実行内容');
      record.open.disabled=typeof options.showDetails!=='function';
      record.checks.update(entry.assertions||[]);
      // Normally rows are already adjacent. Avoid moving an existing selected
      // node even through appendChild, which can clear native selections.
      for(const current of [record.row,record.checksRow]){
        const expected=previous?previous.nextSibling:body.firstChild;
        if(expected!==current)body.insertBefore(current,expected);
        previous=current;
      }
    }
    for(const [key,record] of records)if(!seen.has(key)){
      record.row.remove();record.checksRow.remove();records.delete(key);
    }
    updateCounts();applyFilter();
    text(error,run?.error||'');error.hidden=!run?.error;
    if(activeDetail){
      const record=records.get(activeDetail.key);
      if(!activeDetail.element.isConnected){
        if(activeDetail.nested)activeDetail.view.destroy();activeDetail=null;
      }else if(record&&activeDetail.runKey===runKey){
        if(activeDetail.nested){if(record.entry.relationRun)activeDetail.view.update(record.entry.relationRun);}
        else activeDetail.view.update(record.entry,run);
      }
    }
  }
  update(null);
  return {element,update,destroy(){disposed=true;if(activeDetail?.nested)activeDetail.view.destroy();activeDetail=null;records.clear();}};
}
