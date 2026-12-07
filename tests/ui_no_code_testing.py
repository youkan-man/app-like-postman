"""No-code API tests are edited in Chromium, sent over HTTP and restored from storage.

Only the initial HTTP request collection is imported. Test steps, assertions,
extraction and case data are configured through the same UI a user operates.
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
from urllib.parse import parse_qs, urlsplit
import xml.etree.ElementTree as ET

from playwright.sync_api import expect, sync_playwright
from test_proxy import proxy, start_server
from ui_standalone_scripts import READ_WORKSPACE
from relation_ui_helpers import relation_entries


def main():
    if os.environ.get('MINIPOST_INLINE_TEST') == '1':
        raise RuntimeError('No-code acceptance requires native Chromium over real HTTP')
    out = Path(os.environ.get('ARTIFACT_DIR', tempfile.mkdtemp(prefix='minipost-no-code-'))) / 'no-code-testing'
    out.mkdir(parents=True, exist_ok=True)
    received, received_lock = [], Lock()

    class APIHandler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def handle_request(self):
            parsed = urlsplit(self.path)
            body = self.rfile.read(int(self.headers.get('Content-Length', '0')))
            query = parse_qs(parsed.query)
            with received_lock:
                received.append({'method': self.command, 'path': parsed.path, 'query': query,
                                 'authorization': self.headers.get('Authorization'), 'body': body.decode('utf-8')})
            if parsed.path == '/login':
                mode = query.get('mode', [''])[0]
                payload, status = {'token': 'valid-token' if mode == 'valid' else 'expired-token', 'mode': mode}, 200
            elif parsed.path == '/account':
                authorized = self.headers.get('Authorization') == 'Bearer valid-token'
                payload = {'name': 'Alice' if authorized else 'Denied', 'allowed': authorized,
                           'items': [{'id': 7}], 'zero': 0, 'nullable': None}
                status = 200 if authorized else 401
            else:
                payload, status = {'error': 'not_found'}, 404
            output = json.dumps(payload, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(output)))
            self.end_headers()
            try:
                self.wfile.write(output)
            except (BrokenPipeError, ConnectionResetError):
                pass

        do_GET = do_POST = handle_request

    app, app_url = None, os.environ.get('MINIPOST_REMOTE_URL')
    if app_url:
        port = int(os.environ.get('LOCAL_RELAY_VM_BROWSER_PORT') or '18081')
        receiver = ThreadingHTTPServer(('0.0.0.0', port), APIHandler)
        Thread(target=receiver.serve_forever, daemon=True).start()
        target = f'http://{os.environ["LOCAL_RELAY_VM_BROWSER_IP"]}:{port}'
    else:
        receiver, target = start_server(APIHandler)
        app, app_url = start_server(proxy.Handler)

    settings = {'timeout_ms': 10000, 'verify_tls': False, 'follow_redirects': True}
    workspace = {'version': 2, 'collections': [{'_mpId': 'api-tests', 'info': {'name': 'Account API'}, 'item': [
        {'_mpId': 'http-login', 'name': 'Login', 'settings': settings,
         'request': {'method': 'POST', 'url': target + '/login?mode={{mode}}', 'header': []}},
        {'_mpId': 'http-account', 'name': 'Account', 'settings': settings,
         'request': {'method': 'GET', 'url': target + '/account',
                     'header': [{'key': 'Authorization', 'value': 'Bearer {{token}}', 'disabled': False}]}}
    ]}], 'environments': [], 'environmentId': '', 'globals': [], 'tabs': [], 'history': [],
        'scripts': [], 'scriptData': {}, 'scriptBindings': {}, 'relations': [], 'relationRuns': [],
        'collapsed': [], 'theme': 'light'}
    checks, screenshots, errors, dialogs, metrics = [], [], [], [], []
    page, completed = None, False

    def passed(message):
        checks.append(message)
        print('PASS ' + message, flush=True)

    @contextmanager
    def failure_evidence():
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
        with sync_playwright() as playwright, failure_evidence():
            browser = playwright.chromium.launch(executable_path=os.environ.get('CHROMIUM') or shutil.which('chromium'),
                                                 headless=True, args=['--no-sandbox'])
            page = browser.new_page(viewport={'width': 1440, 'height': 1000}, accept_downloads=True)
            page.set_default_timeout(10000)
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('dialog', lambda dialog: (dialogs.append(dialog.message), dialog.dismiss()))

            def ready():
                expect(page.locator('#connectionStatus')).to_contain_text('connected')
                expect(page.locator('#saveState')).not_to_have_text('ローカルデータを読込中…')

            def saved():
                expect(page.locator('#saveState')).to_have_text('ローカルに保存済み')
                return page.evaluate(READ_WORKSPACE)

            def primary_rows():
                return page.evaluate("JSON.parse(sessionStorage.getItem('minipost.primary.v1') || '[]')")

            def sidebar(kind='collections'):
                # matchMedia updates the workbench on the next rendering turn.
                # After a phone/desktop resize, wait for that application update
                # before toggling; a stale expanded value can otherwise close an
                # already-open desktop sidebar.
                page.wait_for_function("document.querySelector('#navigation').getAttribute('role') === (matchMedia('(max-width: 820px)').matches ? 'dialog' : 'region')")
                category = page.locator(f'#sidebarTabs [data-sidebar="{kind}"]')
                if not category.is_visible():
                    page.locator('#toggleSidebar').click()
                expect(category).to_be_visible()
                category.click()

            def choose(item_id):
                sidebar()
                page.locator(f'[data-item-id="{item_id}"] .tree-open').click()
                if page.locator('#navClose').is_visible() and page.locator('#toggleSidebar').get_attribute('aria-expanded') == 'true':
                    page.locator('#navClose').click()

            def capture(name):
                expect(page.locator('#toast')).to_be_hidden(timeout=12000)
                page.screenshot(path=str(out / (name + '.png')), full_page=True)
                screenshots.append(name + '.png')

            def add_step(kind):
                page.locator('#addRelationStep').click()
                page.get_by_role('menuitem', name=kind, exact=True).click()
                return page.locator('#relationSteps > .relation-step').last

            def run_relation(status='succeeded'):
                page.locator('#send').click()
                expect(page.locator('#relationRunLog')).to_have_attribute('data-run-status', status, timeout=30000)
                expect(page.locator('#send')).to_contain_text('実行')
                value = saved()['relationRuns'][-1]
                assert value['status'] == status, value
                return value

            def relation():
                return next(entry['relation'] for entry in relation_entries(saved()) if entry['owner']['name'] == 'Account acceptance')

            def rule_row(scope, index=0):
                return scope.locator('.nc-assertion-table tbody tr').nth(index)

            def configure_rule(scope, index, *, name, source='response', path='/status', operator='eq', value='200', value_type='number'):
                row = rule_row(scope, index)
                # These fields are visible, labelled controls in the assertion table.
                prefix = f'検証 {index+1} の'
                row.get_by_label(prefix + '名前', exact=True).fill(name)
                row.get_by_label(prefix + '参照元', exact=True).select_option(source)
                row.get_by_label(prefix + '項目', exact=True).fill(path)
                row.get_by_label(prefix + '比較', exact=True).select_option(operator)
                if operator not in ['exists', 'missing', 'empty', 'notEmpty']:
                    if operator == 'type':
                        row.get_by_label(prefix + '期待する型', exact=True).select_option(value)
                    else:
                        row.get_by_label(prefix + '期待値の型', exact=True).select_option(value_type)
                        if value_type == 'boolean':
                            row.get_by_label(prefix + '期待値', exact=True).select_option(value)
                        elif value_type != 'null':
                            row.get_by_label(prefix + '期待値', exact=True).fill(value)
                return row

            page.goto(app_url, wait_until='domcontentloaded')
            ready()
            page.locator('#import').click()
            page.get_by_label('インポートJSON', exact=True).fill(json.dumps({'kind': 'minipost.workspace', 'version': 1, 'workspace': workspace}))
            page.locator('#modalSubmit').click()
            expect(page.locator('#modalTitle')).to_contain_text('全体バックアップ')
            with page.expect_navigation(wait_until='domcontentloaded'):
                page.locator('#modalSubmit').click()
            ready()

            # Existing duplicate/inactive variable rows must survive temporary case bindings.
            sidebar('environments')
            page.locator('[data-scope="primary"] .tree-open').click()
            for index, (key, value) in enumerate([('mode', 'outside-run'), ('mode', 'inactive-original'), ('unrelated', 'keep')], 1):
                page.locator('#addTab').click()
                page.get_by_role('menuitem', name='一次変数を追加', exact=True).click()
                page.get_by_label(f'Key {index}', exact=True).fill(key)
                page.get_by_label(f'Value {index}', exact=True).fill(value)
            page.get_by_label('行 2 を有効にする', exact=True).uncheck()
            baseline_rows = primary_rows()
            assert len(baseline_rows) == 3

            sidebar('scripts')
            page.locator('#sidebarAdd').click()
            page.get_by_role('menuitem', name='スクリプトを作成', exact=True).click()
            page.locator('#modal').get_by_label('スクリプト名', exact=True).fill('Typed setup')
            page.locator('#modalSubmit').click()
            expect(page.get_by_label('スクリプトの編集形式', exact=True)).to_have_value('actions')
            script_id = next(script['id'] for script in saved()['scripts'] if script['name'] == 'Typed setup')
            page.get_by_label('追加する操作', exact=True).select_option('set')
            page.get_by_role('button', name='操作を追加', exact=True).click()
            page.get_by_label('操作 1 の保存先', exact=True).select_option('data')
            page.get_by_label('操作 1 の変数名', exact=True).fill('preparedValue')
            page.get_by_label('操作 1 の値の型', exact=True).select_option('json')
            page.get_by_label('操作 1 の値', exact=True).fill('{"count":0,"enabled":false}')
            page.get_by_label('追加する操作', exact=True).select_option('assert')
            page.get_by_role('button', name='操作を追加', exact=True).click()
            script_checks = page.locator('.nc-action[data-action-type="assert"]')
            configure_rule(script_checks, 0, name='Typed zero', source='data', path='preparedValue.count', value='0')
            script_checks.get_by_role('button', name='検証条件を追加', exact=True).click()
            configure_rule(script_checks, 1, name='Typed false', source='data', path='preparedValue.enabled', value='false', value_type='boolean')
            page.locator('#runStandaloneScript').click()
            expect(page.locator('#standaloneScriptStatus')).to_have_attribute('data-state', 'success', timeout=15000)
            expect(page.locator('#standaloneScriptChecks .nc-result-table tbody tr')).to_have_count(2)
            assert saved()['scriptData']['preparedValue'] == {'count': 0, 'enabled': False}
            assert next(script for script in saved()['scripts'] if script['id'] == script_id)['source'] == ''
            passed('a saved no-code script executes form-built typed assignments and multiple checks in the real isolated Worker')
            capture('script-actions-desktop')
            page.get_by_label('操作 1 の値', exact=True).fill('{"count":2,"enabled":false}')
            page.locator('#runStandaloneScript').click()
            expect(page.locator('#standaloneScriptStatus')).to_have_attribute('data-state', 'error', timeout=15000)
            expect(page.locator('#standaloneScriptChecks [data-passed="false"]')).to_have_count(1)
            expect(page.locator('#standaloneScriptChecks [data-passed="true"]')).to_have_count(1)
            assert saved()['scriptData']['preparedValue'] == {'count': 0, 'enabled': False}
            passed('a no-code script records every failed/passed check and rolls back its pending shared-data change on assertion failure')
            capture('script-failure-desktop')
            page.get_by_label('操作 1 の値', exact=True).fill('{"count":0,"enabled":false}')
            for width, height in [(390, 844), (320, 740)]:
                page.set_viewport_size({'width': width, 'height': height})
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                expect(page.locator('#runStandaloneScript')).to_be_in_viewport()
                capture('script-actions-' + str(width))
            page.set_viewport_size({'width': 1440, 'height': 1000})

            # The same empty-source action script must run as an ordinary HTTP hook.
            choose('http-login')
            page.locator('#editorTabs [data-editor="scripts"]').click()
            page.locator('#script-tab-after').click()
            page.get_by_label('受信後に実行するスクリプト', exact=True).select_option(script_id)
            expect(page.locator('#script-panel-after .nc-action-editor')).to_be_visible()
            page.locator('#send').click()
            expect(page.locator('#responseStatus')).to_contain_text('200', timeout=15000)
            expect(page.locator('#send')).to_contain_text('送信')
            expect(page.locator('#response-tab-tests')).to_be_visible()
            page.locator('#response-tab-tests').click()
            hook_checks = page.locator('#responseContent .nc-result-table tbody tr')
            expect(hook_checks).to_have_count(2)
            expect(hook_checks.nth(0).locator('td').nth(2)).to_have_text('0')
            expect(hook_checks.nth(0).locator('td').nth(3)).to_have_text('0')
            expect(hook_checks.nth(1).locator('td').nth(2)).to_have_text('false')
            expect(hook_checks.nth(1).locator('td').nth(3)).to_have_text('false')
            # The code editor's fixed flex basis must not let action controls
            # overflow their panel and overlap the execution log that follows.
            def hook_layout():
                return page.evaluate('''() => {
                    const panel = document.querySelector('#script-panel-after');
                    const embedded = panel.querySelector('.embedded-script-editor');
                    const actions = embedded.querySelector('.nc-action-editor');
                    const log = document.querySelector('#scriptLog');
                    const fields = panel.closest('.editor-section-body');
                    const rect = element => {const r = element.getBoundingClientRect(); return {top:r.top,bottom:r.bottom,height:r.height};};
                    return {panel:rect(panel),embedded:rect(embedded),actions:rect(actions),
                        lastAction:rect(actions.querySelector('.nc-action:last-child')),log:rect(log),
                        scrollHeight:fields.scrollHeight,clientHeight:fields.clientHeight,overflow:getComputedStyle(fields).overflowY};
                }''')

            expect(page.locator('#scriptLog')).to_contain_text('PASS Typed zero')
            for width, height, suffix in [(1440, 1000, 'desktop'), (390, 844, '390')]:
                page.set_viewport_size({'width': width, 'height': height})
                page.locator('#script-panel-after').evaluate('panel => panel.closest(".editor-section-body").scrollTop = 0')
                page.evaluate('() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
                geometry = hook_layout()
                assert geometry['actions']['height'] > 100, geometry
                assert geometry['embedded']['bottom'] >= geometry['actions']['bottom'] - 1, geometry
                assert geometry['panel']['bottom'] >= geometry['embedded']['bottom'] - 1, geometry
                assert geometry['log']['top'] >= max(geometry['panel']['bottom'], geometry['actions']['bottom'], geometry['lastAction']['bottom']) - 1, geometry
                assert geometry['overflow'] in ('auto', 'scroll') and geometry['scrollHeight'] > geometry['clientHeight'], geometry
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), width
                capture('http-hook-checks-' + suffix)
                page.locator('#scriptLog').scroll_into_view_if_needed()
                expect(page.locator('#scriptLog')).to_be_in_viewport()
                capture('http-hook-log-' + suffix)
            page.set_viewport_size({'width': 1440, 'height': 1000})
            page.locator('#script-panel-after').evaluate('panel => panel.closest(".editor-section-body").scrollTop = 0')
            assert saved()['collections'][0]['item'][0]['request']['_minipost']['afterScriptId'] == script_id
            passed('an action script selected as an HTTP after-hook runs and exposes typed expected/actual values in the response test tab')
            page.get_by_label('受信後に実行するスクリプト', exact=True).select_option('')
            # The received HTTP response remains available to the extraction picker.
            sidebar()
            page.locator('[data-item-id="http-account"]').click(button='right')
            page.get_by_role('menuitem', name='リレーション', exact=True).click()
            page.get_by_label('追加する名前', exact=True).fill('Account acceptance')
            page.locator('#modalSubmit').click()
            expect(page.locator('#requestType')).to_have_value('relation')
            owner = next(entry for entry in relation_entries(saved()) if entry['owner']['name'] == 'Account acceptance')
            relation_item_id = owner['owner']['_mpId']

            login = add_step('リクエスト')
            login.get_by_label('ステップ 1 のリクエスト', exact=True).select_option(json.dumps({'collectionId': 'api-tests', 'itemId': 'http-login'}, separators=(',', ':')))
            login.get_by_label('ステップ 1 の期待HTTPステータス', exact=True).fill('200')
            extraction = add_step('値を抽出')
            extraction.get_by_label('変数名', exact=True).fill('token')
            extraction.get_by_role('button', name='レスポンス要素を選択', exact=True).click()
            expect(page.locator('#modalTitle')).to_have_text('レスポンス要素を選択')
            page.locator('.metadata-row[data-path="/body/token"]').click()
            page.locator('#modalSubmit').click()
            assert relation()['steps'][1]['assignments'][0]['path'] == '/body/token'
            account = add_step('リクエスト')
            account.get_by_label('ステップ 3 のリクエスト', exact=True).select_option(json.dumps({'collectionId': 'api-tests', 'itemId': 'http-account'}, separators=(',', ':')))
            account.get_by_label('ステップ 3 の期待HTTPステータス', exact=True).fill('{{expectedStatus}}')
            checks_step = add_step('検証')
            configure_rule(checks_step, 0, name='Account name', path='/body/name', value='{{expectedName}}', value_type='text')
            checks_step.get_by_role('button', name='検証条件を追加', exact=True).click()
            configure_rule(checks_step, 1, name='Zero preserved', path='/body/zero', value='0')
            checks_step.get_by_role('button', name='検証条件を追加', exact=True).click()
            configure_rule(checks_step, 2, name='Nullable exists', path='/body/nullable', operator='exists')
            reused = add_step('スクリプト')
            reused.get_by_label('ステップ 5 のスクリプト', exact=True).select_option(script_id)
            expect(reused.locator('.nc-action-editor')).to_be_visible()
            assert [step.get('type', 'request') for step in relation()['steps']] == ['request', 'extract', 'request', 'assert', 'script']
            passed('the UI creates request, extraction and typed assertion steps; a real response element selects the token path')

            page.locator('#relationTestData').click()
            page.get_by_label('試験データCSV', exact=True).set_input_files({'name': 'cases.csv', 'mimeType': 'text/csv',
                'buffer': b'mode,expectedStatus,expectedName\r\nvalid,200,Alice\r\nexpired,401,Denied\r\n'})
            expect(page.get_by_label('行 2 の expectedStatus', exact=True)).to_have_value('401')
            page.get_by_label('行 1 のケース名', exact=True).fill('Successful login')
            page.get_by_label('行 2 のケース名', exact=True).fill('Expired token')
            with page.expect_download() as download:
                page.get_by_role('button', name='CSV保存', exact=True).click()
            csv_path = out / 'cases-export.csv'
            download.value.save_as(csv_path)
            assert csv_path.read_text(encoding='utf-8-sig').splitlines() == ['mode,expectedStatus,expectedName', 'valid,200,Alice', 'expired,401,Denied']
            capture('test-data-desktop')
            page.locator('#modalSubmit').click()
            assert relation()['dataset']['rows'][1]['values']['expectedStatus'] == '401'
            passed('CSV imports editable cases, preserves case names and downloads the configured variable table')

            first_request = len(received)
            run = run_relation()
            assert [case['name'] for case in run['cases']] == ['Successful login', 'Expired token']
            assert all(case['status'] == 'succeeded' for case in run['cases'])
            assert run['summary']['assertions'] == {'passed': 14, 'failed': 0, 'total': 14}, run['summary']
            assert all(len(entry['assertions']) == 2 for entry in run['entries'] if entry['type'] == 'script')
            calls = received[first_request:]
            assert [call['path'] for call in calls] == ['/login', '/account', '/login', '/account'], calls
            assert calls[0]['query']['mode'] == ['valid'] and calls[2]['query']['mode'] == ['expired']
            assert calls[1]['authorization'] == 'Bearer valid-token'
            assert calls[3]['authorization'] == 'Bearer expired-token'
            assert [row for row in primary_rows() if row['key'] in ['mode', 'unrelated']] == baseline_rows
            assert not any(row['key'] in ['expectedStatus', 'expectedName'] for row in primary_rows())
            expect(page.locator('#relationRunLog')).to_contain_text('ケース 2/2 合格')
            passed('both success and expected 401 cases pass using extracted Bearer tokens; temporary case variables restore exact duplicate/inactive rows')
            passed('the same saved no-code script executes inside both relation cases and contributes its typed assertions to the combined report')
            capture('test-results-desktop')

            before_reload = relation()
            page.reload(wait_until='domcontentloaded')
            ready()
            choose(relation_item_id)
            assert relation() == before_reload
            run_relation()
            passed('steps, typed assertions and CSV case data persist and execute after a full browser reload')

            # Keep running all cases so every expectation and measurement remains visible.
            page.locator('#relationTools').get_by_role('button', name='実行設定', exact=True).click()
            page.get_by_label('エラーで停止', exact=True).uncheck()
            page.locator('#modalSubmit').click()
            page.locator('#relationTestData').click()
            page.get_by_label('行 2 の expectedName', exact=True).fill('Unexpected name')
            page.locator('#modalSubmit').click()
            failed = run_relation('completed_with_errors')
            assert failed['summary']['assertions'] == {'passed': 13, 'failed': 1, 'total': 14}, failed['summary']
            failed_entry = next(entry for entry in failed['entries'] if entry['status'] == 'failed')
            assert len(failed_entry['assertions']) == 3
            failed_check = next(check for check in failed_entry['assertions'] if not check['passed'])
            assert failed_check['expected'] == 'Unexpected name' and failed_check['actual'] == 'Denied'
            expect(page.locator('#relationRunLog')).to_contain_text('Unexpected name')
            expect(page.locator('#relationRunLog')).to_contain_text('Denied')
            expect(page.locator('#relationRunLog')).to_contain_text('不合格 1')
            passed('an intentionally wrong JSON expectation records failure while later conditions and the other case retain their verdicts')
            capture('failed-expectation-desktop')

            page.get_by_role('button', name='試験結果を保存', exact=True).click()
            with page.expect_download() as download:
                page.get_by_role('menuitem', name='JSON', exact=True).click()
            json_path = out / 'test-results.json'
            download.value.save_as(json_path)
            report = json.loads(json_path.read_text(encoding='utf-8'))
            assert report['format'] == 'minipost-test-report' and report['run']['id'] == failed['id']
            page.get_by_role('button', name='試験結果を保存', exact=True).click()
            with page.expect_download() as download:
                page.get_by_role('menuitem', name='JUnit XML', exact=True).click()
            xml_path = out / 'test-results.xml'
            download.value.save_as(xml_path)
            xml = ET.parse(xml_path).getroot()
            assert xml.attrib['failures'] == '1'
            assert any('Unexpected name' in (node.text or '') and 'Denied' in (node.text or '') for node in xml.findall('.//failure'))
            passed('JSON and JUnit downloads preserve the observed failed check, expectation and actual value without another API execution')

            for width, height in [(1440, 1000), (390, 844), (320, 740)]:
                page.set_viewport_size({'width': width, 'height': height})
                expect(page.locator('#send')).to_be_in_viewport()
                expect(page.locator('#addRelationStep')).to_be_in_viewport()
                expect(page.locator('#relationTestData')).to_be_in_viewport()
                measurement = page.evaluate('''() => ({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,
                  editorWidth:document.querySelector('#editorContent').getBoundingClientRect().width,
                  responseWidth:document.querySelector('#responseContent').getBoundingClientRect().width})''')
                metrics.append(measurement)
                assert measurement['scrollWidth'] <= width, measurement
                capture('test-results-' + str(width))
                page.locator('#relationTestData').click()
                expect(page.locator('#modalSubmit')).to_be_in_viewport()
                expect(page.get_by_label('試験データを使用', exact=True)).to_be_in_viewport()
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                capture('test-data-' + str(width))
                page.locator('#cancelModal').click()
            passed('1440, 390 and 320px layouts keep execution/data controls visible and confine wide tables to their own scrolling areas')

            page.set_viewport_size({'width': 1440, 'height': 1000})
            wait_step = add_step('待機')
            wait_id = wait_step.get_attribute('data-step-id')
            wait_step.get_by_label('待機 ms', exact=True).fill('10000')
            for index in range(6, 1, -1):
                page.locator(f'[data-step-id="{wait_id}"]').get_by_role('button', name=f'ステップ {index} を上へ', exact=True).click()
            baseline_mode = [row for row in primary_rows() if row['key'] == 'mode']
            first_request = len(received)
            page.locator('#send').click()
            expect(page.locator('#send')).to_contain_text('停止')
            page.wait_for_function("JSON.parse(sessionStorage.getItem('minipost.primary.v1') || '[]').some(row => row.key === 'mode' && row.value === 'valid' && row.enabled !== false)")
            page.locator('#send').click()
            expect(page.locator('#relationRunLog')).to_have_attribute('data-run-status', 'cancelled', timeout=5000)
            expect(page.locator('#send')).to_contain_text('実行')
            assert [row for row in primary_rows() if row['key'] == 'mode'] == baseline_mode
            assert not any(row['key'] in ['expectedStatus', 'expectedName'] for row in primary_rows())
            assert len(received) == first_request
            assert saved()['relationRuns'][-1]['status'] == 'cancelled'
            passed('Stop cancels a pending case before HTTP and restores temporary values, duplicate rows and disabled flags')
            capture('cancelled-case-desktop')

            assert not errors, errors
            assert not dialogs, dialogs
            completed = True
            browser.close()
    finally:
        receiver.shutdown()
        receiver.server_close()
        if app:
            app.shutdown()
            app.server_close()
        result = {'ok': completed, 'mode': 'native Chromium HTTP', 'page_errors': errors, 'native_dialogs': dialogs,
                  'completed': completed, 'transport': 'native-http', 'checks': checks, 'screenshots': screenshots,
                  'errors': errors, 'dialogs': dialogs, 'metrics': metrics, 'received': received}
        (out / 'results.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
        print('ARTIFACTS ' + str(out), flush=True)


if __name__ == '__main__':
    main()
