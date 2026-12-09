/** Test authoring reuses saved requests, relation steps and CSV cases. */
import {clone,walkItems,findItem,isRelationRequest} from './core.mjs';
import {newStep,newRequestPolicy,OPERATORS} from './relations.mjs';
import {newRelationRequest} from './relation-requests.mjs';
import {createTestPlan,normalizeTestPlan} from './test-plan.mjs';

export function testRequestChoices(workspace){
  const choices=[];
  for(const collection of workspace.collections||[])walkItems(collection.item,(item,parents)=>{
    if(!item.request)return;
    choices.push({key:`${collection._mpId}:${item._mpId}`,reference:{collectionId:collection._mpId,itemId:item._mpId},
      name:item.name,path:[collection.info.name,...parents.map(value=>value.name),item.name].join(' / '),
      kind:isRelationRequest(item.request)?'リレーション':item.request.method||'HTTP'});
  });
  for(const tab of workspace.tabs||[]){
    if(findItem((workspace.collections||[]).find(value=>value._mpId===tab.collectionId),tab.itemId)?.item.request)continue;
    choices.push({key:'draft:'+tab.id,reference:{draftId:tab.id},name:tab.name,path:'下書き / '+tab.name,kind:isRelationRequest(tab.request)?'リレーション':tab.request.method||'HTTP'});
  }
  return choices;
}

export function openTestCreation({workspace,api,context={},selectedKeys,onCreate}){
  const {element:el,button:btn,input,field,showModal,closeModal}=api,initial=workspace();
  const collection=initial.collections.find(value=>value._mpId===context.collectionId),parent=context.parentId?findItem(collection,context.parentId)?.item:collection;
  const choices=testRequestChoices(initial),byKey=new Map(choices.map(value=>[value.key,value]));
  const inFolder=new Set();if(parent)walkItems(parent.item,item=>{if(item.request)inFolder.add(collection._mpId+':'+item._mpId);});
  let selected=(selectedKeys||choices.filter(value=>inFolder.has(value.key)).map(value=>value.key)).filter(key=>byKey.has(key));
  selected=[...new Set(selected)];let name=(parent?.name||collection?.info.name||'API')+' の一括試験',query='';
  const root=el('div','test-builder'),available=el('div','test-builder-choices'),ordered=el('div','test-builder-order');
  const nameInput=input(name,'試験名',value=>name=value);
  const search=input('','試験に追加するAPIを検索',value=>{query=value.toLocaleLowerCase();paintAvailable();});search.type='search';search.placeholder='名前・フォルダーで検索';
  root.append(field('試験名',nameInput),el('p','test-plan-help','対象を選び、実行する順番を設定してください。作成後に検証・変数の抽出・CSVデータを追加できます。'));
  const columns=el('div','test-builder-columns'),left=el('section'),right=el('section'),count=el('h3');
  left.append(el('h3','','対象API・リレーション'),search);
  const bulk=el('div','test-plan-actions');bulk.append(btn('表示中を追加',()=>{for(const value of filtered())if(!selected.includes(value.key))selected.push(value.key);paint();},'button'),btn('選択を解除',()=>{selected=[];paint();},'button'));
  left.append(bulk,available);right.append(count,ordered);columns.append(left,right);root.append(columns);
  function filtered(){return choices.filter(value=>(value.path+' '+value.kind).toLocaleLowerCase().includes(query));}
  function paintAvailable(){
    available.replaceChildren();
    for(const choice of filtered()){
      const row=el('label','test-plan-choice'),check=el('input');check.type='checkbox';check.checked=selected.includes(choice.key);check.setAttribute('aria-label',choice.path+' を試験に追加');
      check.onchange=()=>{selected=check.checked?[...selected,choice.key]:selected.filter(key=>key!==choice.key);paintOrder();};
      const text=el('span','test-plan-choice-text');text.append(el('strong','',choice.name),el('small','',choice.kind+' · '+choice.path));row.append(check,text);available.append(row);
    }
    if(!available.children.length)available.append(el('p','test-plan-help',choices.length?'一致する対象がありません。':'先にHTTPリクエストまたはリレーションを作成してください。'));
  }
  function paintOrder(){
    count.textContent='実行順 · '+selected.length+'件';ordered.replaceChildren();
    selected.forEach((key,index)=>{
      const choice=byKey.get(key),row=el('div','test-builder-selected'),text=el('div','test-plan-choice-text');text.append(el('strong','',`${index+1}. ${choice.name}`),el('small','',choice.path));
      const move=delta=>{const next=index+delta;if(next<0||next>=selected.length)return;selected.splice(next,0,...selected.splice(index,1));paintOrder();ordered.querySelectorAll('.test-builder-selected')[next]?.querySelector(delta<0?'button':'button:nth-of-type(2)')?.focus();};
      const up=btn('↑',()=>move(-1),'icon-button'),down=btn('↓',()=>move(1),'icon-button'),remove=btn('×',()=>{selected=selected.filter(value=>value!==key);paint();},'icon-button');
      up.disabled=index===0;down.disabled=index===selected.length-1;up.setAttribute('aria-label',choice.name+' を上へ');down.setAttribute('aria-label',choice.name+' を下へ');remove.setAttribute('aria-label',choice.name+' を試験から除外');row.append(text,up,down,remove);ordered.append(row);
    });
    if(!selected.length)ordered.append(el('p','test-plan-help','実行する対象を選択してください。'));
  }
  function paint(){paintAvailable();paintOrder();}
  paint();showModal('一括試験を作成',root,()=>{
    if(workspace()!==initial)throw new Error('ワークスペースが変更されています。作成画面を開き直してください。');
    if(!name.trim())throw new Error('試験名を入力してください。');
    if(!selected.length)throw new Error('試験する対象を1件以上選択してください。');
    const current=new Map(testRequestChoices(initial).map(value=>[value.key,value]));
    if(selected.some(key=>!current.has(key)))throw new Error('選択した対象が削除されています。作成画面を開き直してください。');
    const request=newRelationRequest(name.trim(),{stopOnError:false,steps:selected.map(key=>newStep(current.get(key).reference)),testPlan:{enabled:true,environmentIds:[''],caseIds:null}});
    onCreate({name:name.trim(),request,context});closeModal();
  },'作成','test-builder');
}

export function openTestPlan({relation,workspace,api,onSave}){
  const {element:el,button:btn,showModal,closeModal}=api,initial=workspace(),draft=normalizeTestPlan(relation.testPlan);
  const root=el('div','test-plan-editor'),enabled=el('input'),toggle=el('label','settings-line');enabled.type='checkbox';enabled.checked=draft.enabled;enabled.setAttribute('aria-label','実行計画を使用');toggle.append(enabled,'環境・データ行ごとに独立して試験する');
  const controls=el('div','test-plan-controls'),preview=el('div','test-plan-preview');preview.setAttribute('aria-live','polite');
  root.append(toggle,el('p','test-plan-help','同じケース内では変数を次のステップへ引き継ぎます。別のケース・環境には引き継がず、開始時の値から実行します。'),controls,preview);
  const environments=el('section'),cases=el('section');environments.append(el('h3','','使用する環境'));cases.append(el('h3','','使用する試験データ'));controls.append(environments,cases);
  const current=initial.environments.find(value=>value.id===initial.environmentId),envChoices=[{id:'',name:'選択中の環境（'+(current?.name||'環境なし')+'）'},...initial.environments];
  for(const id of draft.environmentIds)if(id&&!envChoices.some(value=>value.id===id))envChoices.push({id,name:'削除された環境 · '+id});
  for(const environment of envChoices){
    const row=el('label','test-plan-choice'),check=el('input');check.type='checkbox';check.checked=draft.environmentIds.includes(environment.id);check.dataset.environmentId=environment.id;check.setAttribute('aria-label','試験環境 '+environment.name);
    check.onchange=()=>{draft.environmentIds=check.checked?[...draft.environmentIds,environment.id]:draft.environmentIds.filter(id=>id!==environment.id);paintPreview();};row.append(check,el('span','',environment.name));environments.append(row);
  }
  const rows=relation.dataset?.enabled?relation.dataset.rows:[],all=el('input'),allRow=el('label','test-plan-choice'),rowList=el('div','test-plan-case-choices');all.type='checkbox';all.checked=draft.caseIds===null;all.setAttribute('aria-label','有効なデータ行をすべて使用');allRow.append(all,'有効なデータ行をすべて使用');
  const caseChecks=[];
  if(rows.length){
    cases.append(allRow,rowList);
    rows.forEach((value,index)=>{
      const row=el('label','test-plan-choice'),check=el('input');check.type='checkbox';check.checked=value.enabled!==false&&(draft.caseIds===null||draft.caseIds.includes(value.id));check.disabled=all.checked||value.enabled===false;check.dataset.caseId=value.id;check.setAttribute('aria-label',`試験データ ${index+1}. ${value.name}`);
      check.onchange=()=>{draft.caseIds=caseChecks.filter(control=>control.checked&&!control.dataset.unavailable).map(control=>control.dataset.caseId);paintPreview();};if(value.enabled===false)check.dataset.unavailable='true';
      row.append(check,el('span','',`${index+1}. ${value.name}${value.enabled===false?'（無効）':''}`));rowList.append(row);caseChecks.push(check);
    });
    all.onchange=()=>{draft.caseIds=all.checked?null:caseChecks.filter(control=>control.checked&&!control.dataset.unavailable).map(control=>control.dataset.caseId);for(const check of caseChecks){check.disabled=all.checked||Boolean(check.dataset.unavailable);if(all.checked)check.checked=!check.dataset.unavailable;}paintPreview();};
  }else{cases.append(el('p','test-plan-help','CSVデータ未使用 · 既定ケースで実行します。試験データボタンからケースを追加できます。'));draft.caseIds=null;}
  enabled.onchange=()=>{draft.enabled=enabled.checked;paintPreview();};
  function paintPreview(){
    controls.inert=!draft.enabled;controls.classList.toggle('test-plan-disabled',!draft.enabled);preview.replaceChildren();
    if(!draft.enabled){preview.append(el('p','test-plan-help','通常のリレーションとして実行します。'));return;}
    try{
      const plan=createTestPlan({...clone(relation),testPlan:clone(draft)},{workspace:initial,currentEnvironmentId:initial.environmentId||''});
      preview.append(el('h3','',`${plan.units.length}ケース · ${plan.environmentIds.length}環境 × ${plan.caseIds.length}データ行 × ${relation.repeat}回`));
      const list=el('ol','test-plan-queue');for(const unit of plan.units.slice(0,50))list.append(el('li','',`${unit.environmentName} / ${unit.caseName} / ${unit.round}回目`));preview.append(list);
      if(plan.units.length>50)preview.append(el('p','test-plan-help',`先頭50件を表示 · 全${plan.units.length}件`));
    }catch(error){preview.append(el('p','test-plan-error',error.message));}
  }
  paintPreview();showModal('試験の実行計画',root,()=>{
    if(workspace()!==initial)throw new Error('ワークスペースが変更されています。実行計画を開き直してください。');
    const value=normalizeTestPlan(draft);
    if(value.enabled){
      if(!value.environmentIds.length)throw new Error('試験する環境を1つ以上選択してください。');
      if(value.caseIds?.length===0)throw new Error('試験するデータ行を1つ以上選択してください。');
      if(value.environmentIds.some(id=>id&&!initial.environments.some(env=>env.id===id)))throw new Error('削除された環境を選択から外してください。');
      if(value.caseIds?.some(id=>!rows.some(row=>row.id===id&&row.enabled!==false)))throw new Error('削除・無効化されたデータ行を選び直してください。');
    }
    onSave(value);closeModal();
  },'保存','test-plan');
}

export function createRequestPolicyEditor({step,label,api,onChange}){
  const {element:el,input,select,field}=api,root=el('details','request-policy'),summary=el('summary'),body=el('div','request-policy-body'),settings=el('div','request-policy-settings');
  const names={none:'なし',retry:'失敗時に再試行',poll:'条件を満たすまで待機'};
  const policy=step.requestPolicy?clone(step.requestPolicy):newRequestPolicy();
  const save=()=>{step.requestPolicy=clone(policy);summary.textContent='再試行・完了待ち · '+names[policy.mode];onChange();};
  const mode=select(Object.entries(names),policy.mode,value=>{policy.mode=value;if(value==='poll'&&!step.requestPolicy?.condition)policy.condition=newRequestPolicy('poll').condition;save();paint();});mode.setAttribute('aria-label','ステップ '+label+' の再試行・完了待ち');
  body.append(field('実行方法',mode),settings);root.append(summary,body);summary.textContent='再試行・完了待ち · '+names[policy.mode];
  function paint(){
    settings.replaceChildren();settings.hidden=policy.mode==='none';if(settings.hidden)return;
    settings.append(el('p','test-plan-help',policy.mode==='retry'?'送信エラー・期待HTTPステータス・検証の失敗時に、同じHTTPリクエストを再送します。':'HTTPリクエストを繰り返し、期待HTTP・検証・完了条件がすべて成立したら次へ進みます。'));
    const grid=el('div','request-policy-numbers');
    for(const [key,title,min,max] of [['maxAttempts','最大試行回数',1,100],['delayMs','試行間隔 ms',0,60000],['backoff','間隔の倍率',1,10],['maxDelayMs','最大間隔 ms',0,60000],['timeoutMs','全試行の制限時間 ms',1,600000]]){
      const control=input(policy[key],`ステップ ${label} の${title}`,value=>{policy[key]=Number(value);save();},'number');control.min=String(min);control.max=String(max);control.step=key==='backoff'?'0.1':'1';grid.append(field(title,control));
    }settings.append(grid);
    if(policy.mode==='poll'){
      policy.condition||=newRequestPolicy('none').condition;const condition=policy.condition,toggle=el('label','settings-line'),check=el('input'),fields=el('div','request-policy-condition');check.type='checkbox';check.checked=condition.enabled;check.setAttribute('aria-label','ステップ '+label+' の完了条件を使用');toggle.append(check,'完了条件を追加');fields.hidden=!check.checked;check.onchange=()=>{condition.enabled=check.checked;fields.hidden=!check.checked;save();};
      const source=select([['response','レスポンス'],['primary','一次変数'],['variables','変数'],['result','スクリプト結果']],condition.source,value=>{condition.source=value;save();});source.setAttribute('aria-label','ステップ '+label+' の完了条件の参照元');
      const op=select(OPERATORS,condition.operator,value=>{condition.operator=value;save();});op.setAttribute('aria-label','ステップ '+label+' の完了条件の比較');
      fields.append(field('参照元',source),field('値 / パス',input(condition.path,'ステップ '+label+' の完了条件のパス',value=>{condition.path=value;save();})),field('比較',op),field('比較値',input(condition.value,'ステップ '+label+' の完了条件の比較値',value=>{condition.value=value;save();})));
      settings.append(toggle,fields,el('p','test-plan-help','例: レスポンスの /body/state が ready と等しい。完了条件を使わない場合は、検証または期待HTTPを設定してください。'));
    }
  }
  paint();return root;
}
