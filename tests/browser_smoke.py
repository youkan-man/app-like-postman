"""Browser E2E against MiniPost and a clearly separate loopback echo server.

Requires playwright and Chromium. This is NOT the COM Gateway integration test.
"""
import json
import os
from pathlib import Path
import tempfile
import sys
import time

from playwright.sync_api import sync_playwright, expect
from browser_app import BrowserApp
from test_proxy import ROOT, EchoHandler, proxy, start_server


class PreviewEchoHandler(EchoHandler):
    def do_GET(self):
        if self.path.split('?', 1)[0] != '/html':
            return super().do_GET()
        lines = ''.join(f'<p>Preview line {index:03d}</p>' for index in range(1, 161))
        output = ('<!doctype html><html><head><meta charset="utf-8"><style>'
                  'body{margin:0;font:14px/1.5 sans-serif;color:#19324f;background:white}'
                  'h1{font-size:20px;margin:0;padding:12px 16px}p{margin:0;padding:8px 16px;border-bottom:1px solid #d9e2ed}'
                  'p:nth-child(even){background:#f4f7fb}</style></head><body><h1>Preview</h1>'
                  + lines + '<p id="preview-end">Preview end</p>'
                  '<script>parent.__PWNED=true</script><img src="http://127.0.0.1:1/external"></body></html>').encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(output)))
        self.end_headers()
        self.wfile.write(output)


def main():
    echo, echo_url = start_server(PreviewEchoHandler)
    app, app_url = start_server(proxy.Handler)
    out = Path(os.environ.get('ARTIFACT_DIR', tempfile.mkdtemp(prefix='minipost-browser-')))
    out.mkdir(parents=True, exist_ok=True)
    checks = []
    def passed(name):
        checks.append(name); print(f'PASS {name}', flush=True)

    sample = {
        'info': {'name': 'Proxy verification', 'schema': 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'},
        'variable': [{'key': 'baseUrl', 'value': echo_url}, {'key': 'token', 'value': 'collection-token'}, {'key': 'label', 'value': 'collection'}],
        'auth': {'type': 'bearer', 'bearer': [{'key': 'token', 'value': '{{token}}'}]},
        'item': [{'name': 'HTTP requests', 'item': [
            {'name': 'Query and bearer', 'request': {'method': 'GET', 'url': {'raw': '{{baseUrl}}/echo?tag=old', 'query': [{'key': 'tag', 'value': 'one'}, {'key': 'tag', 'value': 'two'}, {'key': 'off', 'value': 'ignored', 'disabled': True}]}}},
            {'name': 'JSON request', 'request': {'method': 'POST', 'url': '{{baseUrl}}/echo', 'body': {'mode': 'raw', 'raw': '{\n  "message": "hello {{label}}",\n  "enabled": true\n}', 'options': {'raw': {'language': 'json'}}}}},
            {'name': 'Slow request', 'request': {'method': 'GET', 'url': '{{baseUrl}}/delay?seconds=0.45'}},
            {'name': 'HTML preview', 'request': {'method': 'GET', 'url': '{{baseUrl}}/html'}},
            {'name': 'Cookie response', 'request': {'method': 'GET', 'url': '{{baseUrl}}/cookies'}}
        ]}]
    }
    env = {'name': 'Loopback verification', '_postman_variable_scope': 'environment', 'values': [{'key': 'baseUrl', 'value': echo_url, 'enabled': True}, {'key': 'token', 'value': 'test-only-token', 'enabled': True, 'type': 'secret'}, {'key': 'label', 'value': 'workspace', 'enabled': True}]}
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.environ.get('CHROMIUM', '/usr/bin/chromium'), headless=True, args=['--no-sandbox'])
            context = browser.new_context(viewport={'width': 1440, 'height': 920}, accept_downloads=True)
            page = context.new_page(); errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            fixture = BrowserApp(app_url); fixture.open(page)
            expect(page.locator('#connectionStatus')).to_contain_text('connected')
            passed('initial workspace and real proxy health')

            def import_raw(data):
                page.locator('#import').click(); page.get_by_label('インポートJSON').fill(json.dumps(data)); page.locator('#modalSubmit').click()
                expect(page.locator('#modalTitle')).to_have_text('インポート完了'); page.locator('#modalSubmit').click()
            def open_request(name):
                page.locator('.tree-open').filter(has=page.locator('.tree-label', has_text=name)).first.click()
                expect(page.locator('#requestName')).to_have_value(name)
            def send():
                page.locator('#send').click(); expect(page.locator('#responseStatus')).to_contain_text('200', timeout=10000)
            def body_json():
                return json.loads(page.locator('.response-code').inner_text())

            import_raw(sample)
            expect(page.locator('#requestName')).to_have_value('Query and bearer')
            expect(page.locator('#url')).to_have_value('{{baseUrl}}/echo?tag=one&tag=two')
            passed('Postman JSON import, folder tree, disabled query preservation')
            import_raw(env)
            expect(page.locator('#environment')).to_have_value(page.locator('#environment option', has_text='Loopback verification').get_attribute('value'))
            send(); payload = body_json()
            assert payload['path'] == '/echo?tag=one&tag=two', payload
            assert dict(payload['headers'])['Authorization'] == 'Bearer test-only-token'
            passed('environment precedence and inherited bearer round trip')

            page.get_by_label('Value 1', exact=True).fill('changed')
            expect(page.locator('#url')).to_have_value('{{baseUrl}}/echo?tag=changed&tag=two')
            page.locator('#url').fill('{{baseUrl}}/echo?edited=yes')
            expect(page.get_by_label('Key 1', exact=True)).to_have_value('edited')
            page.keyboard.press('Control+s')
            passed('bidirectional URL / Params editing and save')

            open_request('JSON request'); expect(page.locator('section.editor-section[data-pane=body] .editor-section-body')).to_be_visible()
            expect(page.get_by_label('Raw body')).to_contain_text('')
            send(); payload = body_json(); assert json.loads(payload['body'])['message'] == 'hello workspace'
            page.get_by_label('Raw body').fill('{\n  "message": "edited {{label}}",\n  "count": 3,\n  "enabled": true\n}')
            page.keyboard.press('Control+s')
            # The shortcut starts an IndexedDB transaction. Reload only after
            # its completion is visible, as in the saved-preview check below.
            expect(page.locator('#saveState')).to_have_text('ローカルに保存済み')
            fixture.reload(page); expect(page.get_by_label('リクエスト名')).to_have_value('JSON request')
            expect(page.locator('section.editor-section[data-pane=body] .editor-section-body')).to_be_visible(); expect(page.get_by_label('Raw body')).to_have_value('{\n  "message": "edited {{label}}",\n  "count": 3,\n  "enabled": true\n}')
            send(); assert json.loads(body_json()['body'])['message'] == 'edited workspace'
            passed('JSON body variables, keyboard save and reload persistence')

            page.locator('#responseSearch').fill('workspace'); expect(page.locator('mark').first).to_be_visible()
            page.locator('#responseSearch').fill('');
            with page.expect_download() as download_info:
                page.locator('#downloadResponse').click()
            target = out / 'response.json'; download_info.value.save_as(target)
            assert json.loads(target.read_text())['method'] == 'POST'
            passed('response highlighting, search and lossless download')

            page.get_by_label('本文の形式', exact=True).select_option('file')
            with page.expect_file_chooser() as chooser:
                page.locator('section.editor-section[data-pane=body]').get_by_role('button', name='ファイルを選択', exact=True).click()
            chooser.value.set_files({'name': 'payload.bin', 'mimeType': 'application/octet-stream', 'buffer': b'\x00\x01\xff'})
            send(); assert body_json()['body_base64'] == 'AAH/'
            passed('binary file upload through browser and Python proxy')

            page.get_by_label('本文の形式', exact=True).select_option('formdata')
            page.locator('section.editor-section[data-pane=body]').get_by_role('button', name='＋ 行を追加').click()
            page.locator('section.editor-section[data-pane=body]').get_by_label('Key 1', exact=True).fill('metadata'); page.locator('section.editor-section[data-pane=body]').get_by_label('Value 1', exact=True).fill('hello {{label}}')
            page.locator('section.editor-section[data-pane=body]').get_by_role('button', name='＋ 行を追加').click()
            page.locator('section.editor-section[data-pane=body]').get_by_label('Key 2', exact=True).fill('upload'); page.locator('section.editor-section[data-pane=body] .kv-table tbody tr').nth(1).locator('select').select_option('file')
            with page.expect_file_chooser() as chooser:
                page.locator('section.editor-section[data-pane=body]').get_by_role('button', name='ファイルを選択', exact=True).click()
            chooser.value.set_files({'name': 'a.bin', 'mimeType': 'application/octet-stream', 'buffer': b'\x00\x01\xff'})
            send(); payload = body_json()
            assert 'hello workspace' in payload['body']; assert 'filename="a.bin"' in payload['body']; assert 'boundary=' in dict(payload['headers'])['Content-Type']
            passed('multipart text variables and actual file bytes')

            page.get_by_label('本文の形式', exact=True).select_option('raw'); page.keyboard.press('Control+s')
            open_request('Cookie response'); send(); page.locator('#response-tab-cookies').click()
            expect(page.locator('.kv-readonly')).to_contain_text('a=1'); expect(page.locator('.kv-readonly')).to_contain_text('b=2')
            passed('separate duplicate Set-Cookie response rows')

            open_request('HTML preview'); send(); page.locator('#response-tab-preview').click()
            expect(page.locator('iframe.preview-frame')).to_be_visible(); assert not page.evaluate('Boolean(window.__PWNED)')
            assert page.locator('iframe.preview-frame').get_attribute('sandbox') == 'allow-scripts'
            assert 'default-src' in page.locator('iframe.preview-frame').get_attribute('srcdoc')
            assert "script-src 'nonce-" in page.locator('iframe.preview-frame').get_attribute('srcdoc')
            passed('HTML preview sandbox and network-restricting CSP')

            preview = page.locator('iframe.preview-frame')
            preview.evaluate('node=>window.__previewScrollFrame=node')
            frame = preview.element_handle().content_frame()

            def frame_until(expression, arg=None):
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    if frame.evaluate(expression, arg):
                        return
                    page.wait_for_timeout(50)
                raise AssertionError('Sandbox frame condition timed out: ' + expression)

            frame_until('() => document.scrollingElement.scrollHeight > innerHeight * 4')

            def settled_frame_scroll():
                # Sandbox previews disable page scripts. Poll from the test
                # process instead of scheduling callbacks inside the frame.
                deadline = time.monotonic() + 10
                last, stable = None, 0
                while time.monotonic() < deadline:
                    current = frame.evaluate('document.scrollingElement.scrollTop')
                    stable = stable + 1 if current == last else 0
                    if stable >= 3:
                        return current
                    last = current
                    page.wait_for_timeout(50)
                raise AssertionError('Sandbox frame scrolling did not settle')

            for width, height in [(1440, 920), (390, 480)]:
                page.set_viewport_size({'width': width, 'height': height})
                expect(preview).to_be_visible()
                preview.hover()
                metrics = preview.evaluate('''node=>({
                    frameHeight:node.getBoundingClientRect().height,
                    contentHeight:node.parentElement.clientHeight,
                    contentScrollHeight:node.parentElement.scrollHeight,
                    outerTop:node.parentElement.scrollTop,
                    panelTop:node.closest('.response-panel').scrollTop
                })''')
                assert metrics['frameHeight'] > 20 and metrics['frameHeight'] <= metrics['contentHeight'] + 1, metrics
                assert metrics['contentScrollHeight'] <= metrics['contentHeight'] + 1, metrics
                if height < 500:
                    assert metrics['frameHeight'] < 180, metrics
                before_scroll = settled_frame_scroll()
                page.mouse.wheel(0, 480)
                frame_until('previous=>document.scrollingElement.scrollTop > previous + 40', before_scroll)
                scrolled = settled_frame_scroll()
                assert preview.evaluate('node=>node.parentElement.scrollTop') == metrics['outerTop']
                assert preview.evaluate("node=>node.closest('.response-panel').scrollTop") == metrics['panelTop']
                page.screenshot(path=str(out / f'html-preview-scroll-{width}x{height}.png'), full_page=True)

                # Re-selecting an active preview runs its renderer; a routine
                # save must also leave the sandbox document and its scroll intact.
                page.locator('#response-tab-preview').click()
                assert preview.evaluate('node=>node===window.__previewScrollFrame')
                assert settled_frame_scroll() == scrolled
                page.locator('#requestName').focus();page.keyboard.press('Control+s')
                expect(page.locator('#saveState')).to_have_text('ローカルに保存済み')
                assert preview.evaluate('node=>node===window.__previewScrollFrame')
                assert settled_frame_scroll() == scrolled
                assert preview.get_attribute('sandbox') == 'allow-scripts' and "script-src 'nonce-" in preview.get_attribute('srcdoc')
                assert not page.evaluate('Boolean(window.__PWNED)')

                preview.hover();page.mouse.wheel(0, -100000)
                frame_until('() => document.scrollingElement.scrollTop === 0')
                settled_frame_scroll()
                preview.hover();page.mouse.wheel(0, 100000)
                frame_until('() => document.scrollingElement.scrollHeight-document.scrollingElement.clientHeight-document.scrollingElement.scrollTop <= 1')
                assert frame.locator('#preview-end').evaluate('node=>node.getBoundingClientRect().bottom<=innerHeight+1')
                preview.hover();page.mouse.wheel(0, -100000)
                frame_until('() => document.scrollingElement.scrollTop === 0')
                settled_frame_scroll()
            page.set_viewport_size({'width': 1440, 'height': 920})
            passed('native HTML iframe wheel scrolling reaches both ends without outer scrolling at desktop and a response pane shorter than 180px')
            passed('HTML preview re-selection and saved-request Ctrl+S retain the same sandbox document and in-frame scroll position')

            page.locator('#response-tab-pretty').click(); open_request('Slow request'); page.locator('#send').click()
            open_request('Query and bearer'); send(); assert body_json()['path'] == '/echo?edited=yes'
            page.wait_for_timeout(600); open_request('Slow request'); expect(page.locator('#responseStatus')).to_contain_text('200')
            assert body_json()['path'].startswith('/delay')
            passed('concurrent request tabs keep their own responses')

            page.locator('#url').fill('{{baseUrl}}/delay?seconds=1.5'); page.locator('#send').click(); page.locator('#send').click()
            expect(page.locator('#responseStatus')).to_have_text('CANCELLED'); expect(page.locator('.response-code')).to_contain_text('取り消せません')
            passed('cancel receive and explicit target-side cancellation limitation')

            page.locator('#sidebarTabs [data-sidebar=history]').click(); expect(page.locator('.history-entry').first).to_be_visible()
            assert page.locator('.history-entry').count() >= 7
            page.locator('.history-entry').first.locator('.history-open').click(); expect(page.locator('#historyPage')).to_be_visible()
            expect(page.locator('#historyPage [data-sent-url]')).to_contain_text('/delay')
            page.locator('#historyPage [data-history-edit]').click(); expect(page.locator('#requestName')).not_to_have_value('Untitled request')
            passed('history transport values and explicit reopen')
            page.locator('#sidebarTabs [data-sidebar=collections]').click()

            before = page.evaluate('JSON.parse(localStorage.getItem("minipost.workspace.v2")).collections.length')
            page.locator('#import').click(); page.get_by_label('インポートJSON').fill('{"bad":"data"}'); page.locator('#modalSubmit').click()
            expect(page.locator('#modalMessage')).to_contain_text('Collection'); page.locator('#closeModal').click()
            after = page.evaluate('JSON.parse(localStorage.getItem("minipost.workspace.v2")).collections.length'); assert before == after
            passed('invalid import leaves existing workspace unchanged')

            malicious = json.loads(json.dumps(sample)); malicious['info']['name'] = '<img src=x onerror="window.__XSS=1">'
            malicious['event'] = [{'listen': 'prerequest', 'script': {'exec': ['window.__SCRIPT_RAN=true;']}}]
            import_raw(malicious); expect(page.locator('#requestWarning')).to_be_visible(); assert not page.evaluate('Boolean(window.__XSS || window.__SCRIPT_RAN)')
            expect(page.locator('section.editor-section[data-pane=scripts] .editor-section-body')).to_be_visible(); expect(page.locator('.scripts-block')).to_contain_text('window.__SCRIPT_RAN')
            passed('untrusted imported names remain text; scripts retained but never executed')

            # Imported hostile labels remain visible as escaped text in this test.
            expect(page.locator('#gatewayExample')).to_have_count(0)
            open_request('JSON request'); expect(page.locator('section.editor-section[data-pane=body] .editor-section-body')).to_be_visible(); send()
            page.wait_for_timeout(300)
            page.screenshot(path=str(out / 'browser-e2e.png'), full_page=True)

            for width, height in [(1440, 920), (1024, 768), (768, 1024), (390, 844)]:
                page.set_viewport_size({'width': width, 'height': height})
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), f'overflow at {width}'
                expect(page.locator('#send')).to_be_visible()
            passed('responsive layout at desktop, tablet and phone widths')
            page.set_viewport_size({'width': 1440, 'height': 920})
            expect(page.locator('html')).to_have_attribute('data-navigation', 'open')
            expect(page.locator('#navigation')).to_be_visible()
            old_width = page.locator('.sidebar').bounding_box()['width']; handle = page.locator('#sidebarResize').bounding_box()
            if fixture.inline:
                # Pointer capture is not retained after document.open in this DOM fixture.
                # Native browser E2E below still verifies drag, not a synthetic substitute.
                page.locator('#sidebarResize').focus(); page.keyboard.press('ArrowRight')
                assert page.locator('.sidebar').bounding_box()['width'] > old_width
                passed('keyboard sidebar resize in inline fixture')
            else:
                page.mouse.move(handle['x'] + 1, handle['y'] + 70)
                page.mouse.down(); page.mouse.move(handle['x'] + 72, handle['y'] + 70, steps=4); page.mouse.up()
                assert page.locator('.sidebar').bounding_box()['width'] > old_width
                passed('interactive sidebar drag resize')

            assert not errors, errors
            passed('no uncaught browser JavaScript errors')
            (out / 'browser-results.json').write_text(json.dumps({'passed': len(checks), 'checks': checks, 'page_errors': errors, 'gateway_integration': 'NOT RUN: separate real-Gateway test required'}, indent=2))
            browser.close()
    finally:
        for server in [app, echo]: server.shutdown(); server.server_close()
    print(json.dumps({'passed': len(checks), 'artifacts': str(out)}, ensure_ascii=False))


if __name__ == '__main__':
    main()
