import test from 'node:test';
import assert from 'node:assert/strict';
import {highlight} from '../static/code-highlighter.mjs';
import {newlineEdit,toggleLineCommentEdit,indentEdit,smartBackspaceEdit} from '../static/editor-editing.mjs';

const text=html=>html.replace(/<[^>]*>/g,'').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&');
const apply=(source,plan)=>source.slice(0,plan.from)+plan.text+source.slice(plan.to);

test('Python highlighting keeps source intact across imports, decorators, triple strings and Unicode',()=>{
  const source='import json\n@decorator\nasync def greet(value):\n    """日本語 # not a comment\n    second line"""\n    text = rf"{value}\\n"\n    if value is not None: # comment\n        return {"ok": True, "text": text, "num": 0xFF, "complex": 2j}\n';
  const html=highlight(source,'python');
  assert.equal(text(html),source);
  assert.match(html,/<span class="syntax-keyword">import<\/span>/);
  assert.match(html,/<span class="syntax-keyword">async<\/span>/);
  assert.match(html,/<span class="syntax-comment"># comment<\/span>/);
  assert.match(html,/<span class="syntax-string">&quot;&quot;&quot;日本語 # not a comment/);
  assert.equal(text(highlight("'''multi\n# still string\n'''",'python')),"'''multi\n# still string\n'''");
  assert.equal(highlight('<script>& dangerous','python').includes('<script>'),false);
});

test('Python Enter uses four-space suites and respects comments, strings and CRLF',()=>{
  for(const source of ['def fn(value):','if ready: # continue','async with lock:']){
    const plan=newlineEdit(source,source.length,source.length,{language:'python'});
    assert.equal(plan.text,'\n    ');
  }
  const source='if ready:\r\n    for value in rows:';
  assert.equal(newlineEdit(source,source.length,source.length,{language:'python'}).text,'\r\n        ');
  for(const source of ['value = "http:"','# comment:',"text = '''line\ncolon:"]){
    assert.equal(newlineEdit(source,source.length,source.length,{language:'python'}).text,'\n');
  }
  assert.equal(newlineEdit('items = []',9,9,{language:'python'}).text,'\n    \n');
});

test('Python comments and four-space tab/backspace edits preserve selections and data',()=>{
  const source='    value = 1\n    return value';
  const comment=toggleLineCommentEdit(source,0,source.length,{language:'python',tabSize:4});
  const commented=apply(source,comment);
  assert.equal(commented,'    # value = 1\n    # return value');
  assert.equal(apply(commented,toggleLineCommentEdit(commented,0,commented.length,{language:'python',tabSize:4})),source);
  assert.equal(indentEdit('',0,0,{indent:'    ',tabSize:4}).text,'    ');
  const back=smartBackspaceEdit('    value',4,4,{tabSize:4});
  assert.equal(apply('    value',back),'value');
});
