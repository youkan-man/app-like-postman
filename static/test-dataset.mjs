/** Editable test cases. Values stay as text and use the same variable syntax as requests. */
import {clone,uid} from './core.mjs';
import {checkName} from './runtime.mjs';

export function parseDatasetCsv(text) {
  const input=String(text).replace(/^\uFEFF/,''),records=[];
  let row=[],value='',quoted=false,closed=false,atStart=true;
  const cell=()=>{row.push(value);value='';closed=false;atStart=true;};
  const line=()=>{cell();records.push(row);row=[];};
  for(let at=0;at<input.length;at++){
    const char=input[at];
    if(quoted){
      if(char==='"'){if(input[at+1]==='"'){value+='"';at++;}else{quoted=false;closed=true;}}
      else value+=char;
      continue;
    }
    if(char===','||char==='\n'||char==='\r'){
      if(char===',')cell();else{line();if(char==='\r'&&input[at+1]==='\n')at++;}
    }else if(char==='"'&&atStart&&!closed){quoted=true;atStart=false;}
    else {if(closed||char==='"')throw new Error('CSVの引用符を確認してください。');value+=char;atStart=false;}
  }
  if(quoted)throw new Error('CSVの引用符が閉じられていません。');
  if(value!==''||row.length||closed)line();
  if(!records.length)throw new Error('CSVの先頭行に変数名を入力してください。');
  const columns=records.shift().map(name=>checkName(name));
  if(new Set(columns).size!==columns.length)throw new Error('CSVの変数名が重複しています。');
  const rows=records.map((cells,index)=>{
    if(cells.length!==columns.length)throw new Error(`CSVの${index+2}行目は列数が一致しません。`);
    return {id:uid(),name:`ケース ${index+1}`,enabled:true,values:Object.fromEntries(columns.map((name,at)=>[name,cells[at]]))};
  });
  if(!rows.length)throw new Error('CSVに試験データを1行以上入力してください。');
  return {enabled:true,columns,rows};
}

export function datasetCsv(dataset) {
  const escape=value=>/[",\r\n]/.test(String(value))?'"'+String(value).replaceAll('"','""')+'"':String(value);
  return [dataset.columns,...dataset.rows.map(row=>dataset.columns.map(key=>row.values[key]??''))].map(row=>row.map(escape).join(',')).join('\r\n')+'\r\n';
}

export function openTestDataset({dataset,onSave,api}) {
  const {element:el,button:btn,input,showModal,closeModal,openItemMenu,toast}=api;
  let draft=clone(dataset||{enabled:false,columns:[],rows:[]});
  const root=el('div','test-dataset'),toolbar=el('div','test-dataset-tools'),tableHost=el('div','test-dataset-table-wrap');
  const enabled=el('input');enabled.type='checkbox';enabled.checked=draft.enabled;enabled.setAttribute('aria-label','試験データを使用');enabled.onchange=()=>draft.enabled=enabled.checked;
  const toggle=el('label','settings-line');toggle.append(enabled,'試験データを使用');
  let columnName='';const column=input('','追加する変数名',value=>columnName=value);
  const addColumn=()=>{
    try{
      const name=checkName(columnName);
      if(draft.columns.includes(name))throw new Error('同じ変数名が既にあります。');
      draft.columns.push(name);for(const row of draft.rows)Object.defineProperty(row.values,name,{value:'',enumerable:true,writable:true,configurable:true});
      columnName='';column.value='';paint();
    }catch(error){toast(error.message);}
  };
  column.onkeydown=event=>{if(event.key==='Enter'){event.preventDefault();addColumn();}};
  const file=el('input');file.type='file';file.accept='.csv,text/csv';file.hidden=true;file.setAttribute('aria-label','試験データCSV');
  file.onchange=async()=>{
    const selected=file.files?.[0];if(!selected)return;
    try{
      const imported=parseDatasetCsv(await selected.text());
      // A file adds cases; it never silently discards a table being edited.
      for(const name of imported.columns)if(!draft.columns.includes(name)){draft.columns.push(name);for(const row of draft.rows)Object.defineProperty(row.values,name,{value:'',enumerable:true,writable:true,configurable:true});}
      for(const row of imported.rows){for(const name of draft.columns)if(!Object.hasOwn(row.values,name))Object.defineProperty(row.values,name,{value:'',enumerable:true,writable:true,configurable:true});draft.rows.push(row);}
      draft.enabled=true;enabled.checked=true;paint();
    }catch(error){toast(error.message);}finally{file.value='';}
  };
  const addRow=()=>{draft.rows.push({id:uid(),name:`ケース ${draft.rows.length+1}`,enabled:true,values:Object.fromEntries(draft.columns.map(name=>[name,'']))});paint();tableHost.querySelector('tbody tr:last-child input[type=text]')?.focus();};
  toolbar.append(toggle,column,btn('列を追加',addColumn,'button'),btn('行を追加',addRow,'button'),btn('CSVを追加',()=>file.click(),'button'));
  const download=btn('CSV保存',()=>{
    const url=URL.createObjectURL(new Blob(['\uFEFF'+datasetCsv(draft)],{type:'text/csv;charset=utf-8'})),link=el('a');link.href=url;link.download='test-cases.csv';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  },'button');toolbar.append(download);root.append(toolbar,tableHost,file);
  function paint(){
    tableHost.replaceChildren();download.disabled=!draft.columns.length;
    if(!draft.columns.length){tableHost.append(el('p','test-dataset-empty','変数名を追加してください'));return;}
    const table=el('table','test-dataset-table'),head=el('thead'),header=el('tr'),body=el('tbody');
    for(const label of ['使用','ケース名'])header.append(el('th','',label));
    draft.columns.forEach((name,index)=>{
      const cell=el('th'),control=input(name,`列 ${index+1} の変数名`,()=>{});control.oninput=null;
      control.onchange=()=>{
        try{
          const next=checkName(control.value);if(next!==name&&draft.columns.includes(next))throw new Error('同じ変数名が既にあります。');
          draft.columns[index]=next;for(const row of draft.rows)if(next!==name){Object.defineProperty(row.values,next,{value:row.values[name]??'',enumerable:true,writable:true,configurable:true});delete row.values[name];}paint();
        }catch(error){control.value=name;toast(error.message);}
      };
      const more=btn('⋯',event=>openItemMenu(event.currentTarget,[{label:'列を削除',danger:true,run:()=>{draft.columns.splice(index,1);for(const row of draft.rows)delete row.values[name];paint();}}]),'icon-button');more.setAttribute('aria-label',`${name}列の操作`);
      const holder=el('div');holder.append(control,more);cell.append(holder);header.append(cell);
    });header.append(el('th','', ''));head.append(header);table.append(head,body);
    draft.rows.forEach((row,index)=>{
      const tr=el('tr');tr.dataset.caseId=row.id;
      const active=el('input');active.type='checkbox';active.checked=row.enabled!==false;active.setAttribute('aria-label',`行 ${index+1} を使用`);active.onchange=()=>row.enabled=active.checked;
      const activeCell=el('td');activeCell.append(active);tr.append(activeCell);
      const name=el('td');name.append(input(row.name,`行 ${index+1} のケース名`,value=>row.name=value));tr.append(name);
      for(const key of draft.columns){const cell=el('td');cell.append(input(row.values[key]??'',`行 ${index+1} の ${key}`,value=>Object.defineProperty(row.values,key,{value,enumerable:true,writable:true,configurable:true})));tr.append(cell);}
      const menu=btn('⋯',event=>openItemMenu(event.currentTarget,[
        {label:'複製',run:()=>{draft.rows.splice(index+1,0,{...clone(row),id:uid(),name:row.name+' copy'});paint();}},
        {label:'上へ',disabled:index===0,run:()=>{draft.rows.splice(index-1,0,...draft.rows.splice(index,1));paint();}},
        {label:'下へ',disabled:index===draft.rows.length-1,run:()=>{draft.rows.splice(index+1,0,...draft.rows.splice(index,1));paint();}},
        {label:'削除',danger:true,run:()=>{draft.rows.splice(index,1);paint();}}
      ]),'icon-button');menu.setAttribute('aria-label',`行 ${index+1} の操作`);const actions=el('td');actions.append(menu);tr.append(actions);body.append(tr);
    });
    tableHost.append(table);
  }
  paint();showModal('試験データ',root,()=>{
    if(draft.enabled&&(!draft.columns.length||!draft.rows.some(row=>row.enabled!==false)))throw new Error('変数名と有効なデータ行を1件以上設定してください。');
    onSave(clone(draft));closeModal();
  },'保存','test-dataset');
}
