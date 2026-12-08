"""Native preview-toolbar wheel forwarding with opaque-frame security checks."""
from __future__ import annotations

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
from threading import Thread

from playwright.sync_api import expect, sync_playwright
from test_proxy import proxy, start_server


class PreviewHandler(BaseHTTPRequestHandler):
    blocked_requests = []
    public_url = ''

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.startswith('/blocked'):
            self.blocked_requests.append(self.path)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'Blocked fixture resource unexpectedly requested')
            return
        nested = self.path.startswith('/nested')
        target = self.public_url
        clobber = ''
        if self.path.startswith('/clobber'):
            names = ['elementFromPoint', 'scrollingElement', 'documentElement', 'body', 'head', 'querySelectorAll']
            properties = ['parentElement', 'scrollTop', 'scrollLeft', 'scrollWidth', 'scrollHeight',
                          'clientWidth', 'clientHeight', 'scrollBy', 'closest', 'getAttribute',
                          'attributes', 'append', 'remove', 'localName', 'childNodes']
            clobber = ''.join(f'<form hidden name="{name}" id="{name}"></form>' for name in names)
            clobber += (f'<a id="clobber-link" href="{target}/blocked-clobber-left" target="_self">'
                        '<form id="clobber-form" style="width:320px;height:160px;padding:12px;overflow:auto;border:1px solid #456">'
                        + ''.join(f'<input type="hidden" name="{name}">' for name in properties)
                        + '<div style="width:1500px;height:900px"><span id="clobber-text">CL0BBER CONTENT</span></div></form></a>'
                        + f'<svg width="20" height="20"><a id="svg-navigation" xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="{target}/blocked-svg">'
                          f'<set attributeName="xlink:href" to="{target}/blocked-svg-animation"/><text x="0" y="15">S</text></a></svg>')
        lines = ''.join(f'<p id="row-{index:03d}"><span>PREVIEW {index:03d}</span> readable content across the frame</p>' for index in range(160))
        navigation = f'<a id="blocked-link" href="{target}/blocked-link">Navigation check</a><form action="{target}/blocked-form"><button id="blocked-submit">Form check</button></form>'
        source = ('<!doctype html><html lang="ja"><head><meta charset="utf-8">'
                  f'<meta http-equiv="refresh" content="0;url={target}/blocked-refresh"><base href="{target}/blocked-base/">'
                  '<style>html,body{margin:0;font:14px/24px sans-serif;background:white;color:#18324d}'
                  'p{margin:0;padding:6px 14px;border-bottom:1px solid #dbe4ed}p:nth-child(even){background:#f1f6fb}'
                  '#rows{width:1500px}#preview-title{font-size:16px;line-height:28px;margin:0;padding:4px 14px}'
                  '.navigation{display:flex;gap:14px;align-items:center;padding:4px 14px}.navigation form{margin:0}'
                  '.navigation a:link{color:#0645ad;text-decoration:underline solid #2a6da9}'
                  + ('html,body{height:100%;overflow:hidden}#shell{height:100%;display:grid;grid-template-rows:36px minmax(0,1fr)}#pane{overflow:auto;min-height:0}' if nested else '')
                  + '</style></head><body data-layout="' + ('nested' if nested else 'document') + '" onload="document.documentElement.dataset.untrusted=\'body\'">'
                  + clobber + '<div id="shell"><h1 id="preview-title">' + ('Nested' if nested else 'Document') + ' preview</h1><div id="pane">'
                  + '<div class="navigation">' + navigation + '</div><div id="rows">' + lines + '</div></div></div>'
                  + '<script>document.documentElement.dataset.untrusted="inline";parent.__PWNED=true</script>'
                  + '<script nonce="guessed">document.documentElement.dataset.untrusted="guessed-nonce"</script>'
                  + f'<script src="{target}/blocked-script"></script><img hidden src="{target}/blocked-image">'
                  + f'<link rel="stylesheet" href="{target}/blocked-style"><iframe hidden src="{target}/blocked-frame"></iframe>'
                  + '<img hidden src="data:image/png;base64,AA" onerror="document.documentElement.dataset.untrusted=\'event\'">'
                  + '<svg onload="document.documentElement.dataset.untrusted=\'svg-event\'"></svg></body></html>').encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(source)))
        self.end_headers()
        self.wfile.write(source)

    do_POST = do_GET


FRAME_METRICS = """nested=>{
  const node=nested?document.querySelector('#pane'):document.scrollingElement;
  const text=document.querySelector('#row-000 span'),range=document.createRange();range.selectNodeContents(text);
  const r=range.getBoundingClientRect();
  return {top:node.scrollTop,left:node.scrollLeft,height:node.clientHeight,width:node.clientWidth,
    totalHeight:node.scrollHeight,totalWidth:node.scrollWidth,glyphX:r.x,glyphY:r.y,
    untrusted:document.documentElement.dataset.untrusted||null,layout:document.body.dataset.layout};
}"""

CLOBBER_METRICS = """()=>{
  const query=Document.prototype.querySelector,read=(object,key)=>Object.getOwnPropertyDescriptor(Element.prototype,key).get.call(object);
  const node=query.call(document,'#clobber-form'),text=query.call(document,'#clobber-text');
  const rect=Element.prototype.getBoundingClientRect.call(node),glyph=Element.prototype.getBoundingClientRect.call(text);
  return {top:read(node,'scrollTop'),left:read(node,'scrollLeft'),x:rect.x,y:rect.y,width:rect.width,height:rect.height,glyphX:glyph.x,glyphY:glyph.y,
    documentClobbered:typeof document.elementFromPoint==='object',parentClobbered:node.parentElement?.tagName==='INPUT'};
}"""


def main():
    if os.environ.get('MINIPOST_INLINE_TEST') == '1':
        raise RuntimeError('Preview scrolling requires native Chromium over HTTP')
    app, url = None, os.environ.get('MINIPOST_REMOTE_URL')
    if url:
        peer = os.environ['LOCAL_RELAY_VM_BROWSER_IP']
        port = int(os.environ.get('LOCAL_RELAY_VM_BROWSER_PORT') or '18081')
        receiver = ThreadingHTTPServer(('0.0.0.0', port), PreviewHandler)
        Thread(target=receiver.serve_forever, daemon=True).start()
        receiver_url = f'http://{peer}:{port}'
    else:
        receiver, receiver_url = start_server(PreviewHandler)
        app, url = start_server(proxy.Handler)
    PreviewHandler.public_url = receiver_url
    PreviewHandler.blocked_requests = []
    out = Path(os.environ.get('ARTIFACT_DIR', tempfile.mkdtemp(prefix='minipost-preview-'))) / 'preview-scroll'
    out.mkdir(parents=True, exist_ok=True)
    checks, screenshots, errors, dialogs, measurements, navigation_states = [], [], [], [], [], []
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
            page = browser.new_page(viewport={'width': 1440, 'height': 920})
            page.set_default_timeout(10000)
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('dialog', lambda dialog: (dialogs.append(dialog.message), dialog.dismiss()))
            page.goto(url, wait_until='domcontentloaded')
            expect(page.locator('#connectionStatus')).to_contain_text('connected')
            fixture = {'info': {'name': 'Preview scroll cases'}, 'item': [
                {'name': name, 'request': {'method': 'GET', 'url': receiver_url + '/' + path}}
                for name, path in [('Document preview', 'document'), ('Nested preview', 'nested'), ('Clobber preview', 'clobber')]]}
            page.locator('#import').click()
            page.get_by_label('インポートJSON', exact=True).fill(json.dumps(fixture))
            page.locator('#modalSubmit').click()
            expect(page.locator('#modalTitle')).to_have_text('インポート完了')
            page.locator('#modalSubmit').click()

            for nested in [False, True]:
                name = 'Nested preview' if nested else 'Document preview'
                page.set_viewport_size({'width': 1440, 'height': 920})
                page.wait_for_function('()=>!matchMedia("(max-width:820px)").matches')
                page.evaluate('()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
                if not page.locator('[data-sidebar="collections"]').is_visible():
                    page.locator('#toggleSidebar').click()
                page.locator('[data-sidebar="collections"]').click()
                page.locator('.tree-open').filter(has=page.locator('.tree-label', has_text=name)).first.click()
                page.locator('#send').click()
                expect(page.locator('#responseStatus')).to_contain_text('200')
                page.locator('#response-tab-preview').click()
                preview = page.locator('iframe.preview-frame')
                expect(preview).to_be_visible()
                frame = preview.element_handle().content_frame()
                expect(frame.locator('#row-159')).to_have_text('PREVIEW 159 readable content across the frame')
                assert preview.get_attribute('sandbox') == 'allow-scripts'
                srcdoc = preview.get_attribute('srcdoc')
                nonce = re.search(r"script-src 'nonce-([a-f0-9]{48})'", srcdoc)
                channel = re.search(r'\}\)\("([a-f0-9]{48})",', srcdoc)
                assert nonce and channel and nonce.group(1) != channel.group(1), 'Preview lacks independent unpredictable bridge authorization'
                assert frame.evaluate('()=>{try{return parent.document.title;}catch(error){return error.name;}}') == 'SecurityError'
                assert frame.evaluate('()=>document.documentElement.dataset.untrusted||null') is None
                assert frame.evaluate('()=>document.querySelectorAll("base,meta[http-equiv=refresh],script").length') == 0
                assert frame.locator('body').get_attribute('data-layout') == ('nested' if nested else 'document')
                frame.locator('#blocked-link').click()
                frame.locator('#blocked-submit').click()
                assert page.url.rstrip('/') == url.rstrip('/')
                expect(frame.locator('#preview-title')).to_have_text(('Nested' if nested else 'Document') + ' preview')
                page.wait_for_timeout(100)
                assert not PreviewHandler.blocked_requests, PreviewHandler.blocked_requests
                passed(name + ': response scripts/events, refresh, links, forms and remote resources stay blocked in an opaque document')

                initial = frame.evaluate(FRAME_METRICS, nested)
                frame.evaluate('(channel)=>window.postMessage({channel,type:"preview-wheel",x:0,y:999,mode:0},"*")', channel.group(1))
                page.evaluate('()=>document.querySelector(".preview-frame").contentWindow.postMessage({channel:"wrong",type:"preview-wheel",x:0,y:999,mode:0},"*")')
                page.wait_for_timeout(100)
                denied = frame.evaluate(FRAME_METRICS, nested)
                assert denied['top'] == initial['top'] and denied['left'] == initial['left'], 'Wrong source/channel moved the preview'
                passed(name + ': the scroll bridge rejects wrong source and wrong channel messages')

                preview.evaluate('node=>window.__retainedPreview=node')
                for width in [1440, 390]:
                    page.set_viewport_size({'width': width, 'height': 920 if width > 820 else 844})
                    page.wait_for_function('''width=>innerWidth===width&&
                        matchMedia('(max-width:820px)').matches===(width<=820)&&
                        document.querySelector('#navigation').getAttribute('role')===(width<=820?'dialog':'region')''', arg=width)
                    if width <= 820 and page.locator('#toggleSidebar').get_attribute('aria-expanded') == 'true':
                        page.locator('#navClose').click()
                    # Keep the pointer outside the frame: these are the gestures
                    # the opaque document could never receive before the bridge.
                    page.locator('#responseStatus').hover()
                    before = frame.evaluate(FRAME_METRICS, nested)
                    page.mouse.wheel(150, 220)
                    frame.wait_for_function('(value)=>{const n=value.nested?document.querySelector("#pane"):document.scrollingElement;return n.scrollTop>value.top+50&&n.scrollLeft>value.left+40;}',
                                            arg={'nested': nested, **before})
                    after = frame.evaluate(FRAME_METRICS, nested)
                    assert abs(after['glyphY'] - before['glyphY'] + after['top'] - before['top']) < 2
                    assert abs(after['glyphX'] - before['glyphX'] + after['left'] - before['left']) < 2
                    measurements.append({'nested': nested, 'width': width, 'before': before, 'after': after})
                    screenshot = f'{"nested" if nested else "document"}-toolbar-wheel-{width}.png'
                    page.screenshot(path=str(out / screenshot), full_page=True)
                    screenshots.append(screenshot)
                    passed(f'{name} {width}px: native toolbar wheel moves actual in-frame glyphs in both axes')

                    page.locator('#response-tab-preview').click()
                    assert preview.evaluate('node=>node===window.__retainedPreview')
                    retained = frame.evaluate(FRAME_METRICS, nested)
                    assert retained['top'] == after['top'] and retained['left'] == after['left']
                    box = preview.bounding_box()
                    page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
                    page.mouse.wheel(0, 120)
                    frame.wait_for_function('(value)=>{const n=value.nested?document.querySelector("#pane"):document.scrollingElement;return n.scrollTop>value.top+40;}', arg={'nested': nested, **retained})
                    assert frame.evaluate('()=>document.documentElement.dataset.untrusted||null') is None
                    passed(f'{name} {width}px: preview re-selection retains its document and direct in-frame native wheel still works')
                assert not PreviewHandler.blocked_requests, PreviewHandler.blocked_requests

            # Named forms/controls intentionally replace instance DOM methods.
            # Use native getters in observations and raw mouse coordinates: even
            # Playwright's locator.click() uses the shadowable element.closest.
            page.set_viewport_size({'width': 1440, 'height': 920})
            page.wait_for_function('()=>!matchMedia("(max-width:820px)").matches')
            page.evaluate('()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
            if not page.locator('[data-sidebar="collections"]').is_visible():
                page.locator('#toggleSidebar').click()
            page.locator('[data-sidebar="collections"]').click()
            page.locator('.tree-open').filter(has=page.locator('.tree-label', has_text='Clobber preview')).first.click()
            page.locator('#send').click()
            expect(page.locator('#responseStatus')).to_contain_text('200')
            page.locator('#response-tab-preview').click()
            preview = page.locator('iframe.preview-frame')
            frame = preview.element_handle().content_frame()
            frame.wait_for_function('()=>Boolean(Document.prototype.querySelector.call(document,"#clobber-form"))')
            initial = frame.evaluate(CLOBBER_METRICS)
            original_document = frame.evaluate_handle('()=>document')

            def assert_preview_document(stage):
                state = {'stage': stage, 'frameURL': frame.url}
                try:
                    state.update(frame.evaluate('original=>({locationURL:location.href,sameDocument:document===original})', original_document))
                except Exception as error:
                    state['error'] = str(error)
                navigation_states.append(state)
                # CDP can report an empty Frame.url for an already loaded opaque
                # srcdoc frame. The document's own location and identity are the
                # navigation invariants; retain protocol metadata for diagnosis.
                assert state.get('locationURL') == 'about:srcdoc' and state.get('sameDocument'), state
                assert not PreviewHandler.blocked_requests, PreviewHandler.blocked_requests

            assert_preview_document('before clobbered link activation')
            assert initial['documentClobbered'] and initial['parentClobbered'], initial
            bounds = preview.bounding_box()
            page.mouse.move(bounds['x'] + initial['x'] + 5, bounds['y'] + initial['y'] + 5)
            page.mouse.click(bounds['x'] + initial['x'] + 5, bounds['y'] + initial['y'] + 5)
            assert_preview_document('after clobbered link activation')
            page.locator('#responseStatus').hover()
            page.mouse.wheel(120, 160)
            frame.wait_for_function('''()=>{
                const node=Document.prototype.querySelector.call(document,'#clobber-form');
                return Object.getOwnPropertyDescriptor(Element.prototype,'scrollTop').get.call(node)>60&&
                    Object.getOwnPropertyDescriptor(Element.prototype,'scrollLeft').get.call(node)>40;
            }''')
            changed = frame.evaluate(CLOBBER_METRICS)
            assert abs(changed['glyphX'] - initial['glyphX'] + changed['left'] - initial['left']) < 2
            assert abs(changed['glyphY'] - initial['glyphY'] + changed['top'] - initial['top']) < 2
            measurements.append({'clobber': True, 'before': initial, 'after': changed})
            page.screenshot(path=str(out / 'clobbered-form-wheel.png'), full_page=True)
            screenshots.append('clobbered-form-wheel.png')
            passed('Named document/form controls cannot replace the bridge DOM methods or trap ancestor traversal; native wheel moves actual nested glyphs')

            assert_preview_document('before link scrollIntoView')
            navigation = frame.evaluate('''()=>{
                const query=Document.prototype.querySelector,get=Element.prototype.getAttribute;
                const link=query.call(document,'#blocked-link'),svg=query.call(document,'#svg-navigation');
                Element.prototype.scrollIntoView.call(link,{block:'center',inline:'nearest'});
                const rect=Element.prototype.getBoundingClientRect.call(link);
                return {x:rect.x,y:rect.y,href:get.call(link,'href'),svg:Element.prototype.getAttributeNS.call(svg,'http://www.w3.org/1999/xlink','href'),
                    animations:Document.prototype.querySelectorAll.call(document,'animate,set').length,
                    color:getComputedStyle(link).color,decoration:getComputedStyle(link).textDecorationLine,decorationColor:getComputedStyle(link).textDecorationColor};
            }''')
            assert navigation['href'] is None and navigation['svg'] is None and navigation['animations'] == 0, navigation
            assert navigation['color'] == 'rgb(6, 69, 173)' and navigation['decoration'] == 'underline' and navigation['decorationColor'] == 'rgb(42, 109, 169)', navigation
            assert_preview_document('after link scrollIntoView')
            page.mouse.click(bounds['x'] + navigation['x'] + 5, bounds['y'] + navigation['y'] + 5, button='middle')
            page.wait_for_timeout(100)
            assert_preview_document('after native middle-click')
            page.screenshot(path=str(out / 'inert-link-after-middle-click.png'), full_page=True)
            screenshots.append('inert-link-after-middle-click.png')
            passed('Clobbered link targets, native middle-click, SVG links and SVG href animations cannot navigate or request remote resources')

            cleanup = page.evaluate('''async()=>{
                const {createResponsePreview}=await import('/assets/response-preview.mjs');
                const add=window.addEventListener,remove=window.removeEventListener;
                let added=0,removed=0,frame;
                window.addEventListener=function(type,...args){if(type==='message')added++;return add.call(this,type,...args);};
                window.removeEventListener=function(type,...args){if(type==='message')removed++;return remove.call(this,type,...args);};
                try{
                    frame=createResponsePreview('');document.body.append(frame);frame.remove();
                    await new Promise(resolve=>setTimeout(resolve,20));return {added,removed};
                }finally{window.addEventListener=add;window.removeEventListener=remove;frame?.disposePreview();}
            }''')
            assert cleanup == {'added': 1, 'removed': 1}, cleanup
            passed('A preview appended and removed in the same task releases its parent listener')

            assert not errors and not dialogs and not PreviewHandler.blocked_requests, {'errors': errors, 'dialogs': dialogs, 'requests': PreviewHandler.blocked_requests}
            completed = True
            browser.close()
    finally:
        (out / 'results.json').write_text(json.dumps({'ok': completed, 'mode': 'native Chromium HTTP wheel',
            'checks': checks, 'screenshots': screenshots, 'page_errors': errors, 'native_dialogs': dialogs,
            'unexpected_requests': PreviewHandler.blocked_requests, 'measurements': measurements, 'navigation_states': navigation_states}, ensure_ascii=False, indent=2))
        if app:
            app.shutdown()
            app.server_close()
        receiver.shutdown()
        receiver.server_close()


if __name__ == '__main__':
    main()
