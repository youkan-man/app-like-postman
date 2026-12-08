"""Keep real wheel targets and visible text alive while scripts stream results.

This exercises the actual HTTP UI and isolated script worker. All scrolling and
text selection use native mouse input; observations never set scroll offsets.
"""
from __future__ import annotations

import json
import os
from contextlib import contextmanager
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import expect, sync_playwright
from test_proxy import proxy, start_server


STREAM_SOURCE = """for (let i = 0; i < 40; i++) {
  pm.test('CHECK ' + String(i).padStart(3, '0'), () => pm.expect(i).to.eql(i));
}
console.log(Array.from({length: 160}, (_, i) =>
  'LOG ' + String(i).padStart(3, '0') + ' readable content ' + 'abcdefghijklmnopqrstuvwxyz '.repeat(4)).join('\\n'));
for (let i = 40; i < 1000; i++) {
  await new Promise(resolve => setTimeout(resolve, 150));
  pm.test('CHECK ' + String(i).padStart(3, '0'), () => pm.expect(i).to.eql(i));
  console.log('LOG ' + i + ' readable content ' + 'abcdefghijklmnopqrstuvwxyz '.repeat(4));
}
"""

VISIBLE_POINT = """node => {
  const r=node.getBoundingClientRect();
  let left=Math.max(0,r.left),right=Math.min(innerWidth,r.right),top=Math.max(0,r.top),bottom=Math.min(innerHeight,r.bottom);
  for(let parent=node.parentElement;parent;parent=parent.parentElement){
    const b=parent.getBoundingClientRect(),style=getComputedStyle(parent);
    if(style.overflowX!=='visible'){left=Math.max(left,b.left);right=Math.min(right,b.right);}
    if(style.overflowY!=='visible'){top=Math.max(top,b.top);bottom=Math.min(bottom,b.bottom);}
  }
  if(right-left<12||bottom-top<12)throw new Error('No visible native wheel target');
  return {x:(left+right)/2,y:(top+bottom)/2,left,right,top,bottom};
}"""

TABLE_METRICS = """node => {
  const cell=node.querySelector('tbody tr:first-child td:nth-child(3)'),range=document.createRange();
  range.selectNodeContents(cell);const glyph=range.getBoundingClientRect();
  return {left:node.scrollLeft,width:node.clientWidth,total:node.scrollWidth,
    rows:node.querySelectorAll('tbody tr').length,glyphX:glyph.x,glyphY:glyph.y,
    sameNode:node===window.__liveWheelTable,sameRow:cell.parentElement===window.__liveWheelRow};
}"""

LOG_METRICS = """node => ({top:node.scrollTop,left:node.scrollLeft,height:node.clientHeight,total:node.scrollHeight,
  lines:node.textContent.split('\\n').length,gap:node.scrollHeight-node.clientHeight-node.scrollTop,
  sameText:node.firstChild===window.__liveLogText,selection:getSelection().toString()})"""


def main():
    if os.environ.get('MINIPOST_INLINE_TEST') == '1':
        raise RuntimeError('Streaming scroll acceptance requires native Chromium over HTTP')
    app, url = None, os.environ.get('MINIPOST_REMOTE_URL')
    if not url:
        app, url = start_server(proxy.Handler)
    out = Path(os.environ.get('ARTIFACT_DIR', tempfile.mkdtemp(prefix='minipost-live-scroll-'))) / 'live-scroll'
    out.mkdir(parents=True, exist_ok=True)
    checks, screenshots, errors, dialogs, measurements = [], [], [], [], []
    completed, page = False, None

    def passed(message):
        checks.append(message)
        print('PASS ' + message, flush=True)

    @contextmanager
    def capture_failure():
        try:
            yield
        except Exception:
            if page and not page.is_closed():
                try:
                    page.screenshot(path=str(out / 'failure.png'), full_page=True)
                    screenshots.append('failure.png')
                except Exception:
                    pass
            raise

    try:
        with sync_playwright() as playwright, capture_failure():
            browser = playwright.chromium.launch(executable_path=os.environ.get('CHROMIUM') or shutil.which('chromium'),
                                                 headless=True, args=['--no-sandbox'])
            page = browser.new_page(viewport={'width': 1100, 'height': 920})
            page.set_default_timeout(10000)
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('dialog', lambda dialog: (dialogs.append(dialog.message), dialog.dismiss()))

            def capture(name):
                path = name + '.png'
                page.screenshot(path=str(out / path), full_page=True)
                screenshots.append(path)

            def point(locator):
                locator.scroll_into_view_if_needed()
                value = locator.evaluate(VISIBLE_POINT)
                page.mouse.move(value['x'], value['y'])
                return value

            def native_wheel(locator, delta_x, delta_y):
                # CDP acknowledges injection before native event delivery. Wait
                # for this exact trusted gesture, including reset/bottom inputs,
                # so a pending earlier wheel cannot become the next baseline.
                locator.evaluate('''(node,delta)=>{
                    window.__nativeWheelObservation=null;
                    const observe=event=>{
                        if(!event.isTrusted||event.deltaX!==delta[0]||event.deltaY!==delta[1])return;
                        node.removeEventListener('wheel',observe,true);
                        window.__nativeWheelObservation={top:node.scrollTop,left:node.scrollLeft,
                            height:node.clientHeight,total:node.scrollHeight,
                            lines:node.textContent.split('\\n').length,
                            gap:node.scrollHeight-node.clientHeight-node.scrollTop,
                            deltaX:event.deltaX,deltaY:event.deltaY,trusted:event.isTrusted};
                    };
                    node.addEventListener('wheel',observe,{capture:true,passive:true});
                }''', [delta_x, delta_y])
                page.mouse.wheel(delta_x, delta_y)
                page.wait_for_function('()=>window.__nativeWheelObservation!==null')
                return page.evaluate('()=>window.__nativeWheelObservation')

            page.goto(url, wait_until='domcontentloaded')
            expect(page.locator('#connectionStatus')).to_contain_text('connected')
            page.locator('[data-sidebar="scripts"]').click()
            page.locator('#sidebarAdd').click()
            page.get_by_role('menuitem', name='スクリプトを作成', exact=True).click()
            page.locator('#modal').get_by_label('スクリプト名', exact=True).fill('スクロール追従の確認')
            page.locator('#modal').get_by_label('編集形式', exact=True).select_option('javascript')
            page.locator('#modalSubmit').click()
            page.get_by_label('スクリプトのコード', exact=True).fill(STREAM_SOURCE)

            for width in [1100, 390]:
                page.set_viewport_size({'width': width, 'height': 920 if width > 820 else 844})
                page.wait_for_function('''width=>innerWidth===width&&
                    matchMedia('(max-width:820px)').matches===(width<=820)&&
                    document.querySelector('#navigation').getAttribute('role')===(width<=820?'dialog':'region')''', arg=width)
                if width <= 820 and page.locator('#toggleSidebar').get_attribute('aria-expanded') == 'true':
                    page.locator('#navClose').click()
                page.locator('#runStandaloneScript').click()
                expect(page.locator('#standaloneScriptStatus')).to_have_attribute('data-state', 'running')
                table = page.locator('#standaloneScriptChecks .nc-table-scroll')
                page.wait_for_function('()=>document.querySelectorAll("#standaloneScriptChecks tbody tr").length>=40')
                point(table)
                native_wheel(table, -100000, 0)
                page.wait_for_function('()=>document.querySelector("#standaloneScriptChecks .nc-table-scroll").scrollLeft===0')
                table.evaluate('node=>{window.__liveWheelTable=node;window.__liveWheelRow=node.querySelector("tbody tr");}')
                before = table.evaluate(TABLE_METRICS)
                assert before['total'] > before['width'] + 30, before
                native_wheel(table, 60, 0)
                page.wait_for_function('(count)=>document.querySelectorAll("#standaloneScriptChecks tbody tr").length>=count+3', arg=before['rows'])
                after = table.evaluate(TABLE_METRICS)
                measurements.append({'width': width, 'table_before': before, 'table_after': after})
                assert after['sameNode'] and after['sameRow'], 'Streaming results replaced the native wheel target or visible row'
                assert after['left'] > before['left'] + 20, 'New results reset horizontal wheel movement'
                assert abs(after['glyphX'] - before['glyphX'] + after['left'] - before['left']) < 2, 'Visible result text did not follow the native scrollbar'
                capture(f'assertions-wheel-{width}')
                passed(f'{width}px: horizontal wheel moves visible assertion values and retains their scroller across incoming results')

                # The precision-wheel gesture is intentionally smaller than the
                # old 12px tail threshold: new lines must not undo that movement.
                log = page.locator('#standaloneScriptLog')
                point(log)
                native_wheel(log, 0, 100000)
                page.wait_for_function('()=>{const n=document.querySelector("#standaloneScriptLog");return n.scrollHeight-n.clientHeight-n.scrollTop<=1;}')
                at_tail = log.evaluate(LOG_METRICS)
                # Output can arrive between the previous CDP observation and
                # native input delivery. Observe the actual trusted wheel event
                # so its reading position is compared with the same log content.
                wheel_start = native_wheel(log, 0, -6)
                assert wheel_start['trusted'] and wheel_start['deltaY'] == -6, wheel_start
                page.wait_for_function('(lines)=>document.querySelector("#standaloneScriptLog").textContent.split("\\n").length>=lines+3', arg=wheel_start['lines'])
                reading = log.evaluate(LOG_METRICS)
                measurements[-1].update({'tail': at_tail, 'wheel_start': wheel_start, 'reading': reading})
                assert reading['gap'] > 10, 'Incoming log lines pulled a small upward wheel gesture back to the tail'
                # A passive wheel observer may run after the compositor has
                # already applied some/all of this 6px gesture. Account only for
                # that gesture, never for output appended before input delivery.
                gesture_origin = wheel_start['top'] + min(max(wheel_start['gap'], 0), abs(wheel_start['deltaY']))
                assert reading['top'] <= gesture_origin - 3, {'wheel_start': wheel_start, 'reading': reading}
                page.wait_for_function('(lines)=>document.querySelector("#standaloneScriptLog").textContent.split("\\n").length>=lines+2', arg=reading['lines'])
                stable = log.evaluate(LOG_METRICS)
                measurements[-1]['reading_after_more_lines'] = stable
                assert abs(stable['top'] - reading['top']) < 2, {'reading': reading, 'stable': stable}
                passed(f'{width}px: precise upward wheel leaves live-log tail following and preserves the reading position')

                native_wheel(log, 0, -240)
                page.wait_for_timeout(180)
                visible = point(log)
                page.mouse.dblclick(visible['left'] + 20, visible['top'] + 14)
                log.evaluate('node=>window.__liveLogText=node.firstChild')
                selected = log.evaluate(LOG_METRICS)
                assert selected['selection'].strip(), 'Native mouse did not select a visible log word'
                page.wait_for_function('(lines)=>document.querySelector("#standaloneScriptLog").textContent.split("\\n").length>=lines+3', arg=selected['lines'])
                updated = log.evaluate(LOG_METRICS)
                assert updated['sameText'], 'A streaming update replaced the selected log text node'
                assert updated['selection'] == selected['selection'], 'Incoming output discarded the selected log text'
                assert abs(updated['top'] - selected['top']) < 2, {'selected': selected, 'updated': updated}
                measurements[-1].update({'tail': at_tail, 'reading': reading, 'selected': selected, 'updated': updated})
                capture(f'log-wheel-selection-{width}')
                passed(f'{width}px: streaming logs preserve native text selection and the visible reading position')

                point(log)
                native_wheel(log, 0, 100000)
                page.wait_for_function('()=>{const n=document.querySelector("#standaloneScriptLog");return n.scrollHeight-n.clientHeight-n.scrollTop<=1;}')
                returned = log.evaluate(LOG_METRICS)
                page.wait_for_function('(lines)=>document.querySelector("#standaloneScriptLog").textContent.split("\\n").length>=lines+2', arg=returned['lines'])
                assert log.evaluate(LOG_METRICS)['gap'] <= 1, 'Returning to the log bottom did not resume tail following'
                page.locator('#stopStandaloneScript').click()
                expect(page.locator('#standaloneScriptStatus')).to_have_attribute('data-state', 'stopped')
                passed(f'{width}px: wheel reaches the live-log bottom, resumes following, and the script remains stoppable')

            assert not errors and not dialogs, {'page_errors': errors, 'native_dialogs': dialogs}
            completed = True
            browser.close()
    finally:
        (out / 'results.json').write_text(json.dumps({'ok': completed, 'mode': 'native Chromium HTTP wheel',
            'checks': checks, 'screenshots': screenshots, 'page_errors': errors, 'native_dialogs': dialogs,
            'measurements': measurements}, ensure_ascii=False, indent=2))
        if app:
            app.shutdown()
            app.server_close()


if __name__ == '__main__':
    main()
