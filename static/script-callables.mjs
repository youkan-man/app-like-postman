/** Discover callable interfaces without evaluating saved code. */
let ts,parserLoading;
export function configureCallableParser(parser){ts=parser;}
export async function loadCallableCatalog(script){
  if(script?.mode!=='python'&&!ts){parserLoading??=import('./vendor-typescript.mjs').then(module=>{ts=module.default;}).catch(error=>{parserLoading=null;throw error;});await parserLoading;}
  return callableMembers(script);
}

const unsafe=new Set(['__proto__','prototype','constructor','then']);
const publicName=name=>typeof name==='string'&&/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)&&!unsafe.has(name);
const cache=new WeakMap();
const own=(object,key)=>Object.hasOwn(object,key);
const copy=value=>structuredClone(value);
const typeOf=value=>value===null?'null':typeof value==='number'?'number':typeof value==='boolean'?'boolean':typeof value==='object'?'json':'text';
const typeHint=annotation=>/^(?:number|int|float|complex)\b/.test(annotation)?'number':/^(?:boolean|bool)\b/.test(annotation)?'boolean':/^(?:None|null)\b/.test(annotation)?'null':/^(?:list|dict|tuple|set|List|Dict|Tuple|Set|object|Array|Record)\b|\[\]|^\{/.test(annotation)?'json':'text';

function javascriptMembers(source){
  const file=ts.createSourceFile('module.js',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS),bindings=new Map();
  let members=new Map(),exportsAlias=members;
  const unbox=node=>{while(node&&(ts.isParenthesizedExpression(node)||ts.isAsExpression(node)||ts.isSatisfiesExpression(node)))node=node.expression;return node;};
  const nameOf=node=>node&&(ts.isIdentifier(node)||ts.isStringLiteral(node)||ts.isNoSubstitutionTemplateLiteral(node))?node.text:null;
  const access=node=>{
    node=unbox(node);
    if(ts.isIdentifier(node))return [node.text];
    if(ts.isPropertyAccessExpression(node)){const base=access(node.expression);return base?[...base,node.name.text]:null;}
    if(ts.isElementAccessExpression(node)){const base=access(node.expression),argument=node.argumentExpression,key=argument&&(ts.isStringLiteral(argument)||ts.isNoSubstitutionTemplateLiteral(argument))?argument.text:null;return base&&key!==null?[...base,key]:null;}
    return null;
  };
  function literal(node){
    node=unbox(node);if(!node)return {known:false};
    if(ts.isStringLiteral(node)||ts.isNoSubstitutionTemplateLiteral(node))return {known:true,value:node.text};
    if(ts.isNumericLiteral(node))return {known:true,value:Number(node.text)};
    if(node.kind===ts.SyntaxKind.TrueKeyword)return {known:true,value:true};
    if(node.kind===ts.SyntaxKind.FalseKeyword)return {known:true,value:false};
    if(node.kind===ts.SyntaxKind.NullKeyword)return {known:true,value:null};
    if(ts.isPrefixUnaryExpression(node)&&[ts.SyntaxKind.PlusToken,ts.SyntaxKind.MinusToken].includes(node.operator)){
      const value=literal(node.operand);return value.known&&typeof value.value==='number'?{known:true,value:node.operator===ts.SyntaxKind.MinusToken?-value.value:value.value}:{known:false};
    }
    if(ts.isArrayLiteralExpression(node)){
      const values=node.elements.map(literal);return values.every(value=>value.known)?{known:true,value:values.map(value=>value.value)}:{known:false};
    }
    if(ts.isObjectLiteralExpression(node)){
      const value={};for(const property of node.properties){if(!ts.isPropertyAssignment(property))return {known:false};const key=nameOf(property.name),entry=literal(property.initializer);if(key===null||!entry.known)return {known:false};Object.defineProperty(value,key,{value:entry.value,enumerable:true,writable:true,configurable:true});}return {known:true,value};
    }
    return {known:false};
  }
  function parameters(fn){return fn.parameters.map((parameter,index)=>{
    const name=ts.isIdentifier(parameter.name)?parameter.name.text:parameter.name.getText(file),rest=Boolean(parameter.dotDotDotToken),optional=Boolean(parameter.initializer||parameter.questionToken||rest);
    const initial=literal(parameter.initializer),annotation=parameter.type?.getText(file)||ts.getJSDocParameterTags(parameter)[0]?.typeExpression?.type?.getText(file)||'';
    return {name:name||`引数 ${index+1}`,optional,rest,valueType:initial.known?typeOf(initial.value):typeHint(annotation),...(parameter.initializer?{defaultSource:parameter.initializer.getText(file)}:{}),...(initial.known?{defaultValue:initial.value}:{}),...(annotation?{annotation}:{})};
  });}
  function resolve(node,seen=new Set()){
    node=unbox(node);if(!node)return {kind:'unknown'};
    if(ts.isIdentifier(node)){
      if(seen.has(node.text)||!bindings.has(node.text))return {kind:'unknown'};
      const next=new Set(seen);next.add(node.text);return resolve(bindings.get(node.text),next);
    }
    if(ts.isFunctionDeclaration(node)||ts.isFunctionExpression(node)||ts.isArrowFunction(node)||ts.isMethodDeclaration(node))return {kind:'function',parameters:parameters(node),line:file.getLineAndCharacterOfPosition(node.getStart(file)).line+1};
    if(ts.isObjectLiteralExpression(node))return {kind:'object',node,seen};
    if(literal(node).known||ts.isClassExpression(node))return {kind:'value'};
    return {kind:'unknown'};
  }
  function add(name,node,seen,target=members){
    if(!publicName(name))return;
    const found=resolve(node,seen);
    if(found.kind==='value'||found.kind==='object'){target.delete(name);return;}
    target.set(name,{name,parameters:found.parameters||[],known:found.kind==='function',...(found.line?{line:found.line}:{})});
  }
  function objectExports(found,target=members){
    for(const property of found.node.properties){
      if(ts.isSpreadAssignment(property)){const spread=resolve(property.expression,found.seen);if(spread.kind==='object')objectExports(spread,target);continue;}
      const name=nameOf(property.name);
      if(ts.isMethodDeclaration(property))add(name,property,found.seen,target);
      else if(ts.isPropertyAssignment(property))add(name,property.initializer,found.seen,target);
      else if(ts.isShorthandPropertyAssignment(property))add(name,property.name,found.seen,target);
    }
  }
  function exportedValue(expression){
    const path=access(expression);
    if(path?.length===1&&path[0]==='exports')return exportsAlias;
    if(path?.length===2&&path[0]==='module'&&path[1]==='exports')return members;
    const target=new Map(),found=resolve(expression);
    if(found.kind==='object')objectExports(found,target);else if(found.kind==='function')add('default',expression,undefined,target);
    return target;
  }
  // Only module-level declarations and writes contribute. Function bodies,
  // strings and comments are never inspected as export statements.
  for(const statement of file.statements){
    if(ts.isFunctionDeclaration(statement)&&statement.name)bindings.set(statement.name.text,statement);
    if(ts.isVariableStatement(statement))for(const declaration of statement.declarationList.declarations)if(ts.isIdentifier(declaration.name)&&declaration.initializer)bindings.set(declaration.name.text,declaration.initializer);
  }
  for(const statement of file.statements){
    if(!ts.isExpressionStatement(statement))continue;const assignment=unbox(statement.expression);
    if(!ts.isBinaryExpression(assignment)||assignment.operatorToken.kind!==ts.SyntaxKind.EqualsToken)continue;
    const path=access(assignment.left);if(!path)continue;
    if(path.length===1){if(path[0]==='exports')exportsAlias=exportedValue(assignment.right);else bindings.set(path[0],assignment.right);continue;}
    if(path.length===2&&path[0]==='module'&&path[1]==='exports'){
      const value=unbox(assignment.right),nested=ts.isBinaryExpression(value)&&value.operatorToken.kind===ts.SyntaxKind.EqualsToken?access(value.left):null;
      if(nested?.length===1&&nested[0]==='exports'){members=exportedValue(value.right);exportsAlias=members;}else members=exportedValue(value);
    }else if(path.length===2&&path[0]==='exports')add(path.at(-1),assignment.right,undefined,exportsAlias);
    else if(path.length===3&&path[0]==='module'&&path[1]==='exports')add(path.at(-1),assignment.right);
  }
  return [...members.values()];
}

/** A lexical scan for Python signatures. Strings, comments and nested scopes
 * are skipped; commas inside defaults/annotations never split parameters. */
function pythonTokens(source){
  const tokens=[];let at=0,line=1,column=0;
  const advance=()=>{const character=source[at++];if(character==='\n'){line++;column=0;}else column++;return character;};
  while(at<source.length){
    const start=at,startLine=line,startColumn=column,character=source[at];
    if(/[ \t\r\f]/.test(character)){advance();continue;}
    if(character==='#'){while(at<source.length&&source[at]!=='\n')advance();continue;}
    if(character==='\n'){advance();tokens.push({text:'\n',start,end:at,line:startLine,column:startColumn});continue;}
    let prefix='';
    if(/[A-Za-z_]/.test(character)){while(at<source.length&&/[A-Za-z_0-9]/.test(source[at]))advance();prefix=source.slice(start,at);if(!/^[rubf]{1,2}$/i.test(prefix)||!['"',"'"].includes(source[at])){tokens.push({text:prefix,start,end:at,line:startLine,column:startColumn});continue;}}
    if(['"',"'"].includes(source[at])){
      const quote=source[at],triple=source.slice(at,at+3)===quote.repeat(3),delimiter=quote.repeat(triple?3:1);for(let count=0;count<delimiter.length;count++)advance();
      while(at<source.length){if(source[at]==='\\'){advance();if(at<source.length)advance();continue;}if(source.slice(at,at+delimiter.length)===delimiter){for(let count=0;count<delimiter.length;count++)advance();break;}advance();}
      tokens.push({text:source.slice(start,at),string:true,start,end:at,line:startLine,column:startColumn});continue;
    }
    advance();if(character==='*'&&source[at]==='*')advance();
    tokens.push({text:source.slice(start,at),start,end:at,line:startLine,column:startColumn});
  }
  return tokens;
}

function pythonLiteral(source){
  const text=source.trim();
  if(text==='None')return {known:true,value:null};
  if(text==='True'||text==='False')return {known:true,value:text==='True'};
  if(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)&&Number.isFinite(Number(text)))return {known:true,value:Number(text)};
  try{return {known:true,value:JSON.parse(text)};}catch{}
  // A simple Python string literal can be decoded without invoking Python.
  if(/^'(?:[^'\\]|\\['\\nrt])*'$/.test(text))return {known:true,value:text.slice(1,-1).replace(/\\(['\\nrt])/g,(_,value)=>({n:'\n',r:'\r',t:'\t'}[value]??value))};
  return {known:false};
}

function pythonMembers(source){
  const tokens=pythonTokens(source),members=[];
  for(let at=0;at<tokens.length;at++){
    const token=tokens[at];if(token.column!==0||token.string)continue;
    const def=token.text==='async'?at+1:at;
    if(tokens[def]?.text!=='def')continue;
    const name=tokens[def+1]?.text;if(!publicName(name)||name.startsWith('_')||tokens[def+2]?.text!=='(')continue;
    let end=def+3,depth=0,part=[],parts=[];
    for(;end<tokens.length;end++){
      const entry=tokens[end],value=entry.text;
      if(!entry.string&&value===')'&&depth===0){if(part.length)parts.push(part);break;}
      if(!entry.string&&value===','&&depth===0){parts.push(part);part=[];continue;}
      if(!entry.string&&['(','[','{'].includes(value))depth++;
      if(!entry.string&&[')',']','}'].includes(value))depth--;
      if(value!=='\n')part.push(entry);
    }
    if(end===tokens.length)continue;
    const parameters=[];let keywordOnly=false;
    for(const part of parts){
      if(!part.length||part[0].text==='/')continue;
      if(part.length===1&&part[0].text==='*'){keywordOnly=true;continue;}
      const rest=part[0].text==='*',keywords=part[0].text==='**',nameAt=rest||keywords?1:0,parameterName=part[nameAt]?.text;
      if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(parameterName||''))continue;
      let equal=-1,colon=-1,nesting=0;
      for(let i=nameAt+1;i<part.length;i++){const item=part[i];if(item.string)continue;if(nesting===0&&item.text==='='&&equal<0)equal=i;if(nesting===0&&item.text===':'&&colon<0)colon=i;if(['(','[','{'].includes(item.text))nesting++;if([')',']','}'].includes(item.text))nesting--;}
      const defaultSource=equal<0?'':source.slice(part[equal].end,part.at(-1).end).trim(),annotation=colon<0?'':source.slice(part[colon].end,equal<0?part.at(-1).end:part[equal].start).trim(),initial=equal<0?{known:false}:pythonLiteral(defaultSource);
      parameters.push({name:parameterName,optional:equal>=0||rest||keywords,rest,keywordOnly:keywordOnly||keywords,valueType:initial.known?typeOf(initial.value):typeHint(annotation),...(equal>=0?{defaultSource}:{}),...(initial.known?{defaultValue:initial.value}:{}),...(annotation?{annotation}:{})});
      if(rest||keywords)keywordOnly=true;
    }
    members.push({name,parameters,known:true,line:token.line});at=end;
  }
  return members;
}

export function callableMembers(script){
  if(!script||typeof script!=='object')return [];
  const source=String(script.source||''),mode=script.mode||'javascript',previous=cache.get(script);
  if(previous?.source===source&&previous.mode===mode)return copy(previous.members);
  if(mode!=='python'&&!ts)return [];
  const members=mode==='python'?pythonMembers(source):javascriptMembers(source);cache.set(script,{source,mode,members});return copy(members);
}

export function moduleExportNames(script){return callableMembers(script).map(member=>member.name);}

export function callableSignature(script,name=''){
  if(!script)return null;
  if(script.kind==='module')return callableMembers(script).find(member=>member.name===name)||null;
  if(script.kind!=='function')return null;
  let sample;try{sample=script.inputFormat==='text'?undefined:JSON.parse(script.input||'null');}catch{}
  return {name:script.name||'',known:true,parameters:(script.params||[]).map((name,index)=>{
    const value=Array.isArray(sample)?sample[index]:sample&&typeof sample==='object'&&own(sample,name)?sample[name]:undefined;
    return {name,optional:false,rest:false,valueType:value===undefined?'text':typeOf(value)};
  })};
}

export function callableDefinition(script){return script?{id:script.id,name:script.name,kind:script.kind||'script',mode:script.mode||'javascript',members:script.kind==='module'?callableMembers(script):[],signature:callableSignature(script)}:null;}

/** Existing entered values are never discarded when a target changes. */
export function prepareCallArguments(call,signature){
  call.arguments??=[];
  if(!signature?.known)return call.arguments;
  const parameters=signature.parameters.filter(parameter=>!parameter.keywordOnly);
  let required=0;parameters.forEach((parameter,index)=>{if(!parameter.optional&&!parameter.rest)required=index+1;});
  while(call.arguments.length<required)call.arguments.push(argumentValue(parameters[call.arguments.length]));
  return call.arguments;
}

export function argumentValue(parameter){
  const valueType=parameter?.valueType||'text';
  const value=parameter&&own(parameter,'defaultValue')?valueType==='json'?JSON.stringify(parameter.defaultValue):parameter.defaultValue===null?'':String(parameter.defaultValue):valueType==='boolean'?'false':valueType==='null'?'':valueType==='json'?'{}':'';
  return {source:'literal',path:'',value,valueType};
}
