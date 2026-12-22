"""Real keyboard, pointer menus, and persistence on a local MiniPost instance."""
import json
import os
from pathlib import Path
import tempfile

from playwright.sync_api import expect, sync_playwright
from test_proxy import proxy, start_server
from ui_draft_lifecycle import READ_WORKSPACE, workspace_fixture


def main():
    out = Path(os.environ.get('ARTIFACT_DIR', tempfile.mkdtemp())) / 'keyboard'
    out.mkdir(parents=True, exist_ok=True)
    app, url = start_server(proxy.Handler)
    ws = workspace_fixture('http://example.test')
    ws['tabs'] = ws['tabs'][:1]
    ws['tabs'][0]['name'] = '下書きのリクエスト'
    source = ws['collections'][0]
    source['info']['name'] = '顧客管理 API'
    folder = source['item'][0]
    folder['name'] = '顧客情報'
    a, b = folder['item']
    a['name'], b['name'] = '顧客登録', '顧客検索'
    a['request']['header'] = [{'key':'X-Tag','value':'demo'}]
    a['ribbonState'] = {'id':'state1','activeRibbonId':'','ribbonBindings':{},
                        'ribbons':[{'id':'bar','key':'bar','name':'テスト','groups':[]}]}
    flow = {'_mpId':'flow','name':'動作確認','request':{'type':'relation','relation':{
        'id':'check','name':'動作確認','steps':[{'type':'wait','id':'time','delayMs':20}]}}}
    source['item'].append(flow)
    ws['collections'].append({'_mpId':'dest','info':{'name':'結合試験'},'item':[]})
    ws['collapsed'] = ['dest']
    ws['environments'] = [{'id':'dev','name':'開発環境','values':[{'key':'host','value':'example.test'}]}]
    ws['scripts'] = [{'id':'prepare','name':'初期化','inputFormat':'json','mode':'actions','input':'null',
                      'timeoutMs':0,'source':'','actions':[{'id':'a','type':'wait','name':'待機','delayMs':30}]}]
    errors = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.environ.get('CHROMIUM'))
            page = browser.new_page(viewport={'width':1280,'height':800})
            page.set_default_timeout(4000)
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.add_init_script("if(!sessionStorage.seeded){localStorage.setItem('minipost.workspace.v2',"
                                 + json.dumps(json.dumps(ws)) + ");sessionStorage.seeded='1';}")
            page.goto(url)
            expect(page.locator('#connectionStatus')).to_contain_text('connected')
            press = page.keyboard.press
            rows = page.locator('#sidebarContent')
            def row(key):
                return rows.locator(f'[data-select-id="{key}"] .tree-open')
            def state():
                expect(page.locator('#saveState')).to_have_text('ローカルに保存済み')
                return page.evaluate(READ_WORKSPACE)
            def menu(label):
                page.get_by_role('menuitem', name=label, exact=True).click()
            def side(name):
                page.locator(f'[data-sidebar="{name}"]').click()

            src = row('collection:collection-main')
            parent = row('item:collection-main:folder-main')
            first = row('item:collection-main:saved-a')
            second = row('item:collection-main:saved-b')
            dest = row('collection:dest')
            first.click()
            expect(first).to_be_focused()
            press('ArrowLeft')
            expect(parent).to_be_focused()
            press('ArrowLeft')
            expect(parent).to_have_attribute('aria-expanded','false')
            press('ArrowRight')
            press('ArrowRight')
            expect(first).to_be_focused()
            press('Shift+ArrowDown')
            expect(second).to_be_focused()
            expect(rows.locator('[aria-selected=true]')).to_have_count(2)
            press('Control+c')
            press('End')
            expect(dest).to_be_focused()
            press('Control+v')
            copied = state()['collections'][1]['item']
            assert [n['name'] for n in copied] == [a['name'], b['name']], copied
            assert copied[0]['_mpId'] != a['_mpId']
            expect(dest).to_have_attribute('aria-expanded','true')
            press('ArrowUp')
            press('F2')
            page.locator('#modalBody input').fill('再試行')
            press('Enter')
            expect(rows.get_by_text('再試行')).to_have_count(1)
            press('Control+x')
            expect(rows.locator('.list-cut')).to_have_count(1)
            press('Escape')
            expect(rows.locator('.list-cut')).to_have_count(0)
            press('Control+x')
            first.focus()
            press('Control+v')
            assert state()['collections'][0]['item'][0]['item'][1]['name'] == '再試行'
            print('PASS tree, multi-selection, paste, F2, cut, Escape and moving across collections', flush=True)
            second.click(button='right')
            page.screenshot(path=out/'menu.png')
            menu('コピー')
            dest.click(button='right')
            menu('貼り付け')
            assert len(state()['collections'][1]['item']) == 2
            press('Control+d')
            assert len(state()['collections'][1]['item']) == 3
            press('Delete')
            expect(page.locator('#appConfirm')).to_be_visible()
            press('Escape')
            assert len(state()['collections'][1]['item']) == 3
            press('Control+f')
            expect(page.locator('#search')).to_be_focused()
            page.locator('#search').fill('再試行')
            press('ArrowDown')
            expect(src).to_be_focused()
            page.locator('#search').fill('')
            first.click()
            page.locator('#url').fill('abcdef')
            press('Control+a')
            press('Control+c')
            press('End')
            press('Control+v')
            expect(page.locator('#url')).to_have_value('abcdefabcdef')
            page.context.grant_permissions(['clipboard-read','clipboard-write'],origin=url)
            page.evaluate("navigator.clipboard.writeText('example')")
            page.locator('#url').evaluate('(field) => field.setSelectionRange(3,6)')
            press('Shift+F10')
            menu('貼り付け')
            expect(page.locator('#url')).to_have_value('abcexampleabcdef')
            press('Control+z')
            expect(page.locator('#url')).to_have_value('abcdefabcdef')
            press('F6')
            expect(first).to_be_focused()
            press('F6')
            assert page.evaluate("!document.activeElement.closest('#navigation')")
            page.locator('[data-editor="headers"]').click()
            table = page.locator('#editorContent .kv-table:visible').first
            table.locator('.row-menu').first.press('Control+c')
            press('Control+v')
            expect(table.locator('tbody tr')).to_have_count(2)
            print('PASS menu, duplicate, delete confirmation, filter, F6, native text and header rows', flush=True)
            side('ribbons')
            row('ribbons:bar').press('Control+c')
            press('Control+v')
            expect(rows.locator('[data-ribbon-id]')).to_have_count(2)
            side('environments')
            row('environments:dev').press('Meta+c')
            press('Meta+v')
            expect(rows.locator('[data-environment-id]')).to_have_count(2)
            side('scripts')
            row('scripts:prepare').click()
            page.locator('.nc-action').first.press('Control+c')
            press('Control+v')
            expect(page.locator('.nc-action')).to_have_count(2)
            row('scripts:prepare').press('Control+c')
            press('Control+v')
            expect(rows.locator('[data-script-id]')).to_have_count(2)
            side('collections')
            row('item:collection-main:flow').click()
            page.locator('.step-drag').first.press('Control+c')
            press('Control+v')
            expect(page.locator('.relation-step')).to_have_count(2)
            press('ArrowUp')
            expect(page.locator('.step-drag').first).to_be_focused()
            side('history')
            rows.locator('.history-open').first.press('Control+c')
            side('collections')
            dest.press('Control+v')
            assert state()['collections'][1]['item'][-1]['name'] == 'History 4'
            print('PASS ribbon, environment, script, action, relation step and history templates', flush=True)
            page.reload()
            expect(rows.get_by_text('再試行')).to_have_count(1)
            page.set_viewport_size({'width':320,'height':640})
            if page.locator('#toggleSidebar').get_attribute('aria-expanded') != 'true':
                page.locator('#toggleSidebar').click()
            first.click(button='right')
            popup = page.locator('#itemMenu')
            expect(popup).to_be_visible()
            box = popup.bounding_box()
            assert box['x'] >= 0 and box['x'] + box['width'] <= 320 and box['y'] + box['height'] <= 640
            page.screenshot(path=out/'menu-320.png')
            menu('コピー')
            dest.click(button='right')
            menu('貼り付け')
            assert len(state()['collections'][1]['item']) == 5
            assert not errors, errors
            print('PASS reload and phone menu', flush=True)
            browser.close()
    finally:
        app.shutdown()
        app.server_close()


if __name__ == '__main__':
    main()
