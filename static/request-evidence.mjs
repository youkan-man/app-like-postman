/** Bounded snapshots of transport facts. Never reconstruct a sent request from
 * an editable template or resolve current variables while showing old evidence. */
export const REQUEST_EVIDENCE_BODY_LIMIT=65536;
export const REQUEST_EVIDENCE_LIMIT=262144;

const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const responseFields=['status','status_text','url','headers','body','body_encoding','content_type','size','wire_size','elapsed_ms','received_at','network','redirects'];
function bytes(value){
  let size=0;
  for(const character of value){const code=character.codePointAt(0);size+=code<=127?1:code<=2047?2:code<=65535?3:4;}
  return size;
}
function prefix(value,limit){
  let size=0,end=0;
  for(const character of value){const code=character.codePointAt(0),length=code<=127?1:code<=2047?2:code<=65535?3:4;if(size+length>limit)break;size+=length;end+=character.length;}
  return value.slice(0,end);
}
function freeze(value){if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;}

/** sent_requests:null means unavailable; [] is an explicit empty transport
 * record. response:null means no received HTTP response, including failures
 * before/during transmission. The optional original_response is wire data
 * retained when an after-script changed the response used by assertions. */
export function captureRequestEvidence(response,{error}={}){
  const source=record(response)?response:record(error?.response)?error.response:null;
  const evidence={sent_requests:null,response:null,truncated:false,omissions:[]};
  // Reserve space for field names and omission diagnostics as well as payloads.
  let remaining=REQUEST_EVIDENCE_LIMIT-65536,omittedDetails=0;
  const seen=new WeakSet();
  function omit(path,reason,details={}){
    evidence.truncated=true;
    if(evidence.omissions.length<32)evidence.omissions.push({path:prefix(path,128),reason,...details});
    else omittedDetails++;
  }
  function copy(value,path,depth=0){
    if(value===null||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value)){
      remaining-=String(value).length;return value;
    }
    if(typeof value==='string'){
      // Capturing a small preview must not scan/encode a multi-megabyte body.
      // Exact byte counts are cheap for short strings; large values retain their
      // character count and the response's existing wire/decoded size fields.
      const originalBytes=value.length<=REQUEST_EVIDENCE_BODY_LIMIT?bytes(value):undefined,allowance=Math.max(0,remaining-2);
      let captured=prefix(value,Math.min(REQUEST_EVIDENCE_BODY_LIMIT,allowance));
      let cost=bytes(JSON.stringify(captured));
      if(cost>allowance){
        // Escaped control characters can consume six JSON bytes per character.
        let low=0,high=captured.length;
        while(low<high){const middle=Math.ceil((low+high)/2);if(bytes(JSON.stringify(captured.slice(0,middle)))<=allowance)low=middle;else high=middle-1;}
        if(low&&low<captured.length&&/[\uD800-\uDBFF]/u.test(captured[low-1])&&/[\uDC00-\uDFFF]/u.test(captured[low]))low--;
        captured=captured.slice(0,low);cost=bytes(JSON.stringify(captured));
      }
      remaining-=cost;
      const capturedBytes=bytes(captured);
      if(captured.length<value.length)omit(path,value.length>REQUEST_EVIDENCE_BODY_LIMIT||originalBytes>REQUEST_EVIDENCE_BODY_LIMIT?'field_limit':'capture_limit',{
        ...(originalBytes===undefined?{originalCharacters:value.length}:{originalBytes}),capturedBytes});
      return captured;
    }
    if(!value||typeof value!=='object'){omit(path,'unsupported_value');return null;}
    if(depth>=12||seen.has(value)){omit(path,seen.has(value)?'circular_value':'depth_limit');return null;}
    seen.add(value);remaining-=2;
    const result=Array.isArray(value)?[]:{};
    const entries=Object.entries(Object.getOwnPropertyDescriptors(value)).filter(([key,descriptor])=>descriptor.enumerable&&(!Array.isArray(value)||key!=='length'));
    for(let index=0;index<entries.length;index++){
      if(index>=256||remaining<32){omit(path,index>=256?'collection_limit':'capture_limit',{originalItems:entries.length,capturedItems:index});break;}
      const [key,descriptor]=entries[index];
      if(!Object.hasOwn(descriptor,'value')){omit(path+'/'+key,'accessor');continue;}
      const keyCost=bytes(JSON.stringify(key))+2;
      if(keyCost>remaining-32){omit(path,'capture_limit',{originalItems:entries.length,capturedItems:index});break;}
      // Prototype-shaped names remain data and cannot mutate the new snapshot.
      remaining-=keyCost;
      Object.defineProperty(result,key,{value:copy(descriptor.value,path+'/'+key,depth+1),enumerable:true,writable:true,configurable:true});
    }
    seen.delete(value);return result;
  }
  function snapshot(value,path){
    if(!record(value)||!Number.isInteger(value.status))return null;
    return copy(Object.fromEntries(responseFields.filter(key=>Object.hasOwn(value,key)).map(key=>[key,value[key]])),path);
  }
  const sent=Array.isArray(source?.sent_requests)?source.sent_requests:record(source?.sent_request)?[source.sent_request]:
    Array.isArray(error?.sent_requests)?error.sent_requests:record(error?.sent_request)?[error.sent_request]:null;
  if(error)evidence.error=copy({name:String(error.name||'Error'),message:String(error.message||error)},'/error');
  // Keep response headers/status even when a sent body consumes the body budget.
  evidence.response=snapshot(source,'/response');
  if(sent!==null){
    const captured=copy(sent,'/sent_requests');
    // A nonempty transport list omitted by the budget is unavailable, not proof
    // that zero requests were transmitted.
    evidence.sent_requests=sent.length&&!captured.length?null:captured;
  }
  if(record(source?.original_response))evidence.original_response=snapshot(source.original_response,'/original_response');
  if(omittedDetails)evidence.omittedDetails=omittedDetails;
  return freeze(evidence);
}
