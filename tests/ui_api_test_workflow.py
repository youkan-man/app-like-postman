"""Author, diagnose and repair API tests through the real HTTP workbench.

Only initial request/module fixtures are imported. Hook actions, callable
arguments, assertions, failure navigation and re-execution use visible controls.
Native wheel/mouse input verifies relation rows retain their rendered text and
selection while later results arrive; observations never assign scroll offsets.
"""
from __future__ import annotations

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import tempfile
from threading import Lock, Thread

from playwright.sync_api import expect, sync_playwright
from relation_ui_helpers import relation_entries
from test_proxy import proxy, start_server
from ui_live_scroll import VISIBLE_POINT
from ui_standalone_scripts import READ_WORKSPACE


def main():
    if os.environ.get('MINIPOST_INLINE_TEST') == '1':
        raise RuntimeError('API workflow acceptance requires native Chromium over real HTTP')
    out = Path(os.environ.get('ARTIFACT_DIR', tempfile.mkdtemp(prefix='minipost-api-workflow-'))) / 'api-test-workflow'
    out.mkdir(parents=True, exist_ok=True)
    checks, screenshots, errors, dialogs, crashes, measurements = [], [], [], [], [], []
    received, receiver_lock = [], Lock()
    page, completed = None, False

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get('Content-Length', '0'))).decode('utf-8')
            record = {'path': self.path, 'body': json.loads(raw), 'python': self.headers.get('X-Python')}
            with receiver_lock:
                received.append(record)
            payload = json.dumps({'received': record['body'], 'ok': True}).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            try:
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                pass

    app, app_url = None, os.environ.get('MINIPOST_REMOTE_URL')
    if app_url:
        port = int(os.environ.get('LOCAL_RELAY_VM_BROWSER_PORT') or '18081')
        receiver = ThreadingHTTPServer(('0.0.0.0', port), Receiver)
        Thread(target=receiver.serve_forever, daemon=True).start()
        target = f'http://{os.environ["LOCAL_RELAY_VM_BROWSER_IP"]}:{port}'
    else:
        receiver, target = start_server(Receiver)
        app, app_url = start_server(proxy.Handler)

    settings = {'timeout_ms': 10000, 'verify_tls': False, 'follow_redirects': True}
    request = lambda raw: {'method': 'POST', 'url': target + '/echo',
                           'header': [{'key': 'Content-Type', 'value': 'application/json', 'disabled': False}],
                           'body': {'mode': 'raw', 'raw': raw, 'options': {'raw': {'language': 'json'}}}}
    stream_steps = [{'id': f'wait-{index}', 'type': 'wait', 'delayMs': 0 if index < 40 else 150}
                    for index in range(240)]
    initial = {
        'version': 2, 'collections': [{'_mpId': 'workflow', 'info': {'name': 'API workflow'}, 'item': [
            {'_mpId': 'direct', 'name': 'Direct API', 'settings': settings, 'request': request('{"count":1}')},
            {'_mpId': 'module-http', 'name': 'Module HTTP', 'settings': settings, 'request': request('{{pyProfile}}')},
            {'_mpId': 'acceptance', 'name': 'Module acceptance', 'settings': settings,
             'request': {'type': 'relation', 'relation': {'id': 'acceptance-plan', 'name': 'Module acceptance', 'steps': [], 'stopOnError': True}}},
            {'_mpId': 'stream', 'name': 'Streaming relation', 'settings': settings,
             'request': {'type': 'relation', 'relation': {'id': 'stream-plan', 'name': 'Streaming relation', 'steps': stream_steps, 'stopOnError': True}}}
        ]}],
        'scripts': [
            {'id': 'js-profile', 'name': 'JS profile', 'kind': 'module', 'mode': 'javascript', 'entryPoint': 'profile',
             'source': 'module.exports = {profile(amount, enabled, note) { console.log("profile-called", amount, enabled, note); return {amount, enabled, note}; }};',
             'inputFormat': 'json', 'input': '[]', 'timeoutMs': 20000},
            {'id': 'py-profile', 'name': 'Python profile', 'kind': 'module', 'mode': 'python', 'entryPoint': 'profile',
             'source': 'def profile(amount, enabled, note):\n    print("python-profile-called")\n    return {"amount": amount, "enabled": enabled, "note": note}',
             'inputFormat': 'json', 'input': '[]', 'timeoutMs': 20000}
        ],
        'environments': [], 'environmentId': '', 'globals': [], 'tabs': [], 'history': [], 'scriptData': {},
        'scriptBindings': {}, 'relations': [], 'relationRuns': [], 'collapsed': [], 'theme': 'light'
    }

    def passed(message):
        checks.append(message)
        print('PASS ' + message, flush=True)

    @contextmanager
    def evidence():
        try:
            yield
        except Exception:
            if page and not page.is_closed():
                try:
                    page.screenshot(path=str(out / 'failure.png'), full_page=True)
                    screenshots.append('failure.png')
                    (out / 'failure-dom.txt').write_text(page.locator('body').inner_text(), encoding='utf-8')
                    state = page.evaluate('''() => ({focus:document.activeElement?.outerHTML.slice(0,500),
                      selection:getSelection().toString(),run:document.querySelector('#relationRunLog')?.dataset.runStatus,
                      layout:document.documentElement.dataset.layout,width:innerWidth})''')
                    (out / 'failure-state.json').write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding='utf-8')
                except Exception:
                    pass
            raise

    try:
        with sync_playwright() as playwright, evidence():
            browser = playwright.chromium.launch(executable_path=os.environ.get('CHROMIUM') or shutil.which('chromium'),
                                                 headless=True, args=['--no-sandbox', '--disable-dev-shm-usage'])
            page = browser.new_page(viewport={'width': 1440, 'height': 1000}, accept_downloads=True)
            page.set_default_timeout(12000)
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('dialog', lambda dialog: (dialogs.append(dialog.message), dialog.dismiss()))
            page.on('crash', lambda: crashes.append('page crashed'))

            def ready():
                expect(page.locator('#connectionStatus')).to_contain_text('connected')
                expect(page.locator('#saveState')).not_to_have_text('ローカルデータを読込中…')

            def saved():
                expect(page.locator('#saveState')).to_have_text('ローカルに保存済み')
                return page.evaluate(READ_WORKSPACE)

            def choose(identifier):
                page.wait_for_function("document.querySelector('#navigation').getAttribute('role') === (matchMedia('(max-width: 820px)').matches ? 'dialog' : 'region')")
                if not page.locator('#sidebarTabs [data-sidebar="collections"]').is_visible():
                    page.locator('#toggleSidebar').click()
                page.locator('#sidebarTabs [data-sidebar="collections"]').click()
                page.locator(f'[data-item-id="{identifier}"] .tree-open').click()
                if page.locator('#navClose').is_visible() and page.locator('#toggleSidebar').get_attribute('aria-expanded') == 'true':
                    page.locator('#navClose').click()

            def capture(name):
                expect(page.locator('#toast')).to_be_hidden(timeout=12000)
                page.screenshot(path=str(out / (name + '.png')), full_page=True)
                screenshots.append(name + '.png')

            def add_action(panel, kind):
                panel.get_by_label('追加する操作', exact=True).select_option(kind)
                panel.get_by_role('button', name='操作を追加', exact=True).click()
                return panel.locator('.nc-action').last

            def configure_rule(scope, index, *, name, path, value, value_type='number'):
                row = scope.locator('.nc-assertion-table tbody tr').nth(index)
                prefix = f'検証 {index + 1} の'
                row.get_by_label(prefix + '名前', exact=True).fill(name)
                row.get_by_label(prefix + '項目', exact=True).fill(path)
                row.get_by_label(prefix + '期待値の型', exact=True).select_option(value_type)
                if value_type == 'boolean':
                    row.get_by_label(prefix + '期待値', exact=True).select_option(value)
                elif value_type != 'null':
                    row.get_by_label(prefix + '期待値', exact=True).fill(value)

            def send_http():
                count = len(received)
                page.locator('#send').click()
                expect(page.locator('#responseStatus')).to_contain_text('200', timeout=60000)
                expect(page.locator('#send')).to_contain_text('送信', timeout=60000)
                assert len(received) == count + 1, received[count:]
                return received[-1]

            def add_step(kind):
                page.locator('#addRelationStep').click()
                page.get_by_role('menuitem', name=kind, exact=True).click()
                return page.locator('#relationSteps > .relation-step').last

            def run_relation(status):
                page.locator('#send').click()
                expect(page.locator('#relationRunLog')).to_have_attribute('data-run-status', status, timeout=60000)
                expect(page.locator('#send')).to_contain_text('実行')
                result = saved()['relationRuns'][-1]
                assert result['status'] == status, result
                return result

            def argument(scope, label, index, *, value='', value_type='text', source='literal', path=''):
                prefix = f'{label} の引数 {index}'
                scope.get_by_label(prefix + 'の参照元', exact=True).select_option(source)
                if source != 'literal':
                    scope.get_by_label(prefix + 'の参照先', exact=True).fill(path)
                else:
                    scope.get_by_label(prefix + 'の型', exact=True).select_option(value_type)
                    if value_type == 'boolean':
                        scope.get_by_label(prefix, exact=True).select_option(value)
                    elif value_type != 'null':
                        scope.get_by_label(prefix, exact=True).fill(value)

            page.goto(app_url, wait_until='domcontentloaded')
            ready()
            page.locator('#import').click()
            page.get_by_label('インポートJSON', exact=True).fill(json.dumps({'kind': 'minipost.workspace', 'version': 1, 'workspace': initial}))
            page.locator('#modalSubmit').click()
            expect(page.locator('#modalTitle')).to_contain_text('全体バックアップ')
            with page.expect_navigation(wait_until='domcontentloaded'):
                page.locator('#modalSubmit').click()
            ready()

            choose('direct')
            page.locator('#editorTabs [data-editor="scripts"]').click()
            page.get_by_label('送信前・受信後に実行', exact=True).check()
            before = page.locator('#script-panel-before')
            after = page.locator('#script-panel-after')
            before.get_by_label('送信前の編集形式', exact=True).select_option('actions')
            edit = add_action(before, 'requestEdit')
            edit.get_by_label('操作 1 の変更箇所', exact=True).select_option('json')
            edit.get_by_label('操作 1 の変更項目', exact=True).fill('count')
            edit.get_by_label('操作 1 の値の型', exact=True).select_option('number')
            edit.get_by_label('操作 1 の値', exact=True).fill('7')
            page.locator('#script-tab-after').click()
            after.get_by_label('受信後の編集形式', exact=True).select_option('actions')
            assertions = add_action(after, 'assert')
            configure_rule(assertions, 0, name='Actual HTTP status', path='/status', value='200')
            assertions.get_by_role('button', name='検証条件を追加', exact=True).click()
            configure_rule(assertions, 1, name='Body from before hook', path='/body/received/count', value='7')
            assert send_http()['body'] == {'count': 7}
            page.locator('#response-tab-tests').click()
            expect(page.locator('#responseContent [data-passed="true"]')).to_have_count(2)
            direct = next(item for item in saved()['collections'][0]['item'] if item['_mpId'] == 'direct')
            assert not direct['request']['_minipost'].get('beforeScriptId')
            assert not direct['request']['_minipost'].get('afterScriptId')
            passed('direct request hooks author no-code body editing and response checks without creating a saved script')
            capture('direct-actions-desktop')

            python_after = 'store.set("pythonHook", {"zero": 0, "enabled": False})\npm.test("Python HTTP status", lambda: pm.expect(response.status).to.equal(200))'
            page.get_by_label('スクリプト制限時間', exact=True).fill('20000')
            after.get_by_label('受信後の編集形式', exact=True).select_option('python')
            after.get_by_label('受信後スクリプト', exact=True).fill(python_after)
            page.locator('#script-tab-before').click()
            before.get_by_label('送信前の編集形式', exact=True).select_option('python')
            before.get_by_label('送信前スクリプト', exact=True).fill('request.body["raw"] = \'{"count":11}\'\nrequest.header.append({"key":"X-Python","value":"native"})')
            sent = send_http()
            assert sent['body'] == {'count': 11} and sent['python'] == 'native', sent
            assert saved()['scriptData']['pythonHook'] == {'zero': 0, 'enabled': False}
            page.locator('#response-tab-tests').click()
            expect(page.locator('#responseContent [data-passed="true"]')).to_have_count(1)
            passed('direct Python before/after hooks run real CPython, change the sent HTTP body/header and retain typed shared data')
            capture('direct-python-desktop')

            before.get_by_label('送信前の編集形式', exact=True).select_option('actions')
            expect(before.get_by_label('操作 1 の値', exact=True)).to_have_value('7')
            page.locator('#script-tab-after').click()
            after.get_by_label('受信後の編集形式', exact=True).select_option('actions')
            expect(after.get_by_label('検証 2 の期待値', exact=True)).to_have_value('7')
            saved()
            page.reload(wait_until='domcontentloaded')
            ready()
            choose('direct')
            page.locator('#editorTabs [data-editor="scripts"]').click()
            page.locator('#script-tab-before').click()
            expect(before.get_by_label('送信前の編集形式', exact=True)).to_have_value('actions')
            expect(before.get_by_label('操作 1 の値', exact=True)).to_have_value('7')
            assert send_http()['body'] == {'count': 7}
            page.locator('#script-tab-after').click()
            after.get_by_label('受信後の編集形式', exact=True).select_option('python')
            expect(after.get_by_label('受信後スクリプト', exact=True)).to_have_value(python_after)
            passed('switching language/form mode and reloading preserves both action definitions and Python code for the same request')

            choose('acceptance')
            js_step = add_step('スクリプト')
            js_step.get_by_label('ステップ 1 のスクリプト', exact=True).select_option('js-profile')
            expect(js_step.locator('.nc-callable-editor')).to_be_visible()
            js_step.get_by_label('ステップ 1 の公開関数', exact=True).select_option('profile')
            for name in ['amount', 'enabled', 'note']:
                expect(js_step.locator('.nc-callable-editor')).to_contain_text(name)
            argument(js_step, 'ステップ 1', 1, value='0', value_type='number')
            argument(js_step, 'ステップ 1', 2, value='false', value_type='boolean')
            argument(js_step, 'ステップ 1', 3, value_type='null')
            js_step.get_by_label('ステップ 1 の結果の変数', exact=True).fill('jsProfile')
            py_step = add_step('スクリプト')
            py_step.get_by_label('ステップ 2 のスクリプト', exact=True).select_option('py-profile')
            py_step.get_by_label('ステップ 2 の公開関数', exact=True).select_option('profile')
            argument(py_step, 'ステップ 2', 1, source='result', path='/amount')
            argument(py_step, 'ステップ 2', 2, source='result', path='/enabled')
            argument(py_step, 'ステップ 2', 3, value_type='null')
            py_step.get_by_label('ステップ 2 の結果の変数', exact=True).fill('pyProfile')
            http = add_step('リクエスト')
            http.get_by_label('ステップ 3 のリクエスト', exact=True).select_option(json.dumps({'collectionId': 'workflow', 'itemId': 'module-http'}, separators=(',', ':')))
            http.get_by_label('ステップ 3 の期待HTTPステータス', exact=True).fill('200')
            validation = add_step('検証')
            validation_id = validation.get_attribute('data-step-id')
            configure_rule(validation, 0, name='Returned amount', path='/body/received/amount', value='1')
            validation.get_by_role('button', name='検証条件を追加', exact=True).click()
            configure_rule(validation, 1, name='Returned boolean', path='/body/received/enabled', value='false', value_type='boolean')
            validation.get_by_role('button', name='検証条件を追加', exact=True).click()
            configure_rule(validation, 2, name='Returned null', path='/body/received/note', value='', value_type='null')
            passed('relation call forms discover JS/Python exports, name each argument and bind typed values or a previous result without JSON envelopes')
            capture('guided-module-calls-desktop')

            failed = run_relation('failed')
            assert received[-1]['body'] == {'amount': 0, 'enabled': False, 'note': None}, received[-1]
            bad = next(entry for entry in failed['entries'] if entry['status'] == 'failed')
            check = next(value for value in bad['assertions'] if not value['passed'])
            assert check['actual'] == 0 and check['expected'] == 1, check
            result = page.locator('#relationRunLog')
            result.get_by_role('button', name='失敗した処理のみ表示', exact=True).click()
            expect(result.locator('.run-table > tbody > tr[data-step-id]:visible')).to_have_count(1)
            result.get_by_role('button', name='検証 の実行内容', exact=True).click()
            expect(page.locator('#modalTitle')).to_have_text('検証 の実行内容')
            expect(page.locator('.relation-result-details')).to_contain_text('Returned amount')
            detail_check = page.locator('.relation-result-details .assertion-results tbody tr').first
            expect(detail_check.locator('td').nth(2)).to_have_text('1')
            expect(detail_check.locator('td').nth(3)).to_have_text('0')
            capture('failed-check-details-desktop')
            page.locator('#modal').get_by_role('button', name='ステップを編集', exact=True).click()
            expect(page.locator('#modal')).to_be_hidden()
            repaired = page.locator(f'.relation-step[data-step-id="{validation_id}"]')
            assert repaired.evaluate('node => node.contains(document.activeElement)'), 'Failure navigation did not focus the responsible editable step'
            repaired.get_by_label('検証 1 の期待値', exact=True).fill('0')
            successful = run_relation('succeeded')
            assert successful['summary']['assertions']['failed'] == 0
            assert successful['summary']['assertions']['passed'] == 4
            passed('a failed check opens expected/actual details, focuses its editable step, and passes after correcting and rerunning the actual API')

            result.get_by_role('button', name='JS profile の実行内容', exact=True).click()
            expect(page.locator('.relation-result-logs')).to_contain_text('profile-called')
            expect(page.locator('.relation-result-details')).to_contain_text('amount')
            capture('module-result-details-desktop')
            page.keyboard.press('Escape')
            expect(page.locator('#modal')).to_be_hidden()
            snapshot = next(entry['relation'] for entry in relation_entries(saved()) if entry['relation']['id'] == 'acceptance-plan')
            page.reload(wait_until='domcontentloaded')
            ready()
            choose('acceptance')
            restored = next(entry['relation'] for entry in relation_entries(saved()) if entry['relation']['id'] == 'acceptance-plan')
            assert restored == snapshot
            assert run_relation('succeeded')['summary']['assertions']['passed'] == 4
            passed('module results and logs are inspectable, and guided calls plus the repaired assertion persist and rerun after reload')
            capture('repaired-api-workflow-desktop')

            # Every appended wait result exercises the same rendering path as
            # request/script progress, while avoiding timing-dependent network mocks.
            def native_wheel(locator, dx, dy):
                locator.evaluate('''(node, delta) => {
                  window.__workflowWheel = null;
                  const observe = event => {
                    if (!event.isTrusted || event.deltaX !== delta[0] || event.deltaY !== delta[1]) return;
                    node.removeEventListener('wheel', observe, true);
                    window.__workflowWheel = {trusted:event.isTrusted,x:event.deltaX,y:event.deltaY};
                  };
                  node.addEventListener('wheel', observe, {capture:true,passive:true});
                }''', [dx, dy])
                position = locator.evaluate(VISIBLE_POINT)
                page.mouse.move(position['x'], position['y'])
                page.mouse.wheel(dx, dy)
                page.wait_for_function('window.__workflowWheel !== null')

            for width in [1100, 390]:
                page.set_viewport_size({'width': width, 'height': 920 if width > 820 else 844})
                choose('stream')
                if width > 820:
                    # The existing keyboard-operated divider gives the desktop
                    # result pane a real horizontal range, as a user can do.
                    page.locator('#sidebarResize').press('End')
                    expect(page.locator('#sidebarResize')).to_have_attribute('aria-valuenow', '520')
                page.locator('#send').click()
                expect(page.locator('#relationRunLog')).to_have_attribute('data-run-status', 'running')
                rows = page.locator('#relationRunLog .run-table > tbody > tr[data-step-id]')
                page.wait_for_function('document.querySelectorAll("#relationRunLog .run-table > tbody > tr[data-step-id]").length >= 40')
                scroll = page.locator('#relationRunLog .relation-results-scroll')
                response = page.locator('#responseContent')
                scroll.scroll_into_view_if_needed()
                native_wheel(response, 0, -100000)
                page.wait_for_function('document.querySelector("#responseContent").scrollTop === 0')
                native_wheel(scroll, -100000, 0)
                page.wait_for_function('document.querySelector("#relationRunLog .relation-results-scroll").scrollLeft === 0')
                page.evaluate('''() => {
                  const root = document.querySelector('#relationRunLog');
                  window.__workflowStable = {root,scroll:root.querySelector('.relation-results-scroll'),
                    row:root.querySelector('.run-table > tbody > tr[data-step-id]')};
                  window.__workflowStable.text = window.__workflowStable.row.children[1].firstChild;
                }''')
                metric = '''() => {
                  const n=window.__workflowStable,r=document.createRange();r.selectNodeContents(n.row.children[1]);
                  const glyph=r.getBoundingClientRect();return {left:n.scroll.scrollLeft,top:document.querySelector('#responseContent').scrollTop,
                    glyphX:glyph.x,glyphY:glyph.y,rows:document.querySelectorAll('#relationRunLog .run-table > tbody > tr[data-step-id]').length,
                    sameRoot:n.root===document.querySelector('#relationRunLog'),sameScroll:n.scroll===document.querySelector('#relationRunLog .relation-results-scroll'),
                    sameRow:n.row===document.querySelector('#relationRunLog .run-table > tbody > tr[data-step-id]'),sameText:n.text===n.row.children[1].firstChild,
                    width:n.scroll.clientWidth,total:n.scroll.scrollWidth};
                }'''
                first = page.evaluate(metric)
                assert first['total'] > first['width'] + 20, first
                native_wheel(scroll, 70, 0)
                page.wait_for_function('count=>document.querySelectorAll("#relationRunLog .run-table > tbody > tr[data-step-id]").length >= count+3', arg=first['rows'])
                horizontal = page.evaluate(metric)
                assert horizontal['left'] > first['left'] + 20, horizontal
                assert abs(horizontal['glyphX'] - first['glyphX'] + horizontal['left'] - first['left']) < 2, (first, horizontal)
                assert all(horizontal[key] for key in ['sameRoot', 'sameScroll', 'sameRow', 'sameText']), horizontal
                passed(f'{width}px: native horizontal wheel moves visible relation text and progress keeps its actual DOM/text nodes')

                native_wheel(scroll, -100000, 0)
                page.wait_for_function('document.querySelector("#relationRunLog .relation-results-scroll").scrollLeft === 0')
                start = page.evaluate(metric)
                native_wheel(response, 0, 120)
                # Measure the visible word only after this native pixel-wheel
                # gesture has finished moving the content, not partway through
                # compositor delivery.
                page.wait_for_function('top=>Math.abs(document.querySelector("#responseContent").scrollTop-top-120)<1', arg=start['top'])
                vertical = page.evaluate(metric)
                assert abs(vertical['glyphY'] - start['glyphY'] + vertical['top'] - start['top']) < 2, (start, vertical)
                passed(f'{width}px: native vertical wheel moves relation row glyphs with the content scroll position')

                visible = response.evaluate('''node => {
                  const clip=(''' + VISIBLE_POINT + ''')(node), candidates=[];
                  for (const row of node.querySelectorAll('.run-table > tbody > tr[data-result-status="succeeded"]')) {
                    const cell=row.children[1],text=cell.firstChild;if(!text||text.nodeType!==Node.TEXT_NODE)continue;
                    const range=document.createRange();range.selectNodeContents(cell);const box=range.getBoundingClientRect();
                    if(box.left<clip.left+3||box.right>clip.right-3||box.top<clip.top+3||box.bottom>clip.bottom-3)continue;
                    // The center of a one-character numeric glyph can map to
                    // its trailing caret boundary after pixel rounding. Aim
                    // inside the leading part of the measured glyph instead.
                    candidates.push({cell,text,x:box.left+(box.right-box.left)*0.25,y:(box.top+box.bottom)/2});
                  }
                  candidates.sort((a,b)=>Math.abs(a.y-clip.y)-Math.abs(b.y-clip.y));
                  if(!candidates.length)throw new Error('No visible stable relation text for native selection');
                  const selected=candidates[0];window.__workflowSelection=selected;window.__workflowClick=null;
                  document.addEventListener('dblclick',event=>{
                    const caret=document.caretRangeFromPoint(event.clientX,event.clientY);
                    window.__workflowClick={trusted:event.isTrusted,target:selected.cell.contains(event.target),
                      textNode:caret?.startContainer===selected.text,offset:caret?.startOffset,
                      selection:getSelection().toString(),userSelect:getComputedStyle(selected.cell).userSelect,
                      scrollTop:node.scrollTop};
                  },{capture:true,once:true});
                  return {x:selected.x,y:selected.y,value:selected.text.textContent};
                }''')
                page.mouse.dblclick(visible['x'], visible['y'], delay=75)
                page.wait_for_function('window.__workflowClick !== null')
                click = page.evaluate('window.__workflowClick')
                assert click['trusted'] and click['target'] and click['textNode'] and click['selection'] == visible['value'], (click, visible)
                selection_metric = '''() => {
                  const n=window.__workflowSelection,range=document.createRange();range.selectNodeContents(n.cell);
                  const rect=range.getBoundingClientRect(),s=getSelection();return {selection:s.toString(),
                    sameText:n.cell.firstChild===n.text,owned:s.anchorNode===n.text&&s.focusNode===n.text,
                    glyphX:rect.x,glyphY:rect.y,top:document.querySelector('#responseContent').scrollTop,
                    rows:document.querySelectorAll('#relationRunLog .run-table > tbody > tr[data-step-id]').length};
                }'''
                selected = page.evaluate(selection_metric)
                page.wait_for_function('count=>document.querySelectorAll("#relationRunLog .run-table > tbody > tr[data-step-id]").length >= count+3', arg=selected['rows'])
                continued = page.evaluate(selection_metric)
                assert continued['sameText'] and continued['owned'] and continued['selection'] == visible['value'], continued
                assert all(abs(continued[key]-selected[key]) < 2 for key in ['glyphX', 'glyphY', 'top']), (selected, continued)
                measurements.append({'width': width, 'first': first, 'horizontal': horizontal, 'vertical': vertical,
                                     'native_click': click, 'selection': selected, 'selection_after_progress': continued})
                passed(f'{width}px: native text selection, visible glyph position and reading position survive later relation results')
                capture(f'streaming-relation-selection-{width}')
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                page.locator('#send').click()
                expect(page.locator('#relationRunLog')).to_have_attribute('data-run-status', 'cancelled', timeout=10000)
                expect(page.locator('#send')).to_contain_text('実行')
                passed(f'{width}px: Stop cancels the real streaming relation and keeps its completed result rows')

            assert not errors, errors
            assert not dialogs, dialogs
            assert not crashes, crashes
            completed = True
            browser.close()
    finally:
        receiver.shutdown()
        receiver.server_close()
        if app:
            app.shutdown()
            app.server_close()
        report = {'ok': completed, 'mode': 'native Chromium HTTP', 'completed': completed,
                  'page_errors': errors, 'native_dialogs': dialogs, 'crashes': crashes,
                  'checks': checks, 'screenshots': screenshots, 'measurements': measurements, 'received': received}
        (out / 'results.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        print('ARTIFACTS ' + str(out), flush=True)


if __name__ == '__main__':
    main()
