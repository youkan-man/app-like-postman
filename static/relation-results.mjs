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
    const failure=failed(value),cancelled=value.status==='cancelled',position=positions.get(value.id);
    if(!failure&&!cancelled||failure&&position?.failed||cancelled&&position?.cancelled)continue;
    const at=position?position.last+1:nextPositions.get(value.id),list=insertions.get(at)||[];
    list.push({id:'case:'+value.id,caseId:value.id,caseName:value.name||'ケース',type:'case',round:value.round||1,
      requestName:'ケースの実行',status:value.status,error:value.error||(cancelled?'ケースの実行を停止しました。':'ケースの実行に失敗しました。'),
      startedAt:value.startedAt,elapsed_ms:value.elapsed_ms});
    insertions.set(at,list);
  }
  if(!insertions.size)return entries;
  const result=[];
  for(let index=0;index<=entries.length;index++){
    result.push(...insertions.get(index)||[]);if(index<entries.length)result.push(entries[index]);
  }
  return result;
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
  for(const [key,label] of [['status','結果'],['case','ケース'],['step','ステップ'],['round','回'],['duration','時間'],['started','開始時刻']]){
    const pair=node('div'),term=node('dt','',label),value=node('dd');
    pair.append(term,value);metadata.append(pair);metadataValues.set(key,{pair,value});
  }
  const error=node('p','relation-result-error error');
  const checksSection=node('section','relation-result-section'),checks=assertionTable();
  checksSection.append(node('h3','','検証'),checks.element);
  const input=valueSection('入力','relation-result-value'),result=valueSection('戻り値','relation-result-value');
  const writes=node('section','relation-result-section'),writeTable=node('table','relation-result-writes');
  const writeHead=node('thead'),writeLabels=node('tr'),writeBody=node('tbody'),writeRows=[];
  for(const label of ['変数','操作','値']){const th=node('th','',label);th.scope='col';writeLabels.append(th);}
  writeHead.append(writeLabels);writeTable.append(writeHead,writeBody);writes.append(node('h3','','変数への書き込み'),writeTable);
  const logs=valueSection('ログ','relation-result-logs');
  element.append(metadata,error,checksSection,input.element,result.element,writes,logs.element);
  function update(nextEntry,nextRun) {
    entry=nextEntry;run=nextRun;
    if(edit)edit.hidden=!entry.stepId;
    if(request)request.hidden=entry.type!=='request';
    if(script)script.hidden=entry.type!=='script';
    nested.hidden=!entry.relationRun;
    actions.hidden=[...actions.children].every(child=>child.hidden);
    const values={status:(entry.httpStatus!==undefined?entry.httpStatus+' · ':'')+relationStatusLabel(entry.status),
      case:entry.caseName||'',step:entry.type==='case'?'':entry.stepPath||String((entry.index??0)+1),round:entry.round??1,
      duration:entry.elapsed_ms!==undefined?entry.elapsed_ms+' ms':'',started:entry.startedAt||''};
    for(const [key,record] of metadataValues){text(record.value,values[key]);record.pair.hidden=values[key]==='';}
    text(error,entry.error||'');error.hidden=!entry.error;
    checks.update(entry.assertions||[]);checksSection.hidden=!entry.assertions?.length;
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
  toolbar.append(counts,cases,filter);
  const scroll=node('div','relation-results-scroll'),table=node('table','run-table'),head=node('thead'),labels=node('tr'),body=node('tbody');
  for(const title of ['ケース','回','ステップ','処理','結果','時間','詳細']){
    const th=node('th','',title);th.scope='col';labels.append(th);
  }
  table.append(head,body);head.append(labels);scroll.append(table);
  const empty=node('p','relation-result-empty'),error=node('p','error relation-result-error');
  element.append(toolbar,scroll,empty,error);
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
    const record={key,row,cells,open,checksRow,checksCell,checks,entry:null};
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
    text(cases,summary?.cases?.total?`ケース ${summary.cases.passed}/${summary.cases.total} 合格`:'');
  }
  function applyFilter() {
    filter.setAttribute('aria-pressed',String(onlyFailures));
    let visible=0;
    for(const record of records.values()){
      const hide=onlyFailures&&!relationEntryFailed(record.entry);
      record.row.hidden=hide;record.checksRow.hidden=hide||!record.entry.assertions?.length;
      if(!hide)visible++;
    }
    empty.hidden=!run||visible>0||Boolean(run.error);
    text(empty,onlyFailures?'表示する失敗はありません':run?.status==='running'?'実行中':'実行された処理はありません');
    scroll.hidden=!visible;toolbar.hidden=!run;
  }
  function update(nextRun) {
    if(disposed)return;
    const nextKey=nextRun?(nextRun.id||nextRun.startedAt||nextRun.relationId||'run'):null;
    if(nextKey!==runKey){
      records.clear();body.replaceChildren();onlyFailures=false;
      // A modal may continue showing the previous run, but must not be rebound
      // to a new execution that happens to reuse the same step identifiers.
      activeDetail=null;runKey=nextKey;
    }
    run=nextRun;
    element.dataset.runStatus=run?.status||'idle';
    const entries=relationDisplayEntries(run),hasCases=Boolean(run?.cases?.length||entries.some(entry=>entry.caseId));
    element.dataset.hasCases=String(hasCases);
    labels.firstChild.hidden=!hasCases;
    const seen=new Set();let previous=null;
    for(const [index,entry] of entries.entries()){
      const key=entryKey(entry,index);seen.add(key);
      let record=records.get(key);
      if(!record){record=createRecord(key);records.set(key,record);}
      record.entry=entry;record.row.className=entry.status||'';
      record.row.dataset.stepId=entry.stepId||'';record.row.dataset.entryKey=key;
      record.row.dataset.resultStatus=entry.status||'';
      record.cells[0].hidden=!hasCases;record.checksCell.colSpan=hasCases?7:6;
      const values=[entry.caseName||'',entry.round??1,entry.type==='case'?'—':entry.stepPath||index+1,null,
        (entry.httpStatus!==undefined?entry.httpStatus+' · ':'')+relationStatusLabel(entry.status),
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
