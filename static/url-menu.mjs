/** Explicit URL text conversion. No conversion is performed on render or typing. */
export function bindUrlMenu(input, {openMenu, notify, identity = () => null}) {
  let sequence = 0;
  input.addEventListener('input', () => {sequence++;});
  function open(event, command) {
    event?.preventDefault(); event?.stopPropagation();
    const start = input.selectionStart, end = input.selectionEnd, selected = start !== end;
    const before = input.value, version = sequence, owner = identity();
    const text = selected ? before.slice(start, end) : before;
    function replace(value, wholeURL = false) {
      if (!input.isConnected || input.value !== before || sequence !== version || identity() !== owner)
        throw new Error('URLが変更されました。もう一度操作してください。');
      input.focus({preventScroll:true});
      input.setSelectionRange(wholeURL ? 0 : start, wholeURL ? before.length : end);
      let inserted = false;
      try {inserted = document.execCommand('insertText', false, value);} catch {}
      if (!inserted && input.value === before) {
        input.setRangeText(value, input.selectionStart, input.selectionEnd, 'end');
        input.dispatchEvent(new Event('input', {bubbles:true}));
      }
    }
    async function paste() {
      try {
        const value = await navigator.clipboard.readText();
        if (value) replace(value);
      } catch (error) {
        notify(error.name === 'Error' ? error.message : 'URL欄で Ctrl+V または ⌘V を押してください。');
      }
    }
    async function convert(operation) {
      try {
        const reply = await fetch('/api/url-transform', {method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({text, operation, kind: selected ? 'component' : 'url'})});
        const data = await reply.json();
        if (!reply.ok || !data.ok) throw new Error(data.error || 'URLを変換できません。');
        replace(data.text, !selected);
        input.setSelectionRange(selected ? start : 0, (selected ? start : 0) + data.text.length);
      } catch (error) {notify(error.message);}
    }
    const copy = async () => {
      try {await navigator.clipboard.writeText(text);} catch {
        input.focus(); input.setSelectionRange(selected ? start : 0, selected ? end : before.length);
        if (!document.execCommand('copy')) notify('選択した文字列をキーボードでコピーしてください。');
      }
    };
    if (command) return convert(command);
    openMenu(input, [
      {label:'切り取り', shortcut:'Ctrl+X', disabled:!selected, run:()=>{
        input.focus(); input.setSelectionRange(start,end);
        if (!document.execCommand('cut')) notify('URL欄で Ctrl+X または ⌘X を押してください。');
      }},
      {label: selected ? '選択範囲をコピー' : 'URLをコピー', shortcut:'Ctrl+C', run: copy},
      {label:'貼り付け', shortcut:'Ctrl+V', run:paste},
      {label: 'すべて選択', run: () => {input.focus(); input.select();}}, null,
      {label: selected ? '選択範囲をURLエンコード' : 'URLエンコード', disabled: !text, run: () => convert('encode')},
      {label: selected ? '選択範囲をURLデコード' : 'URLデコード', disabled: !text, run: () => convert('decode')}
    ], event);
  }
  // Electron's native menu can paste without granting the renderer clipboard read access.
  if (location.protocol === 'minipost:') {
    for (const action of ['encode','decode']) input.addEventListener('minipost-url-' + action, () => open(null, action));
    return;
  }
  input.addEventListener('contextmenu', open);
  input.addEventListener('keydown', event => {if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) open(event);});
}
