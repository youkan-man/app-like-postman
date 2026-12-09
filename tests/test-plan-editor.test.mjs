import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequestPolicyEditor} from '../static/test-plan-editor.mjs';
import {newRequestPolicy,validateRequestPolicy} from '../static/relations.mjs';

// Exercise the public editor controls without coupling these regressions to
// layout, CSS, or the application's modal implementation.
function policyEditor(step){
  let changes=0;
  const element=(tag,className='',textContent='')=>({
    tag,className,textContent,children:[],attributes:{},
    append(...children){this.children.push(...children);},
    replaceChildren(...children){this.children=children;},
    setAttribute(name,value){this.attributes[name]=value;}
  });
  const api={
    element,
    input(value,label,edit,type='text'){
      const control=element('input');Object.assign(control,{value,type,edit});
      control.setAttribute('aria-label',label);return control;
    },
    select(options,value,edit){return Object.assign(element('select'),{options,value,edit});},
    field(label,control){const field=element('label','',label);field.append(control);return field;}
  };
  const root=createRequestPolicyEditor({step,label:'1',api,onChange:()=>changes++});
  const descendants=node=>[node,...(node.children||[]).flatMap(child=>typeof child==='object'?descendants(child):[])];
  return {
    get changes(){return changes;},
    control(label){
      const control=descendants(root).find(node=>node.attributes?.['aria-label']===`ステップ 1 の${label}`);
      assert.ok(control,`Missing policy control: ${label}`);return control;
    }
  };
}

function importedPoll(gate){
  const requestPolicy=newRequestPolicy('poll');delete requestPolicy.condition;
  return {expectedStatus:'',assertions:[],...gate,requestPolicy};
}

const completionGates=[
  {expectedStatus:'201'},
  {assertions:[{enabled:true,source:'response',path:'/body/state',operator:'eq',value:'ready',valueType:'text'}]}
];

test('viewing an imported expected-status or assertion-only poll does not invent an active condition or change the saved step',()=>{
  for(const gate of completionGates){
    const step=importedPoll(gate),before=structuredClone(step);
    assert.equal(validateRequestPolicy(step.requestPolicy,step),true);
    const editor=policyEditor(step);
    assert.equal(editor.control('完了条件を使用').checked,false);
    assert.deepEqual(step,before);
    assert.equal(editor.changes,0);
  }
});

test('editing a polling interval preserves the imported completion gate without enabling an extra status condition',()=>{
  for(const gate of completionGates){
    const step=importedPoll(gate),editor=policyEditor(step);
    editor.control('試行間隔 ms').edit('1250');
    assert.equal(step.requestPolicy.delayMs,1250);
    assert.equal(step.requestPolicy.mode,'poll');
    assert.equal(step.requestPolicy.condition.enabled,false);
    assert.deepEqual(step.assertions,gate.assertions||[]);
    assert.equal(step.expectedStatus,gate.expectedStatus||'');
    assert.equal(validateRequestPolicy(step.requestPolicy,step),true);
    assert.equal(editor.changes,1);
  }
});

test('explicitly toggling an extra poll condition saves the requested enabled and disabled states',()=>{
  const step=importedPoll({expectedStatus:'201'}),editor=policyEditor(step);
  const checkbox=editor.control('完了条件を使用');
  checkbox.checked=true;checkbox.onchange();
  assert.equal(step.requestPolicy.condition.enabled,true);
  editor.control('完了条件の比較値').edit('201');
  assert.equal(step.requestPolicy.condition.value,'201');
  checkbox.checked=false;checkbox.onchange();
  assert.equal(step.requestPolicy.condition.enabled,false);
  assert.equal(step.requestPolicy.condition.value,'201');
  assert.equal(validateRequestPolicy(step.requestPolicy,step),true);
  assert.equal(editor.changes,3);
});

test('deliberately selecting poll initializes an enabled default condition when no saved condition exists',()=>{
  for(const requestPolicy of [undefined,{...newRequestPolicy('retry'),condition:undefined}]){
    const step={expectedStatus:'',assertions:[],...(requestPolicy?{requestPolicy}:{})};
    const editor=policyEditor(step);
    editor.control('再試行・完了待ち').edit('poll');
    assert.equal(step.requestPolicy.mode,'poll');
    assert.deepEqual(step.requestPolicy.condition,newRequestPolicy('poll').condition);
    assert.equal(editor.control('完了条件を使用').checked,true);
    assert.equal(validateRequestPolicy(step.requestPolicy,step),true);
    assert.equal(editor.changes,1);
  }
});
