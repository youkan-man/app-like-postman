"""Named standalone arguments and return-to-caller use the real HTTP workbench."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import shutil
import tempfile
from contextlib import contextmanager

from playwright.sync_api import expect, sync_playwright
from test_proxy import proxy, start_server
from ui_standalone_scripts import READ_WORKSPACE


def main():
    if os.environ.get('MINIPOST_INLINE_TEST') == '1':
        raise RuntimeError('Argument authoring requires native Chromium over HTTP')
    out = Path(os.environ.get('ARTIFACT_DIR', tempfile.mkdtemp(prefix='minipost-arguments-'))) / 'script-arguments'
    out.mkdir(parents=True, exist_ok=True)
    app, app_url = None, os.environ.get('MINIPOST_REMOTE_URL')
    if not app_url:
        app, app_url = start_server(proxy.Handler)
    checks, screenshots, errors, dialogs, crashes = [], [], [], [], []
    completed, page = False, None
    definitions = [
        {'id': 'profile', 'name': 'Typed profile', 'kind': 'function', 'mode': 'javascript',
         'params': ['amount', 'enabled', 'note', 'payload', 'label'],
         'source': 'store.set("calls", (store.get("calls") || 0) + 1); return {amount, enabled, note, payload, label, negativeZero:Object.is(payload.keep[0], -0)};',
         'inputFormat': 'json', 'input': '[0,false,null,{"keep":[-0,null]},"{{literal}}"]', 'timeoutMs': 10000},
        {'id': 'optional', 'name': 'Optional module', 'kind': 'module', 'mode': 'javascript', 'entryPoint': 'total',
         'source': 'exports.total = (amount = 7, enabled = false) => ({amount, enabled});',
         'inputFormat': 'json', 'input': '[]', 'timeoutMs': 10000},
        {'id': 'python', 'name': 'Python profile', 'kind': 'module', 'mode': 'python', 'entryPoint': 'profile',
         'source': 'def profile(amount, enabled=False, note=None):\n    return {"amount": amount, "enabled": enabled, "note": note}',
         'inputFormat': 'json', 'input': '[0,false,null]', 'timeoutMs': 20000},
        {'id': 'refresh', 'name': 'Refresh module', 'kind': 'module', 'mode': 'javascript', 'entryPoint': 'identity',
         'source': 'exports.identity = value => value; exports.renamed = (value, suffix) => value + suffix;',
         'inputFormat': 'json', 'input': '[4]', 'timeoutMs': 10000}
    ]
    relation = {'id': 'caller-plan', 'name': 'Caller flow', 'steps': [
        {'id': 'caller-step', 'type': 'script', 'scriptId': 'optional', 'inputFormat': 'arguments',
         'functionName': 'total', 'arguments': [], 'resultVariable': 'total'}
    ]}
    initial = {'version': 2, 'collections': [{'_mpId': 'argument-tests', 'info': {'name': 'Arguments'}, 'item': [
        {'_mpId': 'caller', 'name': 'Caller flow', 'request': {'type': 'relation', 'relation': relation}},
        {'_mpId': 'omitted-caller', 'name': 'Existing omitted call', 'request': {'type': 'relation', 'relation': {
            'id': 'omitted-plan', 'name': 'Existing omitted call', 'steps': [
                {'id': 'omitted-step', 'type': 'script', 'scriptId': 'profile', 'inputFormat': 'arguments', 'arguments': []}
            ]}}}
    ]}], 'environments': [], 'environmentId': '', 'globals': [], 'tabs': [], 'history': [], 'scripts': definitions,
        'scriptData': {}, 'scriptBindings': {}, 'relations': [], 'relationRuns': [], 'collapsed': [], 'theme': 'light'}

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
            browser = playwright.chromium.launch(executable_path=os.environ.get('CHROMIUM') or shutil.which('chromium'),
                                                 headless=True, args=['--no-sandbox'])
            page = browser.new_page(viewport={'width': 1440, 'height': 1000})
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

            def saved_script(identifier):
                return next(script for script in stored()['scripts'] if script['id'] == identifier)

            def sidebar(kind):
                page.wait_for_function("document.querySelector('#navigation').getAttribute('role') === (matchMedia('(max-width: 820px)').matches ? 'dialog' : 'region')")
                tab = page.locator(f'#sidebarTabs [data-sidebar="{kind}"]')
                if not tab.is_visible():
                    page.locator('#toggleSidebar').click()
                tab.click()

            def close_sidebar():
                if page.locator('#navClose').is_visible():
                    page.locator('#navClose').click()

            def open_script(identifier):
                sidebar('scripts')
                page.locator(f'#sidebarContent [data-script-id="{identifier}"] .tree-open').click()
                close_sidebar()
                expect(page.locator('.scripts-page')).to_be_visible()

            def arg(at):
                return page.get_by_label(f'単体実行 の引数 {at}', exact=True)

            def run(state='success'):
                page.locator('#runStandaloneScript').click()
                expect(page.locator('#standaloneScriptStatus')).to_have_attribute('data-state', state, timeout=60000)
                expect(page.locator('#standaloneScriptDuration')).to_be_visible()
                expect(page.locator('#standaloneScriptDuration')).to_have_text(re.compile(r'^\d+(?:\.\d+)? (?:ms|s)$'))
                if state == 'success':
                    return json.loads(page.locator('#standaloneScriptResult').inner_text())

            def capture(name):
                expect(page.locator('#toast')).to_be_hidden(timeout=12000)
                page.screenshot(path=str(out / name))
                screenshots.append(name)

            page.goto(app_url, wait_until='domcontentloaded')
            ready()
            page.locator('#import').click()
            page.get_by_label('インポートJSON', exact=True).fill(json.dumps({'kind': 'minipost.workspace', 'version': 1, 'workspace': initial}))
            page.locator('#modalSubmit').click()
            expect(page.locator('#modalTitle')).to_contain_text('全体バックアップ')
            with page.expect_navigation(wait_until='domcontentloaded'):
                page.locator('#modalSubmit').click()
            ready()

            open_script('refresh')
            members = page.get_by_label('単体実行 の公開関数', exact=True)
            expect(members.locator('option[value="renamed"]')).to_have_count(1)
            members.select_option('!manual')
            manual = page.get_by_label('単体実行 の呼び出す関数名', exact=True)
            manual.fill('')
            manual.press_sequentially('renamed')
            manual.press('ArrowLeft')
            expect(manual).to_be_focused()
            # Asynchronous catalogue arrival uses this same public refresh.
            # Native removal of the dirty input dispatches change synchronously;
            # its commit must not reenter replaceChildren during that removal.
            page.evaluate('''() => new Promise(resolve => {
                queueMicrotask(() => document.querySelector('.script-input-section .nc-callable-editor').refresh());
                requestAnimationFrame(() => requestAnimationFrame(resolve));
            })''')
            assert not errors, errors
            expect(manual).to_be_focused()
            expect(manual).to_have_value('renamed')
            assert manual.evaluate('(element) => [element.selectionStart, element.selectionEnd]') == [6, 6]
            expect(page.locator('.script-input-section .nc-argument-label')).to_have_text(['value', 'suffix'])
            assert saved_script('refresh')['entryPoint'] == 'renamed'
            assert json.loads(saved_script('refresh')['input']) == [4, '']
            manual.press('End')
            manual.press_sequentially('Later')
            expect(manual).to_be_focused()
            expect(manual).to_have_value('renamedLater')
            for _ in range(5):
                manual.press('Backspace')
            arg(2).fill('3')
            page.get_by_label('単体実行 の引数 2の型', exact=True).select_option('number')
            assert run() == 7
            page.get_by_label('引数の編集方法', exact=True).select_option('raw')
            page.get_by_label('スクリプトの入力', exact=True).fill('[4]')
            page.get_by_label('引数の編集方法', exact=True).select_option('fields')
            members.select_option('identity')
            members.select_option('!manual')
            manual.fill('')
            manual.press_sequentially('renamed')
            # A newer explicit member choice supersedes any queued blur commit.
            members.select_option('identity')
            expect(page.locator('.script-input-section .nc-call-argument')).to_have_count(1)
            assert saved_script('refresh')['entryPoint'] == 'identity'
            assert saved_script('refresh')['input'] == '[4]'
            assert run() == 4
            passed('native manual-name refresh preserves focus, caret and current arguments; superseded blur commits cannot overwrite a newer member choice')

            open_script('profile')
            expect(page.get_by_label('引数の編集方法', exact=True)).to_have_value('fields')
            expect(page.locator('.script-input-section .nc-call-argument')).to_have_count(5)
            expect(arg(1)).to_have_value('0')
            expect(arg(2)).to_have_value('false')
            result = run()
            assert result['amount'] == 0 and result['enabled'] is False and result['note'] is None
            assert result['label'] == '{{literal}}' and result['negativeZero'] is True
            assert saved_script('profile')['input'] == definitions[0]['input']
            passed('standalone named fields preserve 0, false, null, literal braces and nested negative zero without rewriting input on view')

            arg(1).fill('4')
            arg(5).fill('')
            arg(5).press_sequentially('{{unchanged}}')
            expect(arg(5)).to_be_focused()
            result = run()
            assert result['amount'] == 4 and result['label'] == '{{unchanged}}' and result['negativeZero'] is True, result
            assert json.loads(saved_script('profile')['input'])[0] == 4
            stable_input, stable_calls = saved_script('profile')['input'], stored()['scriptData']['calls']
            for malformed in ['0x10', '0b10', '1e', '']:
                arg(1).fill(malformed)
                expect(arg(1)).to_have_attribute('aria-invalid', 'true')
                page.locator('#runStandaloneScript').click()
                expect(page.locator('#standaloneScriptStatus')).to_have_attribute('data-state', 'success')
                assert stored()['scriptData']['calls'] == stable_calls and saved_script('profile')['input'] == stable_input
            arg(1).fill('4')
            arg(4).fill('{"broken":')
            expect(arg(4)).to_have_attribute('aria-invalid', 'true')
            arg(4).press('Control+Enter')
            assert stored()['scriptData']['calls'] == stable_calls and saved_script('profile')['input'] == stable_input
            page.get_by_role('button', name='スクリプトの操作', exact=True).click()
            page.get_by_role('menuitem', name='実行', exact=True).click()
            assert stored()['scriptData']['calls'] == stable_calls
            arg(4).fill('{"keep":[-0,null]}')
            passed('invalid numeric and JSON field drafts block button, keyboard and menu execution without replacing the persisted valid input')
            capture('named-function-desktop.png')

            view = page.get_by_label('引数の編集方法', exact=True)
            view.select_option('raw')
            raw = page.get_by_label('スクリプトの入力', exact=True)
            malformed = '[4,false,'
            raw.fill(malformed)
            view.select_option('fields')
            expect(view).to_have_value('raw')
            expect(raw).to_have_value(malformed)
            assert saved_script('profile')['input'] == malformed
            page.reload(wait_until='domcontentloaded')
            ready()
            open_script('profile')
            expect(page.get_by_label('引数の編集方法', exact=True)).to_have_value('raw')
            expect(page.get_by_label('スクリプトの入力', exact=True)).to_have_value(malformed)
            run('error')
            assert stored()['scriptData']['calls'] == stable_calls
            object_input = '{"amount":2,"enabled":false,"note":null,"payload":{"keep":[-0]},"label":"{{raw}}"}'
            page.get_by_label('スクリプトの入力', exact=True).fill(object_input)
            result = run()
            assert result['amount'] == 2 and result['label'] == '{{raw}}' and result['negativeZero'] is True
            assert saved_script('profile')['input'] == object_input
            passed('raw positional and named-object input remains available; malformed JSON survives mode changes and reload and never executes stale arguments')

            open_script('optional')
            expect(page.get_by_label('単体実行 の公開関数', exact=True)).to_have_value('total')
            expect(page.locator('.script-input-section .nc-call-argument')).to_have_count(0)
            assert saved_script('optional')['input'] == '[]'
            assert run() == {'amount': 7, 'enabled': False}
            page.get_by_role('button', name='単体実行 の引数を追加', exact=True).click()
            expect(arg(1)).to_have_value('7')
            arg(1).fill('0')
            page.get_by_role('button', name='単体実行 の引数を追加', exact=True).click()
            expect(arg(2)).to_have_value('false')
            assert run() == {'amount': 0, 'enabled': False}
            page.get_by_role('button', name='単体実行 の引数 2 を削除', exact=True).click()
            assert saved_script('optional')['input'] == '[0]'
            page.get_by_label('単体実行 の公開関数', exact=True).select_option('')
            expect(page.get_by_label('引数の編集方法', exact=True)).not_to_be_visible()
            exports = run()
            assert 'total' in json.dumps(exports)
            assert saved_script('optional')['entryPoint'] == '' and saved_script('optional')['input'] == '[0]'
            page.get_by_label('単体実行 の公開関数', exact=True).select_option('total')
            assert run() == {'amount': 0, 'enabled': False}
            passed('module public member selection keeps omitted defaults omitted, adds/removes explicit values and lists exports without discarding input')

            open_script('python')
            expect(page.get_by_label('単体実行 の公開関数', exact=True)).to_have_value('profile')
            assert run() == {'amount': 0, 'enabled': False, 'note': None}
            for width in [390, 320]:
                page.set_viewport_size({'width': width, 'height': 844})
                expect(arg(1)).to_be_visible()
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                expect(page.locator('#runStandaloneScript')).to_be_visible()
                capture(f'named-python-{width}.png')
            passed('Python modules use the same typed argument fields and visible elapsed time without horizontal page overflow at 390 and 320 pixels')

            page.set_viewport_size({'width': 1440, 'height': 1000})
            sidebar('collections')
            page.locator('#sidebarContent .tree-open').filter(has_text='Existing omitted call').click()
            expect(page.locator('#relationSteps')).to_be_visible()
            expect(page.locator('#relationSteps .nc-call-argument')).to_have_count(0)
            omitted = next(item for item in stored()['collections'][0]['item'] if item['_mpId'] == 'omitted-caller')
            assert omitted['request']['relation']['steps'][0]['arguments'] == []
            page.locator('#sidebarContent .tree-open').filter(has_text='Caller flow').click()
            close_sidebar()
            page.get_by_role('button', name='ステップ 1 の定義を開く', exact=True).click()
            expect(page.get_by_role('button', name='呼び出し元に戻る', exact=True)).to_be_visible()
            page.get_by_label('スクリプトのコード', exact=True).fill('exports.total = (amount = 9, enabled = false) => ({amount, enabled});')
            page.get_by_role('button', name='呼び出し元に戻る', exact=True).click()
            expect(page.locator('#relationSteps')).to_be_visible()
            expect(page.get_by_label('ステップ 1 の公開関数', exact=True)).to_have_value('total')
            page.get_by_role('button', name='ステップ 1 にスクリプトを作成', exact=True).click()
            page.locator('#modal').get_by_label('スクリプト名', exact=True).fill('Created from caller')
            page.get_by_label('作成する種類', exact=True).select_option('function')
            page.locator('#modalSubmit').click()
            expect(page.locator('#modal')).to_be_hidden()
            expect(page.locator('.scripts-page').get_by_label('スクリプト名', exact=True)).to_have_value('Created from caller')
            page.get_by_label('スクリプトのコード', exact=True).fill('return value + 1;')
            page.get_by_role('button', name='呼び出し元に戻る', exact=True).click()
            expect(page.locator('#relationSteps')).to_be_visible()
            expect(page.locator('#relationSteps .nc-call-argument')).to_have_count(1)
            page.get_by_label('ステップ 1 の引数 1の型', exact=True).select_option('number')
            page.get_by_label('ステップ 1 の引数 1', exact=True).fill('4')
            page.locator('#send').click()
            expect(page.locator('#responseStatus')).to_contain_text('完了', timeout=30000)
            entries = stored()['relationRuns'][-1]['entries']
            assert any(entry.get('type') == 'script' and entry.get('result') == 5 for entry in entries), entries
            capture('created-function-returned-to-caller.png')
            passed('existing omitted relation arguments remain untouched; creating a new callable initializes required fields, links it and returns to execute the edited arguments')

            assert not errors and not dialogs and not crashes, {'errors': errors, 'dialogs': dialogs, 'crashes': crashes}
            completed = True
            browser.close()
    finally:
        (out / 'results.json').write_text(json.dumps({'ok': completed and not errors and not dialogs and not crashes,
            'completed': completed, 'mode': 'native Chromium HTTP', 'checks': checks, 'screenshots': screenshots,
            'page_errors': errors, 'native_dialogs': dialogs, 'crashes': crashes}, ensure_ascii=False, indent=2), encoding='utf-8')
        if app:
            app.shutdown()
            app.server_close()


if __name__ == '__main__':
    main()
