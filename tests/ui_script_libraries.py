"""Saved JS/Python libraries are created in the UI and called over real HTTP.

No application runtime or storage is replaced. The initial backup contains only
an HTTP request; every script/function/module and call action is edited in forms.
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
from test_proxy import proxy, start_server
from ui_standalone_scripts import READ_WORKSPACE
from relation_ui_helpers import relation_entries


def main():
    if os.environ.get('MINIPOST_INLINE_TEST') == '1':
        raise RuntimeError('Library acceptance requires native Chromium over real HTTP')
    out = Path(os.environ.get('ARTIFACT_DIR', tempfile.mkdtemp(prefix='minipost-libraries-'))) / 'script-libraries'
    out.mkdir(parents=True, exist_ok=True)
    received, lock = [], Lock()

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get('Content-Length', '0'))).decode('utf-8')
            record = {'method': self.command, 'path': self.path, 'body': body,
                      'header': self.headers.get('X-Library-Test')}
            with lock:
                received.append(record)
            data = json.dumps({'received': json.loads(body), 'header': record['header'], 'ok': True}).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    app, app_url = None, os.environ.get('MINIPOST_REMOTE_URL')
    if app_url:
        port = int(os.environ.get('LOCAL_RELAY_VM_BROWSER_PORT') or '18081')
        receiver = ThreadingHTTPServer(('0.0.0.0', port), Receiver)
        Thread(target=receiver.serve_forever, daemon=True).start()
        target = f'http://{os.environ["LOCAL_RELAY_VM_BROWSER_IP"]}:{port}'
    else:
        receiver, target = start_server(Receiver)
        app, app_url = start_server(proxy.Handler)
    initial = {'version': 2, 'collections': [{'_mpId': 'library-api', 'info': {'name': 'Library API'}, 'item': [
        {'_mpId': 'echo', 'name': 'Library echo', 'settings': {'timeout_ms': 10000, 'verify_tls': False, 'follow_redirects': True},
         'request': {'method': 'POST', 'url': target + '/echo', 'header': [{'key': 'X-Library-Test', 'value': 'python-module'}],
                     'body': {'mode': 'raw', 'raw': '{"count":0,"enabled":false,"label":"library"}', 'options': {'raw': {'language': 'json'}}}}}
    ]}], 'environments': [], 'environmentId': '', 'globals': [], 'tabs': [], 'history': [], 'scripts': [],
        'scriptData': {}, 'scriptBindings': {}, 'relations': [], 'relationRuns': [], 'collapsed': [], 'theme': 'light'}
    checks, screenshots, errors, dialogs, crashes, metrics = [], [], [], [], [], []
    page, completed = None, False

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
                except Exception:
                    pass
            raise

    try:
        with sync_playwright() as playwright, evidence():
            browser = playwright.chromium.launch(executable_path=os.environ.get('CHROMIUM') or shutil.which('chromium'),
                                                 headless=True, args=['--no-sandbox'])
            page = browser.new_page(viewport={'width': 1440, 'height': 1000}, accept_downloads=True)
            page.set_default_timeout(12000)
            page.on('pageerror', lambda error: errors.append({'message': str(error), 'stack': error.stack}))
            page.on('dialog', lambda dialog: (dialogs.append(dialog.message), dialog.dismiss()))
            page.on('crash', lambda: crashes.append('page crashed'))

            def ready():
                expect(page.locator('#connectionStatus')).to_contain_text('connected')
                expect(page.locator('#saveState')).not_to_have_text('ローカルデータを読込中…')

            def saved():
                expect(page.locator('#saveState')).to_have_text('ローカルに保存済み')
                return page.evaluate(READ_WORKSPACE)

            def primary():
                rows = page.evaluate("JSON.parse(sessionStorage.getItem('minipost.primary.v1') || '[]')")
                return {row['key']: row['value'] for row in rows if row.get('enabled') is not False}

            def sidebar(kind='scripts'):
                page.wait_for_function("document.querySelector('#navigation').getAttribute('role') === (matchMedia('(max-width: 820px)').matches ? 'dialog' : 'region')")
                category = page.locator(f'#sidebarTabs [data-sidebar="{kind}"]')
                if not category.is_visible():
                    page.locator('#toggleSidebar').click()
                expect(category).to_be_visible()
                category.click()

            def close_mobile_sidebar():
                if page.locator('#navClose').is_visible() and page.locator('#toggleSidebar').get_attribute('aria-expanded') == 'true':
                    page.locator('#navClose').click()

            def create(name, kind='script', mode='javascript'):
                sidebar()
                page.locator('#sidebarAdd').click()
                page.get_by_role('menuitem', name='スクリプトを作成', exact=True).click()
                page.locator('#modal').get_by_label('スクリプト名', exact=True).fill(name)
                page.locator('#modal').get_by_label('作成する種類', exact=True).select_option(kind)
                page.locator('#modal').get_by_label('編集形式', exact=True).select_option(mode)
                page.locator('#modalSubmit').click()
                expect(page.locator('#modal')).to_be_hidden()
                close_mobile_sidebar()
                expect(page.get_by_label('スクリプトの種類', exact=True)).to_have_value(kind)
                expect(page.get_by_label('スクリプトの編集形式', exact=True)).to_have_value(mode)
                return next(script['id'] for script in saved()['scripts'] if script['name'] == name)

            def open_script(identifier):
                sidebar()
                page.locator(f'[data-script-id="{identifier}"] .tree-open').click()
                close_mobile_sidebar()
                expect(page.locator('.scripts-page')).to_be_visible()

            def entry_point(name):
                picker = page.get_by_label('単体実行 の公開関数', exact=True)
                if name == '':
                    picker.select_option('')
                    return
                picker.select_option('!manual')
                control = page.get_by_label('単体実行 の呼び出す関数名', exact=True)
                control.fill(name)
                control.press('Tab')

            def edit(source, value='null', params=None, entry=None):
                if params is not None:
                    page.get_by_label('関数の引数名', exact=True).fill(params)
                if entry is not None:
                    entry_point(entry)
                page.get_by_label('スクリプトのコード', exact=True).fill(source)
                # Keep these existing runtime cases exercising explicit raw
                # positional/object input. Named-field editing has its own suite.
                view = page.get_by_label('引数の編集方法', exact=True)
                if view.count() and view.is_visible():
                    view.select_option('raw')
                # Export-list mode intentionally has no unused argument editor.
                if entry != '':
                    page.get_by_label('スクリプトの入力', exact=True).fill(value)

            def run(outcome='success'):
                page.locator('#runStandaloneScript').click()
                try:
                    expect(page.locator('#standaloneScriptStatus')).to_have_attribute('data-state', outcome, timeout=60000)
                except AssertionError as error:
                    raise AssertionError(page.locator('#standaloneScriptResult').inner_text() + '\n' + page.locator('#standaloneScriptLog').inner_text()) from error
                return page.locator('#standaloneScriptResult').inner_text()

            def output():
                return json.loads(page.locator('#standaloneScriptResult').inner_text())

            def capture(name):
                expect(page.locator('#toast')).to_be_hidden(timeout=12000)
                code = page.get_by_label('スクリプトのコード', exact=True)
                if code.count() and code.is_visible():
                    code.press('Control+Home')
                page.screenshot(path=str(out / (name + '.png')), full_page=True)
                screenshots.append(name + '.png')

            def add_action(kind):
                page.get_by_label('追加する操作', exact=True).select_option(kind)
                page.get_by_role('button', name='操作を追加', exact=True).click()
                return page.locator('.nc-action').last

            def argument(index, at, value, value_type='number', source='literal'):
                prefix = f'操作 {index} の引数 {at}'
                page.get_by_label(prefix + 'の参照元', exact=True).select_option(source)
                if source != 'literal':
                    page.get_by_label(prefix + 'の参照先', exact=True).fill(value)
                else:
                    page.get_by_label(prefix + 'の型', exact=True).select_option(value_type)
                    if value_type == 'boolean':
                        page.get_by_label(prefix, exact=True).select_option(value)
                    elif value_type != 'null':
                        page.get_by_label(prefix, exact=True).fill(value)

            page.goto(app_url, wait_until='domcontentloaded')
            ready()
            page.locator('#import').click()
            page.get_by_label('インポートJSON', exact=True).fill(json.dumps({'kind': 'minipost.workspace', 'version': 1, 'workspace': initial}))
            page.locator('#modalSubmit').click()
            expect(page.locator('#modalTitle')).to_contain_text('全体バックアップ')
            with page.expect_navigation(wait_until='domcontentloaded'):
                page.locator('#modalSubmit').click()
            ready()

            js_function = create('JS add', 'function')
            edit('return left + right;', '[5, 8]', params='left, right')
            run()
            assert output() == 13
            page.get_by_label('スクリプトの入力', exact=True).fill('{"left":3,"right":4}')
            run()
            assert output() == 7
            assert next(script for script in saved()['scripts'] if script['id'] == js_function)['params'] == ['left', 'right']
            passed('the GUI creates a saved JavaScript function and maps both positional and named JSON arguments')
            page.get_by_label('関数の引数名', exact=True).fill('left, left')
            page.get_by_label('スクリプトの入力', exact=True).fill('[10, 20]')
            page.locator('#runStandaloneScript').click()
            expect(page.get_by_label('関数の引数名', exact=True)).to_have_attribute('aria-invalid', 'true')
            expect(page.locator('#standaloneScriptStatus')).to_have_attribute('data-state', 'success')
            assert output() == 7
            page.get_by_label('関数の引数名', exact=True).fill('left, right')
            run()
            assert output() == 30
            page.get_by_label('スクリプトの入力', exact=True).fill('{"left":3,"right":4}')
            run()
            passed('invalid visible function metadata blocks execution until corrected instead of executing the stale definition')
            capture('javascript-function-desktop')

            js_module = create('JS helpers', 'module')
            edit('let count = 0;\nexports.next = amount => { count += amount; return count; };\nexports.zero = () => ({count:0, enabled:false, empty:null});', '[2]', entry='next')
            run()
            assert output() == 2
            caller = create('Module caller')
            edit('const a = await modules.import("JS helpers");\nconst b = await modules.import("JS helpers");\nreturn [await a.next(1), await b.next(2), await b.zero(), await functions.call("JS add", 2, 4)];')
            run()
            assert output() == [1, 3, {'count': 0, 'enabled': False, 'empty': None}, 6]
            passed('module imports reuse their instance and closures while saved functions preserve typed return values')
            capture('module-caller-desktop')

            py_function = create('Python sum', 'function', 'python')
            edit('import math\nreturn {"total": left + right, "gcd": math.gcd(left, right), "enabled": False, "empty": None}', '[6, 9]', params='left, right')
            run()
            assert output() == {'total': 15, 'gcd': 3, 'enabled': False, 'empty': None}
            passed('a GUI-created Python function executes CPython standard-library code with typed arguments and return values')
            capture('python-function-desktop')

            py_module = create('Python helpers', 'module', 'python')
            python_source = '''def triple(value):
    return value * 3

async def through_javascript(value):
    return await functions.call("JS add", value, 1)

async def verify_api():
    response = await minipost.requests.send("library-api:echo")
    pm.test("Python HTTP status", lambda: pm.expect(response["status"]).to.equal(200))
    store.set("pythonHttp", response["body"])
    return response["body"]
'''
            edit(python_source, '[4]', entry='triple')
            run()
            assert output() == 12
            open_script(caller)
            edit('const py = await modules.import("Python helpers");\nreturn {triple:await py.triple(5), mixed:await py.through_javascript(7), direct:await functions.call("Python sum",6,9)};')
            run()
            assert output() == {'triple': 15, 'mixed': 8, 'direct': {'total': 15, 'gcd': 3, 'enabled': False, 'empty': None}}
            passed('JavaScript calls a Python module and Python calls the saved JavaScript function within the same transaction')
            capture('cross-language-result-desktop')

            open_script(py_module)
            entry_point('verify_api')
            page.get_by_label('スクリプトの入力', exact=True).fill('[]')
            before = len(received)
            run()
            expected = {'received': {'count': 0, 'enabled': False, 'label': 'library'}, 'header': 'python-module', 'ok': True}
            assert output() == expected
            assert saved()['scriptData']['pythonHttp'] == expected
            assert len(received) == before + 1 and received[-1]['path'] == '/echo'
            assert json.loads(received[-1]['body']) == expected['received']
            expect(page.locator('#standaloneScriptChecks [data-passed="true"]')).to_have_count(1)
            passed('a Python module sends the actual saved HTTP request, checks its status and commits its parsed JSON result')
            capture('python-http-desktop')
            entry_point('triple')
            page.get_by_label('スクリプトの入力', exact=True).fill('[4]')

            with page.expect_download() as download:
                page.get_by_role('button', name='スクリプトの操作', exact=True).click()
                page.get_by_role('menuitem', name='コードを書き出す', exact=True).click()
            assert download.value.suggested_filename == 'Python helpers.py'
            py_path = out / 'python_helpers.py'
            download.value.save_as(py_path)
            assert py_path.read_text(encoding='utf-8') == python_source
            page.get_by_label('スクリプトの編集形式', exact=True).select_option('javascript')
            with page.expect_file_chooser() as chooser:
                page.get_by_role('button', name='スクリプトの操作', exact=True).click()
                page.get_by_role('menuitem', name='コードを読み込む', exact=True).click()
            chooser.value.set_files(str(py_path))
            expect(page.get_by_label('スクリプトの編集形式', exact=True)).to_have_value('python')
            expect(page.get_by_label('スクリプトのコード', exact=True)).to_have_value(python_source)
            expect(page.get_by_label('スクリプトの種類', exact=True)).to_have_value('module')
            expect(page.get_by_label('単体実行 の公開関数', exact=True)).to_have_value('triple')
            run()
            assert output() == 12
            passed('Python source downloads as .py and imports through the native file picker with its module kind and entry point preserved')

            actions = create('No-code libraries', mode='actions')
            add_action('call')
            page.get_by_label('操作 1 の関数・モジュール', exact=True).select_option(js_function)
            argument(1, 1, '5')
            argument(1, 2, '8')
            page.get_by_label('操作 1 の結果の変数名', exact=True).fill('sum')
            add_action('call')
            page.get_by_label('操作 2 の関数・モジュール', exact=True).select_option(py_module)
            page.get_by_label('操作 2 の公開関数', exact=True).select_option('triple')
            expect(page.locator('.nc-action').nth(1).locator('.nc-argument-label')).to_have_text(['value'])
            argument(2, 1, '', source='result')
            page.get_by_label('操作 2 の結果の変数名', exact=True).fill('tripled')
            check_action = add_action('assert')
            check_action.get_by_label('検証 1 の名前', exact=True).fill('Composed result')
            check_action.get_by_label('検証 1 の参照元', exact=True).select_option('result')
            check_action.get_by_label('検証 1 の項目', exact=True).fill('')
            check_action.get_by_label('検証 1 の期待値', exact=True).fill('39')
            run()
            assert output() == 39 and primary()['sum'] == '13' and primary()['tripled'] == '39'
            expect(page.locator('#standaloneScriptChecks [data-passed="true"]')).to_have_count(1)
            assert next(script for script in saved()['scripts'] if script['id'] == actions)['source'] == ''
            passed('form-built no-code calls compose JavaScript and Python with typed arguments, result variables and an assertion')
            for width, height in [(1440, 1000), (390, 844), (320, 740)]:
                page.set_viewport_size({'width': width, 'height': height})
                close_mobile_sidebar()
                expect(page.locator('#runStandaloneScript')).to_be_in_viewport()
                measurement = page.evaluate('''() => ({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,
                    editorWidth:document.querySelector('.standalone-script-code').getBoundingClientRect().width})''')
                metrics.append(measurement)
                assert measurement['scrollWidth'] <= width, measurement
                capture('no-code-libraries-' + str(width))
            page.set_viewport_size({'width': 1440, 'height': 1000})
            passed('desktop, 390px and 320px layouts retain visible execution controls without document overflow')

            sidebar('collections')
            page.locator('[data-item-id="echo"]').click(button='right')
            page.get_by_role('menuitem', name='リレーション', exact=True).click()
            page.get_by_label('追加する名前', exact=True).fill('Library acceptance')
            page.locator('#modalSubmit').click()
            expect(page.locator('#requestType')).to_have_value('relation')
            page.locator('#addRelationStep').click()
            page.get_by_role('menuitem', name='スクリプト', exact=True).click()
            page.get_by_label('ステップ 1 のスクリプト', exact=True).select_option(actions)
            expect(page.locator('#relationSteps .nc-action[data-action-type="call"]')).to_have_count(2)
            page.locator('#send').click()
            expect(page.locator('#relationRunLog')).to_have_attribute('data-run-status', 'succeeded', timeout=60000)
            relation_run = saved()['relationRuns'][-1]
            assert relation_run['summary']['assertions']['passed'] == 1, relation_run['summary']
            assert primary()['tripled'] == '39'
            passed('the same no-code library calls run as an embedded relation step and propagate their assertion result')
            capture('relation-library-result-desktop')

            failure = create('Python rollback', mode='python')
            edit('vars.set("pythonLeak", "pending")\nstore.set("pythonLeak", True)\npm.test("Expected failure", lambda: pm.expect(2).to.equal(3))\nreturn None')
            run('error')
            expect(page.locator('#standaloneScriptChecks [data-passed="false"]')).to_have_count(1)
            assert 'pythonLeak' not in primary() and 'pythonLeak' not in saved()['scriptData']
            passed('a failed Python test shows expected and actual values and rolls back pending variable/shared-data writes')
            capture('python-failure-desktop')

            edit('vars.set("stopLeak", "pending")\nprint("python-loop-entered")\nwhile True:\n    pass')
            page.locator('#runStandaloneScript').click()
            expect(page.locator('#standaloneScriptLog')).to_contain_text('python-loop-entered', timeout=60000)
            page.locator('#stopStandaloneScript').click()
            expect(page.locator('#standaloneScriptStatus')).to_have_attribute('data-state', 'stopped', timeout=5000)
            assert 'stopLeak' not in primary()
            passed('the Stop button terminates a CPU-bound Python loop while leaving the page responsive and discarding its writes')

            saved_before = saved()
            page.reload(wait_until='domcontentloaded')
            ready()
            restored = saved()
            assert restored['scripts'] == saved_before['scripts']
            open_script(actions)
            run()
            assert output() == 39
            open_script(py_function)
            run()
            assert output()['total'] == 15
            for width, height in [(390, 844), (320, 740)]:
                page.set_viewport_size({'width': width, 'height': height})
                close_mobile_sidebar()
                expect(page.locator('#runStandaloneScript')).to_be_in_viewport()
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                capture('python-function-' + str(width))
            page.set_viewport_size({'width': 1440, 'height': 1000})
            page.locator('#dataActions').click()
            with page.expect_download() as download:
                page.get_by_role('menuitem', name='全体エクスポート', exact=True).click()
            backup = out / 'library-workspace.json'
            download.value.save_as(backup)
            whole = json.loads(backup.read_text(encoding='utf-8'))
            assert whole['workspace']['scripts'] == saved()['scripts']
            assert any(item['kind'] == 'module' and item['mode'] == 'python' for item in whole['workspace']['scripts'] if 'kind' in item)
            assert len(relation_entries(whole['workspace'])) == 1
            passed('reload and full backup retain function parameters, both module languages, no-code calls and relation reuse')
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
        result = {'ok': completed, 'mode': 'native Chromium HTTP', 'page_errors': errors, 'native_dialogs': dialogs,
                  'checks': checks, 'screenshots': screenshots, 'errors': errors, 'dialogs': dialogs,
                  'crashes': crashes, 'metrics': metrics, 'received': received}
        (out / 'results.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
        print('ARTIFACTS ' + str(out), flush=True)


if __name__ == '__main__':
    main()
