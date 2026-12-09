"""Author, execute and diagnose a real HTTP test plan through native controls.

Only saved API/environment fixtures are imported. Bulk creation, case selection,
CSV editing, retry/poll settings, filtering and failed-pair reruns use the UI.
The receiver records actual requests; no application runtime or storage is replaced.
"""
from __future__ import annotations

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import tempfile
from threading import Lock, Thread, Event
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from test_proxy import proxy, start_server
from ui_live_scroll import VISIBLE_POINT
from ui_standalone_scripts import READ_WORKSPACE


def main():
    if os.environ.get('MINIPOST_INLINE_TEST') == '1':
        raise RuntimeError('Test-plan acceptance requires native Chromium over real HTTP')
    out = Path(os.environ.get('ARTIFACT_DIR', tempfile.mkdtemp(prefix='minipost-test-plan-'))) / 'test-plan'
    out.mkdir(parents=True, exist_ok=True)
    received, lock, counts, extra_never, poll_reading = [], Lock(), {}, Event(), Event()

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def serve(self):
            path = urlsplit(self.path).path
            raw = self.rfile.read(int(self.headers.get('Content-Length', '0'))).decode('utf-8')
            data = json.loads(raw) if raw else {}
            with lock:
                counts[path] = counts.get(path, 0) + 1
                attempt = counts[path]
                received.append({'path': path, 'body': data, 'raw': raw, 'attempt': attempt,
                                 'header': self.headers.get('X-Scenario')})
                if path == '/never' and attempt > 1:
                    extra_never.set()
            status, kind = 200, 'application/json; charset=utf-8'
            if path == '/seed':
                payload = {**data, 'token': data['env'] + '-' + data['case'] + '-token'}
            elif path == '/verify':
                ok = not (data['env'] == 'stage' and data['case'] == 'B' and data['expected'] == 'bad')
                payload = {**data, 'ok': ok, 'detail': data['env'] + '/' + data['case'] + ('/success' if ok else '/failure')}
            elif path == '/flaky':
                status = 503 if attempt == 1 else 200
                payload = {'attempt': attempt, 'ok': status == 200, 'detail': 'retry-' + str(attempt),
                           'markup': '<img src="http://127.0.0.1/report-leak"><script>window.reportExecuted=true</script>'}
            elif path in ('/poll', '/never'):
                if path == '/poll' and attempt == 2:
                    poll_reading.wait(10)
                payload = {'attempt': attempt, 'state': 'ready' if path == '/poll' and attempt >= 3 else 'waiting',
                           'trace': [f'POLL {index:03d} readable response content' for index in range(180)]}
            elif path == '/mutated':
                payload = {'wire': 'original'}
            elif path == '/large':
                kind, payload = 'text/plain', 'LARGE-BEGIN\n' + 'A' * 70000 + '\nLARGE-END'
            else:
                status, payload = 404, {'error': path}
            body = (payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False, indent=2)).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', kind)
            self.send_header('X-Case-Evidence', data.get('env', path) + ':' + data.get('case', str(attempt)))
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        do_GET = serve
        do_POST = serve

    app, app_url = None, os.environ.get('MINIPOST_REMOTE_URL')
    if app_url:
        receiver = ThreadingHTTPServer(('0.0.0.0', int(os.environ.get('LOCAL_RELAY_VM_BROWSER_PORT') or '18081')), Receiver)
        Thread(target=receiver.serve_forever, daemon=True).start()
        target = f'http://{os.environ["LOCAL_RELAY_VM_BROWSER_IP"]}:{receiver.server_port}'
    else:
        receiver, target = start_server(Receiver)
        app, app_url = start_server(proxy.Handler)
    settings = {'timeout_ms': 10000, 'verify_tls': False, 'follow_redirects': True}

    def request(identifier, name, path, raw=None, actions=None):
        value = {'method': 'POST' if raw is not None else 'GET', 'url': target + path,
                 'header': [{'key': 'Content-Type', 'value': 'application/json'},
                            {'key': 'X-Scenario', 'value': '{{environment}}/{{caseKey}}' if raw is not None else 'diagnostic'}]}
        if raw is not None:
            value['body'] = {'mode': 'raw', 'raw': raw, 'options': {'raw': {'language': 'json'}}}
        if actions:
            value['_minipost'] = {'afterMode': 'actions', 'afterActions': actions}
        return {'_mpId': identifier, 'name': name, 'settings': settings, 'request': value}

    extracts = [{'id': 'extract-' + key, 'type': 'extract', 'target': 'primary', 'key': key,
                 'source': 'response', 'path': path, 'value': '', 'valueType': 'text', 'missing': 'error'}
                for key, path in [('flowToken', '/body/token'), ('carry', '/body/case')]]
    seed = request('seed', 'Seed case', '/seed', '{"case":"{{caseKey}}","env":"{{environment}}","carry":"{{carry}}"}', extracts)
    verify = request('verify', 'Verify case', '/verify', '{"case":"{{caseKey}}","env":"{{environment}}","expected":"{{expected}}","flowToken":"{{flowToken}}","carry":"{{carry}}"}')
    initial = {'version': 2, 'collections': [{'_mpId': 'plan-api', 'info': {'name': 'Plan API'}, 'item': [
        {'_mpId': 'targets', 'name': 'Targets', 'item': [seed, verify]},
        {'_mpId': 'diagnostics', 'name': 'Diagnostics', 'item': [
            request('flaky', 'Flaky status', '/flaky'), request('poll', 'Job status', '/poll'),
            request('mutated', 'Mutated response', '/mutated', actions=[{'id': 'change-wire', 'type': 'responseEdit', 'part': 'json', 'key': '/wire', 'source': 'literal', 'valueType': 'text', 'value': 'processed'}]),
            request('large', 'Large response', '/large')]}]}],
        'environments': [{'id': identity, 'name': name, 'values': [{'key': 'environment', 'value': value}, {'key': 'carry', 'value': 'baseline'}]}
                         for identity, name, value in [('stage-env', 'Staging', 'stage'), ('qa-env', 'QA', 'qa')]],
        'environmentId': 'stage-env', 'globals': [], 'tabs': [], 'history': [], 'scripts': [], 'scriptData': {},
        'scriptBindings': {}, 'relations': [], 'relationRuns': [], 'collapsed': [], 'theme': 'light'}
    checks, screenshots, errors, dialogs, crashes = [], [], [], [], []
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
                    page.screenshot(path=str(out / 'failure.png'))
                    screenshots.append('failure.png')
                    (out / 'failure-dom.txt').write_text(page.locator('body').inner_text(), encoding='utf-8')
                except Exception:
                    pass
            raise

    try:
        with sync_playwright() as playwright, evidence():
            browser = playwright.chromium.launch(executable_path=os.environ.get('CHROMIUM') or shutil.which('chromium'), headless=True, args=['--no-sandbox'])
            page = browser.new_page(viewport={'width': 1440, 'height': 1000}, accept_downloads=True)
            page.set_default_timeout(12000)
            page.on('pageerror', lambda error: errors.append({'message': str(error), 'stack': error.stack}))
            page.on('dialog', lambda dialog: (dialogs.append(dialog.message), dialog.dismiss()))
            page.on('crash', lambda: crashes.append('page crashed'))

            def ready():
                expect(page.locator('#connectionStatus')).to_contain_text('connected')
                expect(page.locator('#saveState')).not_to_have_text('ローカルデータを読込中…')

            def stored():
                expect(page.locator('#saveState')).to_have_text('ローカルに保存済み')
                return page.evaluate(READ_WORKSPACE)

            def sidebar(kind='collections'):
                page.wait_for_function("document.querySelector('#navigation').getAttribute('role') === (matchMedia('(max-width: 820px)').matches ? 'dialog' : 'region')")
                tab = page.locator(f'#sidebarTabs [data-sidebar="{kind}"]')
                if not tab.is_visible():
                    page.locator('#toggleSidebar').click()
                tab.click()

            def close_sidebar():
                if page.locator('#navClose').is_visible():
                    page.locator('#navClose').click()

            def choose(identifier):
                sidebar()
                page.locator(f'[data-item-id="{identifier}"] .tree-open').click()
                close_sidebar()

            def relation(name):
                def walk(items):
                    for item in items:
                        if item.get('request', {}).get('type') == 'relation' and item['name'] == name:
                            return item
                        found = walk(item.get('item', []))
                        if found:
                            return found
                result = walk(stored()['collections'][0]['item'])
                assert result, name
                return result

            def create_test(name, folder='targets', names=None):
                sidebar()
                page.locator(f'[data-item-id="{folder}"]').click(button='right')
                page.get_by_role('menuitem', name='一括試験を作成', exact=True).click()
                expect(page.locator('#modalTitle')).to_have_text('一括試験を作成')
                page.get_by_label('試験名', exact=True).fill(name)
                if names is not None:
                    page.get_by_role('button', name='選択を解除', exact=True).click()
                    for label in names:
                        page.get_by_label('Plan API / Diagnostics / ' + label + ' を試験に追加', exact=True).check()

            def finish_test(name):
                page.locator('#modalSubmit').click()
                expect(page.locator('#modal')).to_be_hidden()
                close_sidebar()
                expect(page.locator('#requestType')).to_have_value('relation')
                return relation(name)

            def run(state='succeeded'):
                page.locator('#send').click()
                expect(page.locator('#relationRunLog')).to_have_attribute('data-run-status', state, timeout=60000)
                return stored()['relationRuns'][-1]

            def capture(name):
                expect(page.locator('#toast')).to_be_hidden(timeout=12000)
                page.screenshot(path=str(out / name))
                screenshots.append(name)

            def policy(mode, attempts=3, delay=0):
                page.locator('.request-policy summary').click()
                page.get_by_label('ステップ 1 の再試行・完了待ち', exact=True).select_option(mode)
                page.get_by_label('ステップ 1 の最大試行回数', exact=True).fill(str(attempts))
                page.get_by_label('ステップ 1 の試行間隔 ms', exact=True).fill(str(delay))
                page.get_by_label('ステップ 1 の全試行の制限時間 ms', exact=True).fill('20000')
                page.get_by_label('ステップ 1 の期待HTTPステータス', exact=True).fill('200')

            def response_body():
                return page.locator('#modal [data-evidence-message="response"] .relation-evidence-body')

            page.goto(app_url, wait_until='domcontentloaded')
            ready()
            page.locator('#import').click()
            page.get_by_label('インポートJSON', exact=True).fill(json.dumps({'kind': 'minipost.workspace', 'version': 1, 'workspace': initial}))
            page.locator('#modalSubmit').click()
            expect(page.locator('#modalTitle')).to_contain_text('全体バックアップ')
            with page.expect_navigation(wait_until='domcontentloaded'):
                page.locator('#modalSubmit').click()
            ready()

            create_test('Matrix acceptance')
            expect(page.locator('.test-builder-selected strong')).to_have_text(['1. Seed case', '2. Verify case'])
            page.get_by_role('button', name='Verify case を上へ', exact=True).click()
            expect(page.locator('.test-builder-selected strong')).to_have_text(['1. Verify case', '2. Seed case'])
            page.get_by_role('button', name='Verify case を下へ', exact=True).click()
            suite = finish_test('Matrix acceptance')
            assert [step['itemId'] for step in suite['request']['relation']['steps']] == ['seed', 'verify']
            assert suite['request']['relation']['testPlan']['enabled'] is True
            verify_step = page.locator('#relationSteps > .relation-step').nth(1)
            verify_step.get_by_label('ステップ 2 の期待HTTPステータス', exact=True).fill('200')
            verify_step.get_by_label('追加する検証', exact=True).select_option('body')
            verify_step.get_by_role('button', name='検証条件を追加', exact=True).click()
            verify_step.get_by_label('検証 1 の名前', exact=True).fill('Case accepted')
            verify_step.get_by_label('検証 1 の項目', exact=True).fill('/body/ok')
            verify_step.get_by_label('検証 1 の期待値の型', exact=True).select_option('boolean')
            verify_step.get_by_label('検証 1 の期待値', exact=True).select_option('true')
            passed('folder APIs become an ordered saved test through the bulk builder and a visible typed assertion')

            page.locator('#relationTestData').click()
            page.get_by_label('試験データCSV', exact=True).set_input_files({'name': 'matrix.csv', 'mimeType': 'text/csv', 'buffer': b'caseKey,expected\r\nA,ok\r\nB,bad\r\nC,unused\r\n'})
            for index, name in enumerate(['Case A', 'Case B', 'Not selected'], 1):
                page.get_by_label(f'行 {index} のケース名', exact=True).fill(name)
            page.locator('#modalSubmit').click()
            page.locator('#relationTestPlan').click()
            page.get_by_label('試験環境 選択中の環境（Staging）', exact=True).uncheck()
            page.get_by_label('試験環境 Staging', exact=True).check()
            page.get_by_label('試験環境 QA', exact=True).check()
            page.get_by_label('有効なデータ行をすべて使用', exact=True).uncheck()
            page.get_by_label('試験データ 3. Not selected', exact=True).uncheck()
            expect(page.locator('.test-plan-queue li')).to_have_count(4)
            capture('matrix-plan-desktop.png')
            page.locator('#modalSubmit').click()
            first_run = run('completed_with_errors')
            assert len(first_run['testPlan']['units']) == 4 and first_run['summary']['cases']['failed'] == 1
            assert len(received) == 8 and all(record['body']['case'] != 'C' for record in received)
            assert all(record['body']['carry'] == 'baseline' for record in received if record['path'] == '/seed')
            assert all(record['body']['carry'] == record['body']['case'] and record['body']['flowToken'] == record['body']['env'] + '-' + record['body']['case'] + '-token' for record in received if record['path'] == '/verify')
            assert stored()['environments'] == initial['environments']
            primary = page.evaluate("JSON.parse(sessionStorage.getItem('minipost.primary.v1') || '[]')")
            assert not any(row['key'] in ('flowToken', 'carry', 'caseKey', 'expected') for row in primary)
            passed('two selected environments and two selected CSV rows execute four independent cases while steps share their own extracted values')
            capture('matrix-results-desktop.png')

            failed_case = next(value for value in first_run['cases'] if value['status'] == 'failed')
            assert failed_case['environmentId'] == 'stage-env' and failed_case['name'] == 'Case B'
            page.get_by_label('結果の環境', exact=True).select_option(json.dumps('stage-env'))
            page.get_by_label('結果のケース', exact=True).select_option(json.dumps(failed_case['rowId']))
            expect(page.locator('#relationRunLog tr[data-step-id]:visible')).to_have_count(2)
            page.get_by_role('button', name='失敗した処理のみ表示', exact=True).click()
            expect(page.locator('#relationRunLog tr[data-step-id]:visible')).to_have_count(1)
            page.locator('#relationRunLog tr[data-result-status="failed"] .relation-result-open').click()
            expect(response_body()).to_contain_text('stage/B/failure')
            expect(page.locator('#modal [data-evidence-message="request"] .relation-evidence-body')).to_contain_text('stage-B-token')
            expect(page.locator('#modal .relation-evidence-headers')).to_contain_text(['stage/B', 'stage:B'])
            assert 'qa/B/success' not in page.locator('#modal').inner_text()
            capture('failed-case-evidence-desktop.png')
            for width in [390, 320]:
                page.set_viewport_size({'width': width, 'height': 844})
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                expect(response_body()).to_contain_text('stage/B/failure')
                capture(f'failed-case-evidence-{width}.png')
            page.set_viewport_size({'width': 1440, 'height': 1000})
            page.locator('#closeModal').click()
            passed('environment and case filters intersect correctly and the failed case retains its own raw request, response and headers after later cases')

            page.locator('#relationTestData').click()
            page.get_by_label('行 2 の expected', exact=True).fill('ok')
            page.locator('#modalSubmit').click()
            history_id = next(value['id'] for value in stored()['history'] if value.get('relation_run', {}).get('id') == first_run['id'])
            page.reload(wait_until='domcontentloaded')
            ready()
            sidebar('history')
            page.locator(f'[data-history-id="{history_id}"] .history-open').click()
            close_sidebar()
            historical = page.locator('.sent-relation .relation-results')
            historical.get_by_role('button', name='失敗した処理のみ表示', exact=True).click()
            historical.locator('tr[data-result-status="failed"] .relation-result-open').click()
            expect(response_body()).to_contain_text('stage/B/failure')
            page.locator('#closeModal').click()
            before = len(received)
            historical.get_by_role('button', name='失敗ケースを再実行', exact=True).click()
            expect(page.locator('#relationRunLog')).to_have_attribute('data-run-status', 'succeeded', timeout=60000)
            second_run = stored()['relationRuns'][-1]
            assert second_run['retryParentRunId'] == first_run['id'] and len(second_run['cases']) == 1
            assert second_run['cases'][0]['testPlanUnitKey'] == failed_case['testPlanUnitKey']
            assert len(received) == before + 2 and received[-1]['body']['expected'] == 'ok'
            assert received[-1]['body']['env'] == 'stage' and received[-1]['body']['case'] == 'B'
            original = next(value for value in stored()['relationRuns'] if value['id'] == first_run['id'])
            assert original == first_run
            passed('after reload an immutable historical failure reruns only its exact environment/case pair with the latest edited data')

            create_test('Retry acceptance', folder='diagnostics', names=['Flaky status'])
            finish_test('Retry acceptance')
            policy('retry')
            retried = run()
            leaf = retried['entries'][0]
            assert [value['httpStatus'] for value in leaf['attempts']] == [503, 200]
            assert retried['summary']['assertions']['failed'] == 0 and counts['/flaky'] == 2
            page.locator('#relationRunLog .relation-result-open').click()
            expect(response_body()).to_contain_text('retry-2')
            page.get_by_role('button', name='1回目の送受信内容', exact=True).click()
            expect(response_body()).to_contain_text('retry-1')
            expect(page.locator('#modal .assertion-results tr[data-passed="false"]')).to_have_count(1)
            page.get_by_role('button', name='2回目の送受信内容', exact=True).click()
            expect(response_body()).to_contain_text('retry-2')
            capture('retry-attempts-desktop.png')
            page.locator('#closeModal').click()
            passed('GUI-configured retry recovers from a real 503 and retains each attempt without counting recovered checks as final failures')

            page.locator('#downloadResponse').click()
            with page.expect_download() as downloading:
                page.get_by_role('menuitem', name='HTMLレポート', exact=True).click()
            report_path = out / 'retry-report.html'
            downloading.value.save_as(report_path)
            report = browser.new_page(viewport={'width': 1440, 'height': 1000})
            report_requests = []
            report.on('request', lambda request: report_requests.append(request.url) if request.url.startswith(('http:', 'https:')) else None)
            report.on('pageerror', lambda error: errors.append({'message': str(error), 'stack': error.stack}))
            report.on('dialog', lambda dialog: (dialogs.append(dialog.message), dialog.dismiss()))
            report.goto(report_path.resolve().as_uri(), wait_until='load')
            expect(report.locator('h1')).to_have_text('Retry acceptance')
            expect(report.locator('details.entry')).to_have_count(1)
            report.locator('details.entry > summary').click()
            expect(report.locator('details.attempt')).to_have_count(2)
            report.locator('details.attempt > summary').first.click()
            expect(report.locator('details.attempt').first).to_contain_text('retry-1')
            expect(report.locator('details.attempt').first).to_contain_text('<img src=')
            assert report.locator('script, img, iframe').count() == 0
            assert report.evaluate('window.reportExecuted === undefined') and not report_requests
            report.screenshot(path=str(out / 'offline-report-desktop.png'))
            screenshots.append('offline-report-desktop.png')
            report.close()
            passed('the downloaded HTML report opens offline with both HTTP attempts, escaped response markup and no network requests')

            create_test('Poll acceptance', folder='diagnostics', names=['Job status'])
            poll_suite = finish_test('Poll acceptance')
            policy('poll', delay=1500)
            page.get_by_label('ステップ 1 の完了条件のパス', exact=True).fill('/body/state')
            page.get_by_label('ステップ 1 の完了条件の比較値', exact=True).fill('ready')
            page.locator('#send').click()
            page.locator('#relationRunLog .relation-result-open').click()
            expect(response_body()).to_contain_text('"attempt": 1')
            body = response_body()
            body.scroll_into_view_if_needed()
            position = body.evaluate(VISIBLE_POINT)
            page.mouse.move(position['x'], position['y'])
            page.mouse.wheel(0, 120)
            page.wait_for_function("document.querySelector('#modal [data-evidence-message=\"response\"] .relation-evidence-body').scrollTop > 20")
            point = body.evaluate('''node => {
                const clip=(''' + VISIBLE_POINT + ''' )(node),range=document.createRange(),text=node.firstChild;
                for(const match of text.data.matchAll(/POLL/g)){
                    range.setStart(text,match.index);range.setEnd(text,match.index+4);const r=range.getBoundingClientRect();
                    if(r.left>=clip.left+3&&r.right<=clip.right-3&&r.top>=clip.top+3&&r.bottom<=clip.bottom-3){
                        window.__evidenceReading={node,text,top:node.scrollTop};return {x:r.left+3,y:(r.top+r.bottom)/2};
                    }
                }
                throw new Error('No visible response word');
            }''')
            page.mouse.dblclick(point['x'], point['y'], delay=75)
            assert page.evaluate('getSelection().toString()') == 'POLL'
            poll_reading.set()
            expect(page.get_by_role('button', name='2回目の送受信内容', exact=True)).to_have_attribute('data-attempt-status', 'pending', timeout=10000)
            assert body.evaluate('node => node===window.__evidenceReading.node && node.firstChild===window.__evidenceReading.text && Math.abs(node.scrollTop-window.__evidenceReading.top)<2 && getSelection().toString()==="POLL"')
            expect(page.locator('#relationRunLog')).to_have_attribute('data-run-status', 'succeeded', timeout=20000)
            expect(response_body()).to_contain_text('"attempt": 1')
            page.get_by_role('button', name='3回目の送受信内容', exact=True).click()
            expect(response_body()).to_contain_text('"state": "ready"')
            capture('poll-attempts-desktop.png')
            page.locator('#closeModal').click()
            passed('GUI polling waits for a real completion condition while native wheel position, selected text and the chosen attempt survive live updates')

            choose('poll')
            page.locator('#url').fill(target + '/never')
            choose(poll_suite['_mpId'])
            page.locator('#send').click()
            page.locator('#relationRunLog .relation-result-open').click()
            expect(response_body()).to_contain_text('"state": "waiting"')
            page.locator('#closeModal').click()
            page.locator('#send').click()
            expect(page.locator('#relationRunLog')).to_have_attribute('data-run-status', 'cancelled')
            stopped = stored()['relationRuns'][-1]
            assert stopped['entries'][0]['evidence']['response']['status'] == 200
            assert not extra_never.wait(1.8)
            passed('Stop interrupts polling backoff, sends no later attempt and retains the response already received')

            create_test('Response evidence acceptance', folder='diagnostics', names=['Mutated response', 'Large response'])
            finish_test('Response evidence acceptance')
            detailed = run()
            assert detailed['entries'][0]['evidence']['original_response']['body'] != detailed['entries'][0]['evidence']['response']['body']
            page.locator('#relationRunLog .relation-result-open').first.click()
            expect(response_body()).to_contain_text('"wire": "original"')
            page.get_by_label('記録したレスポンスの表示', exact=True).select_option('processed')
            expect(response_body()).to_contain_text('processed')
            page.locator('#closeModal').click()
            page.locator('#relationRunLog .relation-result-open').nth(1).click()
            expect(response_body()).to_contain_text('LARGE-BEGIN')
            assert 'LARGE-END' not in response_body().inner_text()
            expect(page.locator('#modal .relation-request-evidence')).to_contain_text('省略された内容があります')
            assert detailed['entries'][1]['evidence']['truncated'] is True
            page.locator('#closeModal').click()
            passed('saved evidence defaults to the raw received response, exposes hook-transformed output separately and explicitly marks bounded body capture')

            for width in [390, 320]:
                page.set_viewport_size({'width': width, 'height': 844})
                choose(suite['_mpId'])
                expect(page.get_by_role('button', name='失敗した処理のみ表示', exact=True)).to_be_visible()
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                capture(f'matrix-results-{width}.png')
            assert not errors and not dialogs and not crashes, {'errors': errors, 'dialogs': dialogs, 'crashes': crashes}
            completed = True
            browser.close()
    finally:
        poll_reading.set()
        receiver.shutdown()
        receiver.server_close()
        if app:
            app.shutdown()
            app.server_close()
        (out / 'results.json').write_text(json.dumps({'ok': completed and not errors and not dialogs and not crashes,
            'completed': completed, 'mode': 'native Chromium HTTP', 'checks': checks, 'screenshots': screenshots,
            'page_errors': errors, 'native_dialogs': dialogs, 'crashes': crashes, 'received': received}, ensure_ascii=False, indent=2), encoding='utf-8')
        print('ARTIFACTS ' + str(out), flush=True)


if __name__ == '__main__':
    main()
