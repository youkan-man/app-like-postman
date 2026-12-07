/** Typed, declarative test values and assertions. The factory is Worker-safe. */
export const ASSERTION_OPERATORS = [
  ['eq','等しい'],['ne','等しくない'],['gt','より大きい'],['gte','以上'],
  ['lt','より小さい'],['lte','以下'],['contains','含む'],['notContains','含まない'],
  ['exists','存在する'],['missing','存在しない'],['empty','空である'],['notEmpty','空でない'],['type','型が一致する']
];
export const VALUE_SOURCES = [
  ['literal','指定した値'],['response','レスポンス'],['primary','一次変数'],['variables','適用中の変数'],
  ['input','入力'],['result','直前の結果'],['data','共有データ'],['environment','環境変数'],['globals','Globals']
];
export const VALUE_TYPES = [['text','テキスト'],['number','数値'],['boolean','真偽値'],['null','null'],['json','JSON']];

/** Keep every runtime dependency inside this function: isolated script Workers
 * receive its source, rather than importing app modules into their origin. */
export function createAssertionEngine() {
  const sources = new Set(['literal','response','primary','variables','input','result','data','environment','globals']);
  const valueTypes = new Set(['text','number','boolean','null','json']);
  const operators = new Set(['eq','ne','gt','gte','lt','lte','contains','notContains','exists','missing','empty','notEmpty','type']);
  const unary = new Set(['exists','missing','empty','notEmpty']);
  const numericOperators = new Set(['gt','gte','lt','lte']);
  const typeNames = new Set(['string','number','boolean','object','array','null']);
  const blocked = new Set(['__proto__','prototype','constructor']);
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const has = (value,key) => value !== null && typeof value === 'object' && Object.hasOwn(value,key);
  const template = value => /\{\{\s*[^{}]+?\s*\}\}/u.test(value);
  const text = value => value === undefined ? '' : value === null ? 'null' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const actualType = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

  function own(value,key) {
    if (blocked.has(key)) throw new Error('予約されたキーは参照できません: '+key);
    if (!has(value,key)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value,key);
    if (!Object.hasOwn(descriptor,'value')) throw new Error('プロパティの取得処理は実行できません: '+key);
    return descriptor.value;
  }

  function pathKeys(path) {
    if (typeof path !== 'string') throw new Error('参照先のパスは文字列で指定してください。');
    if (path === '' || path === '$') return [];
    let keys;
    if (path.startsWith('/')) {
      if (/~(?![01])/u.test(path)) throw new Error('JSON Pointerの ~ は ~0 または ~1 で指定してください。');
      keys = path.slice(1).split('/').map(key=>key.replace(/~1/gu,'/').replace(/~0/gu,'~'));
    } else {
      const original = path.replace(/^\$\.?/u,'');
      if (/\](?=[^.\[])/u.test(original)) throw new Error('参照先のパスが不正です。');
      let normalized = original.replace(/\[(\d+)\]/gu,'.$1');
      if (original.startsWith('[')) normalized = normalized.slice(1);
      if (/[\[\]]/u.test(normalized)) throw new Error('特殊なキー名にはJSON Pointerを使用してください。');
      keys = normalized.split('.');
      if (keys.some(key=>!key.length)) throw new Error('参照先のパスが不正です。');
    }
    if (keys.some(key=>blocked.has(key))) throw new Error('予約されたキーは参照できません。');
    return keys;
  }

  function expand(raw,variables,stack=[]) {
    if (stack.length > 64) throw new Error('変数の参照が深すぎます。');
    return raw.replace(/\{\{\s*([^{}]+?)\s*\}\}/gu,(_,name)=>{
      name = name.trim();
      if (stack.includes(name)) throw new Error('変数が循環しています: '+[...stack,name].join(' → '));
      if (!has(variables,name)) throw new Error('変数がありません: '+name);
      const value = own(variables,name);
      if (value === undefined) throw new Error('変数に値がありません: '+name);
      let replacement;
      try {replacement = text(value);} catch {throw new Error('変数の値を文字列にできません: '+name);}
      return expand(replacement,variables,[...stack,name]);
    });
  }

  function number(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    if (typeof value !== 'string' || !value.trim() || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value.trim())) return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  function literal(raw,type,variables) {
    if (typeof raw !== 'string') throw new Error('指定する値は文字列で入力してください。');
    if (!valueTypes.has(type)) throw new Error('値の形式が不正です。');
    if (type === 'null') return null;
    const value = expand(raw,variables);
    if (type === 'text') return value;
    if (type === 'number') {
      const parsed = number(value);
      if (parsed === undefined) throw new Error('値を有限の数値にしてください。');
      return parsed;
    }
    if (type === 'boolean') {
      if (value.trim() === 'true') return true;
      if (value.trim() === 'false') return false;
      throw new Error('真偽値は true または false で指定してください。');
    }
    try {
      return JSON.parse(value,(_,item)=>{
        if (typeof item === 'number' && !Number.isFinite(item)) throw new Error('数値が大きすぎます。');
        return item;
      });
    } catch {throw new Error('値を有効なJSONにしてください。');}
  }

  function validateValue(spec) {
    if (!record(spec)) throw new Error('値の設定が不正です。');
    const source = spec.source ?? 'literal', type = spec.valueType ?? 'text', path = spec.path ?? '';
    if (!sources.has(source)) throw new Error('値の参照元が不正です。');
    if (!valueTypes.has(type)) throw new Error('値の形式が不正です。');
    if (typeof path !== 'string' || spec.value !== undefined && typeof spec.value !== 'string') throw new Error('値と参照先は文字列で指定してください。');
    if (source === 'literal') {
      const value = spec.value ?? '';
      if (!template(value)) literal(value,type,{});
    } else if (source === 'primary' || source === 'variables') {
      // Variable names may contain dots, slashes or brackets. Resolve a complete
      // own key before interpreting those characters as a nested path.
      if (blocked.has(path)) throw new Error('予約されたキーは参照できません。');
    } else pathKeys(path);
    return true;
  }

  function resolveValue(spec,context={}) {
    validateValue(spec);
    const source = spec.source ?? 'literal', path = spec.path ?? '';
    if (source === 'literal') return literal(spec.value ?? '',spec.valueType ?? 'text',context.variables || {});
    let value = own(context,source);
    if ((source === 'primary' || source === 'variables') && path !== '' && path !== '$' && has(value,path)) return own(value,path);
    const keys = pathKeys(path);
    for (const key of keys) {
      // Primary/environment values are stored as template text. Nested reads can
      // navigate a JSON object without changing the original variable's type.
      if (typeof value === 'string' && /^\s*[\[{]/u.test(value)) {
        try {value = JSON.parse(value);} catch {}
      }
      value = own(value,key);
      if (value === undefined) return undefined;
    }
    return value;
  }

  function normalize(rule) {
    return {source:'response',path:'/status',operator:'eq',value:'200',valueType:'number',...rule};
  }

  function validateRules(rules) {
    if (!Array.isArray(rules)) throw new Error('検証条件は配列で指定してください。');
    for (const item of rules) {
      if (!record(item) || item.enabled !== undefined && typeof item.enabled !== 'boolean') throw new Error('検証条件の形式が不正です。');
      if (item.enabled === false) continue;
      const rule = normalize(item);
      if (rule.id !== undefined && typeof rule.id !== 'string' || rule.name !== undefined && typeof rule.name !== 'string') throw new Error('検証の名前とIDは文字列で指定してください。');
      if (!operators.has(rule.operator)) throw new Error('検証の比較方法が不正です。');
      validateValue({...rule,source:rule.source === 'literal' ? 'response' : rule.source});
      if (unary.has(rule.operator)) continue;
      const expectedType = rule.operator === 'type' ? 'text' : rule.valueType;
      validateValue({source:'literal',value:rule.value,valueType:expectedType});
      if (!template(rule.value)) {
        const expected = literal(rule.value,expectedType,{});
        if (rule.operator === 'type' && !typeNames.has(expected)) throw new Error('比較する型を選択してください。');
        if (numericOperators.has(rule.operator) && number(expected) === undefined) throw new Error('数値の比較には有限の数値を指定してください。');
      }
    }
    return true;
  }

  function equal(left,right,seen=new WeakMap()) {
    if (left === right) return true;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object' || Array.isArray(left) !== Array.isArray(right)) return false;
    if (Array.isArray(left) && left.length !== right.length) return false;
    if (seen.has(left)) return seen.get(left) === right;
    seen.set(left,right);
    const a = Object.keys(left), b = Object.keys(right);
    if (a.length !== b.length) return false;
    return a.every(key=>{
      if (!Object.hasOwn(right,key)) return false;
      const x = Object.getOwnPropertyDescriptor(left,key), y = Object.getOwnPropertyDescriptor(right,key);
      return Object.hasOwn(x,'value') && Object.hasOwn(y,'value') && equal(x.value,y.value,seen);
    });
  }

  function empty(value) {
    if (value === null || value === '') return true;
    if (Array.isArray(value)) return value.length === 0;
    return typeof value === 'object' && value !== null && Object.keys(value).length === 0;
  }

  function compare(actual,expected,rule) {
    const op = rule.operator;
    if (op === 'missing') return actual === undefined;
    if (op === 'exists') return actual !== undefined;
    if (actual === undefined) return false;
    if (op === 'empty') return empty(actual);
    if (op === 'notEmpty') return !empty(actual);
    if (op === 'type') return typeNames.has(expected) && actualType(actual) === expected;
    if (op === 'eq' || op === 'ne') {
      const matched = rule.valueType === 'text' ? text(actual) === expected : equal(actual,expected);
      return op === 'eq' ? matched : !matched;
    }
    if (numericOperators.has(op)) {
      const a = number(actual), b = number(expected);
      if (a === undefined || b === undefined) return false;
      return op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b;
    }
    if (op === 'contains' || op === 'notContains') {
      let matched;
      if (typeof actual === 'string') matched = actual.includes(text(expected));
      else if (Array.isArray(actual)) matched = actual.some(value=>rule.valueType === 'text' ? text(value) === expected : equal(value,expected));
      else return false;
      return op === 'contains' ? matched : !matched;
    }
    return false;
  }

  function evaluate(rules,context={}) {
    validateRules(rules);
    const results = [];
    for (const [index,item] of rules.entries()) {
      if (item.enabled === false) continue;
      const rule = normalize(item);
      const result = {id:rule.id || String(index+1),name:rule.name?.trim() || rule.path || rule.source,
        source:rule.source,path:rule.path,operator:rule.operator,expected:undefined,actual:undefined,actualPresent:false,passed:false};
      try {
        result.actual = resolveValue(rule,context);
        result.actualPresent = result.actual !== undefined;
        if (unary.has(rule.operator)) {
          result.expected = {exists:'存在する',missing:'存在しない',empty:'空である',notEmpty:'空でない'}[rule.operator];
        } else result.expected = literal(rule.value,rule.operator === 'type' ? 'text' : rule.valueType,context.variables || {});
        if (rule.operator === 'type' && !typeNames.has(result.expected)) throw new Error('比較する型を選択してください。');
        if (numericOperators.has(rule.operator) && number(result.expected) === undefined) throw new Error('数値の比較には有限の数値を指定してください。');
        result.passed = compare(result.actual,result.expected,rule);
        if (!result.actualPresent && rule.operator !== 'missing') result.error = '参照先に値がありません。';
      } catch (error) {result.error = error.message;}
      results.push(result);
    }
    return results;
  }

  return {validateRules,validateValue,resolveValue,evaluate};
}

const engine = createAssertionEngine();
export const validateRules = rules => engine.validateRules(rules);
export const validateValue = spec => engine.validateValue(spec);
export const resolveValue = (spec,context) => engine.resolveValue(spec,context);
export const evaluate = (rules,context) => engine.evaluate(rules,context);
