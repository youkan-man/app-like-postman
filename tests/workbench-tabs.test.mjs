import test from 'node:test';
import assert from 'node:assert/strict';
import {bindTabStrip} from '../static/workbench.mjs';

function mockStyles(t){
  const previous=Object.getOwnPropertyDescriptor(globalThis,'getComputedStyle');
  Object.defineProperty(globalThis,'getComputedStyle',{value:tab=>({visibility:tab.visibility}),configurable:true,writable:true});
  t.after(()=>{if(previous)Object.defineProperty(globalThis,'getComputedStyle',previous);else delete globalThis.getComputedStyle;});
}

function strip(definitions,{vertical=false}={}) {
  let keydown,focused;
  const tabs=definitions.map((definition,index)=>({
    id:String(index),hidden:false,disabled:false,visibility:'visible',rendered:true,blockedAncestor:false,clicks:0,tabIndex:index===0?0:-1,selected:index===0,...definition,
    getAttribute(name){return name==='aria-disabled'?this.ariaDisabled||null:null;},
    closest(selector){return selector==='[role="tab"]'?this:this.blockedAncestor?{}:null;},
    getClientRects(){return this.rendered?[{}]:[];},
    click(){this.clicks++;for(const tab of tabs){tab.selected=tab===this;tab.tabIndex=tab===this?0:-1;}},
    focus(){focused=this;},
    scrollIntoView(options){this.scroll=options;}
  }));
  const root={addEventListener:(name,listener)=>{assert.equal(name,'keydown');keydown=listener;},querySelectorAll:()=>tabs,getAttribute:()=>vertical?'vertical':null};
  bindTabStrip(root,'[role="tab"]');
  return {tabs,get focused(){return focused;},press(tab,key){let prevented=false;keydown({target:{closest:()=>tab},key,preventDefault(){prevented=true;}});return prevented;}};
}

test('horizontal tab navigation excludes hidden and disabled controls and keeps click-owned selection',t=>{
  mockStyles(t);
  const control=strip([{}, {hidden:true}, {disabled:true}, {ariaDisabled:'true'}, {rendered:false}, {visibility:'hidden'}, {blockedAncestor:true}, {}, {hidden:true}]),[first,,,,,,,last]=control.tabs;
  for(const [from,key,to]of [[first,'End',last],[last,'Home',first],[first,'ArrowLeft',last],[last,'ArrowRight',first],[first,'ArrowRight',last]]){
    assert.equal(control.press(from,key),true);assert.equal(control.focused,to);assert.equal(to.selected,true);assert.deepEqual(to.scroll,{block:'nearest',inline:'nearest'});assert.equal(control.tabs.filter(tab=>tab.tabIndex===0).length,1);
  }
  assert.equal(control.tabs.filter(tab=>tab!==first&&tab!==last).reduce((sum,tab)=>sum+tab.clicks,0),0);
});

test('vertical navigation uses the currently enabled visible tabs after their state changes',t=>{
  mockStyles(t);
  const control=strip([{}, {hidden:true}, {}, {disabled:true}],{vertical:true}),[first,conditional,last]=control.tabs;
  assert.equal(control.press(first,'ArrowDown'),true);assert.equal(control.focused,last);
  assert.equal(control.press(first,'ArrowUp'),true);assert.equal(control.focused,last);
  conditional.hidden=false;
  assert.equal(control.press(first,'ArrowDown'),true);assert.equal(control.focused,conditional);
  assert.equal(control.press(conditional,'End'),true);assert.equal(control.focused,last);
  assert.equal(control.press(last,'Home'),true);assert.equal(control.focused,first);
  assert.equal(control.press(first,'ArrowRight'),false);assert.equal(control.focused,first);
});

test('keyboard events from unavailable tabs and strips without a navigable tab are ignored',t=>{
  mockStyles(t);
  const control=strip([{hidden:true},{disabled:true}]);
  assert.equal(control.press(control.tabs[0],'End'),false);assert.equal(control.press(control.tabs[1],'ArrowLeft'),false);assert.equal(control.focused,undefined);
});
