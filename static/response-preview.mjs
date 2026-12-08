/** An opaque HTML preview with a narrowly scoped, nonce-authorized scroll bridge. */

// This function is serialized into the iframe before any response markup. It
// never evaluates response text and exposes only finite wheel deltas to parent.
function previewScrollBridge(channel,body) {
  'use strict';
  const view=window,doc=document,parentWindow=view.parent;
  // Named forms/controls can shadow document and element instance properties.
  // Capture browser methods/getters before any response nodes are installed.
  const elementPrototype=view.Element.prototype,nodePrototype=view.Node.prototype,documentPrototype=view.Document.prototype;
  const getter=(prototype,key)=>Object.getOwnPropertyDescriptor(prototype,key).get;
  const documentGetters=Object.fromEntries(['documentElement','head','body'].map(key=>[key,getter(documentPrototype,key)]));
  const elementGetters=Object.fromEntries(['scrollTop','scrollLeft','scrollWidth','scrollHeight','clientWidth','clientHeight','attributes','localName'].map(key=>[key,getter(elementPrototype,key)]));
  const parentElement=getter(nodePrototype,'parentElement'),childNodes=getter(nodePrototype,'childNodes');
  const elementFromPoint=documentPrototype.elementFromPoint.bind(doc),queryAll=documentPrototype.querySelectorAll;
  const getAttribute=elementPrototype.getAttribute,hasAttribute=elementPrototype.hasAttribute,setAttribute=elementPrototype.setAttribute,removeAttribute=elementPrototype.removeAttribute;
  const hasAttributeNS=elementPrototype.hasAttributeNS,removeAttributeNS=elementPrototype.removeAttributeNS;
  const closest=elementPrototype.closest,remove=elementPrototype.remove,scrollBy=elementPrototype.scrollBy;
  const appendChild=nodePrototype.appendChild,replaceChildren=elementPrototype.replaceChildren;
  const documentRoot=doc.documentElement,documentHead=doc.head,documentBody=doc.body,documentScroller=doc.scrollingElement;
  const styleOf=view.getComputedStyle.bind(view),scheduleFrame=view.requestAnimationFrame.bind(view);
  const Parser=view.DOMParser,Observer=view.ResizeObserver,ElementType=view.Element;
  const read=(node,key)=>elementGetters[key].call(node);
  let pointer=null,queued=false;
  const finite=value=>typeof value==='number'&&Number.isFinite(value);
  function candidates(){
    const x=Math.max(0,Math.min(view.innerWidth-1,pointer?.x??view.innerWidth/2));
    const y=Math.max(0,Math.min(view.innerHeight-1,pointer?.y??view.innerHeight/2));
    const result=[];
    for(let node=elementFromPoint(x,y);node;node=parentElement.call(node))result.push(node);
    if(documentScroller&&!result.includes(documentScroller))result.push(documentScroller);
    return result;
  }
  function target(axis,direction){
    for(const node of candidates()){
      const style=styleOf(node),overflow=axis==='x'?style.overflowX:style.overflowY;
      if(node===documentScroller?/^(hidden|clip)$/.test(overflow):!/^(auto|scroll|overlay)$/.test(overflow))continue;
      const offset=read(node,axis==='x'?'scrollLeft':'scrollTop');
      const range=read(node,axis==='x'?'scrollWidth':'scrollHeight')-read(node,axis==='x'?'clientWidth':'clientHeight');
      if(range>1&&(direction<0?offset>0:offset<range-1))return node;
    }
    return null;
  }
  function report(){
    queued=false;
    parentWindow.postMessage({channel,type:'preview-scroll-state',
      left:Boolean(target('x',-1)),right:Boolean(target('x',1)),
      up:Boolean(target('y',-1)),down:Boolean(target('y',1))},'*');
  }
  function schedule(){if(!queued){queued=true;scheduleFrame(report);}}
  function remember(event){pointer={x:event.clientX,y:event.clientY};schedule();}
  function amount(value,mode,node,axis){
    const scale=mode===1?(parseFloat(styleOf(node).lineHeight)||16):mode===2?read(node,axis==='x'?'clientWidth':'clientHeight'):1;
    return Math.max(-1000000,Math.min(1000000,value*scale));
  }
  view.addEventListener('message',event=>{
    if(event.source!==parentWindow)return;
    const data=event.data;
    if(!data||data.channel!==channel||data.type!=='preview-wheel'||!finite(data.x)||!finite(data.y)||![0,1,2].includes(data.mode))return;
    const horizontal=data.x?target('x',data.x):null,vertical=data.y?target('y',data.y):null;
    if(horizontal&&horizontal===vertical)scrollBy.call(horizontal,{left:amount(data.x,data.mode,horizontal,'x'),top:amount(data.y,data.mode,vertical,'y'),behavior:'instant'});
    else{
      if(horizontal)scrollBy.call(horizontal,{left:amount(data.x,data.mode,horizontal,'x'),behavior:'instant'});
      if(vertical)scrollBy.call(vertical,{top:amount(data.y,data.mode,vertical,'y'),behavior:'instant'});
    }
    report();
  });
  doc.addEventListener('pointermove',remember,{passive:true});
  doc.addEventListener('wheel',remember,{passive:true});
  doc.addEventListener('scroll',schedule,{capture:true,passive:true});
  view.addEventListener('resize',schedule);
  view.addEventListener('load',schedule);
  // Granting our bridge scripts must not let response markup navigate to a new
  // document and lose this CSP. Parse only inside the already restricted frame,
  // remove active scripts/refresh/base nodes, and suppress link activation.
  const preventNavigation=event=>{
    const origin=event.target instanceof ElementType?event.target:event.target?parentElement.call(event.target):null;
    if(origin&&closest.call(origin,'a,area'))event.preventDefault();
  };
  doc.addEventListener('click',preventNavigation,true);
  doc.addEventListener('auxclick',preventNavigation,true);
  doc.addEventListener('submit',event=>event.preventDefault(),true);
  const parsed=new Parser().parseFromString(body,'text/html');
  for(const node of queryAll.call(parsed,'script,base,meta[http-equiv]')){
    if(read(node,'localName')!=='meta'||String(getAttribute.call(node,'http-equiv')).trim().toLowerCase()==='refresh')remove.call(node);
  }
  // Context-menu navigation is a browser action, not a cancellable click.
  // Even '#' inherits the embedding page's URL in srcdoc. Remove destinations
  // entirely before yielding to user input; retain basic rendered link styling.
  const links=[...queryAll.call(parsed,'a,area')].filter(link=>hasAttribute.call(link,'href')||hasAttributeNS.call(link,'http://www.w3.org/1999/xlink','href'));
  for(const link of links)for(const name of ['target','download','ping'])removeAttribute.call(link,name);
  for(const animation of queryAll.call(parsed,'animate,set'))if(/(?:^|:)href$/i.test(getAttribute.call(animation,'attributeName')||''))remove.call(animation);
  const parsedRoot=documentGetters.documentElement.call(parsed),parsedHead=documentGetters.head.call(parsed),parsedBody=documentGetters.body.call(parsed);
  for(const [source,destination]of [[parsedRoot,documentRoot],[parsedBody,documentBody]]){
    for(const attribute of read(source,'attributes'))if(!/^on/i.test(attribute.name))setAttribute.call(destination,attribute.name,attribute.value);
  }
  for(const child of [...childNodes.call(parsedHead)])appendChild.call(documentHead,child);
  replaceChildren.call(documentBody);
  for(const child of [...childNodes.call(parsedBody)])appendChild.call(documentBody,child);
  for(const link of links){
    const properties=['color','text-decoration-line','text-decoration-color','text-decoration-style','text-decoration-thickness','cursor'];
    const before=styleOf(link),appearance=properties.map(name=>[name,before.getPropertyValue(name)]);
    removeAttribute.call(link,'href');removeAttributeNS.call(link,'http://www.w3.org/1999/xlink','href');
    const after=styleOf(link);
    for(const [name,value]of appearance)if(after.getPropertyValue(name)!==value)link.style.setProperty(name,value,'important');
  }
  if(typeof Observer==='function')new Observer(schedule).observe(documentRoot);
  schedule();
}

function randomToken(){
  return Array.from(crypto.getRandomValues(new Uint8Array(24)),value=>value.toString(16).padStart(2,'0')).join('');
}

function canScroll(node,x,y){
  const style=getComputedStyle(node);
  const movable=(axis,value)=>{
    if(!value||!/^(auto|scroll|overlay)$/.test(axis==='x'?style.overflowX:style.overflowY))return false;
    const offset=axis==='x'?node.scrollLeft:node.scrollTop;
    const range=axis==='x'?node.scrollWidth-node.clientWidth:node.scrollHeight-node.clientHeight;
    return range>1&&(value<0?offset>0:offset<range-1);
  };
  return movable('x',x)||movable('y',y);
}

export function createResponsePreview(body,{surface}={}) {
  const frame=document.createElement('iframe'),nonce=randomToken(),channel=randomToken();
  frame.className='preview-frame';frame.title='Response preview';frame.referrerPolicy='no-referrer';
  // Scripts from the response remain denied. Only our generated bridge carries
  // this unpredictable nonce; the document retains an opaque, sandboxed origin.
  frame.setAttribute('sandbox','allow-scripts');
  const policy=`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'`;
  // Response HTML is a data argument, never part of the executable source or
  // active parent document. Escaping every '<' also prevents script termination.
  const source=JSON.stringify(String(body??'')).replace(/</g,'\\u003c');
  const bridge=`(${previewScrollBridge.toString()})(${JSON.stringify(channel)},${source});`.replace(/<\/script/gi,'<\\/script');
  frame.srcdoc=`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"></head><body><script nonce="${nonce}">${bridge}</script></body></html>`;
  let state=null,mounted=false,disposed=false;
  function receive(event){
    if(event.source!==frame.contentWindow||event.origin!=='null')return;
    const data=event.data;
    if(!data||data.channel!==channel||data.type!=='preview-scroll-state'||!['left','right','up','down'].every(key=>typeof data[key]==='boolean'))return;
    state=data;
  }
  function wheel(event){
    if(disposed||!state||!frame.isConnected||!frame.getClientRects().length||event.defaultPrevented||!event.cancelable||event.ctrlKey||event.metaKey)return;
    const origin=event.target instanceof Element?event.target:event.target?.parentElement;
    if(!origin||!surface.contains(origin)||origin.closest('input,textarea,select,[role=listbox],[role=menu]'))return;
    let x=event.deltaX,y=event.deltaY;if(event.shiftKey&&!x){x=y;y=0;}
    if(!Number.isFinite(x)||!Number.isFinite(y)||(!x&&!y))return;
    // A tab strip or short response pane owns its native scroll until its edge.
    for(let node=origin;node&&surface.contains(node);node=node.parentElement)if(canScroll(node,x,y))return;
    if(!(x&&(x<0?state.left:state.right))&&!(y&&(y<0?state.up:state.down)))return;
    frame.contentWindow.postMessage({channel,type:'preview-wheel',x,y,mode:event.deltaMode},'*');
    event.preventDefault();
  }
  const observer=new MutationObserver(records=>{
    // Observe same-task append/remove as well as ordinary later navigation.
    if(!mounted)mounted=records.some(record=>[...record.addedNodes].some(node=>node===frame||node.contains?.(frame)));
    if(frame.isConnected)mounted=true;
    else if(mounted)dispose();
  });
  function dispose(){
    if(disposed)return;disposed=true;
    window.removeEventListener('message',receive);surface?.removeEventListener('wheel',wheel);observer.disconnect();
  }
  window.addEventListener('message',receive);
  surface?.addEventListener('wheel',wheel,{passive:false});
  observer.observe(document.documentElement,{subtree:true,childList:true});
  queueMicrotask(()=>{if(frame.isConnected)mounted=true;});
  frame.disposePreview=dispose;
  return frame;
}
