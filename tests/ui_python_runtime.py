"""Native Chromium verification of offline Python in the production sandbox.

These checks import the shipped runner, send real Worker messages, terminate a
busy CPython loop and observe the browser's network requests. No inline fixture
or mocked Python evaluator can satisfy this suite.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import tempfile
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright
from test_proxy import proxy, start_server


def main():
    if os.environ.get('MINIPOST_INLINE_TEST') == '1':
        raise RuntimeError('Python runtime verification requires native Chromium')
    app, url = None, os.environ.get('MINIPOST_REMOTE_URL')
    if not url:
        app, url = start_server(proxy.Handler)
    out = Path(os.environ.get('ARTIFACT_DIR', tempfile.mkdtemp(prefix='minipost-python-'))) / 'python-runtime'
    out.mkdir(parents=True, exist_ok=True)
    requests, errors = [], []
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=os.environ.get('CHROMIUM') or shutil.which('chromium'),
                                                 headless=True, args=['--no-sandbox', '--disable-dev-shm-usage'])
            page = browser.new_page(viewport={'width': 1440, 'height': 1000})
            page.on('request', lambda request: requests.append(request.url))
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('console', lambda message: print(message.text, flush=True) if message.text.startswith('PYTHON CHECK ') else None)
            page.goto(url, wait_until='domcontentloaded')
            result = page.evaluate(r'''async () => {
                const {runScript}=await import('/assets/script-runner.mjs');
                const saved=(id,source,extra={})=>({id,name:id,source,input:'null',inputFormat:'json',timeoutMs:0,mode:'python',...extra});
                const run=(source,{scripts=[],...context}={},options={})=>{
                    const script=saved('python-browser',source);
                    return runScript(source,{...context,scriptId:script.id,scripts:[script,...scripts]},
                        {timeoutMs:20000,...options});
                };
                const check=(value,message)=>{if(!value)throw new Error(message);};
                const checks=[];
                checks.push=(...messages)=>{for(const message of messages)console.info('PYTHON CHECK '+message);return Array.prototype.push.apply(checks,messages);};
                const first=await run('import json, math, sys\nprint("native Python")\nstore.set("typed", {"zero":0,"no":False,"nothing":None})\npm.test("sqrt", lambda: pm.expect(math.sqrt(81)).to.equal(9))\nreturn {"typed":store.get("typed"),"version":list(sys.version_info[:2])}');
                check(JSON.stringify(first.result)==='{"typed":{"zero":0,"no":false,"nothing":null},"version":[3,14]}','Native Python types/version');
                check(first.assertions.length===1&&first.assertions[0].passed,'Python test result');
                checks.push('CPython executes in the production opaque-origin Worker with offline stdlib and typed APIs');
                const helpers=[saved('helpers','def value(x):\n    return {"double":x*2,"none":None}',{kind:'module'}),saved('add','return left+right',{kind:'function',params:['left','right']})];
                const linked=await run('value = await functions.call("add", 2, 3)\nhelper = await modules.load("helpers")\nreturn await helper.value(value)',{scripts:helpers});
                check(JSON.stringify(linked.result)==='{"double":10,"none":null}','Module/function Python result');
                checks.push('Saved Python functions and modules call through the common transaction');
                let failure;
                try{await run('vars.set("pending", "discard")\npm.test("failure", lambda: pm.expect(3).to.equal(4))');}catch(error){failure=error;}
                check(failure&&failure.assertions?.[0]?.passed===false&&failure.assertions[0].actual===3&&failure.assertions[0].expected===4,'Failure assertion details');
                check(!failure.writes,'Failed Python writes escaped');
                checks.push('Python failures retain expected/actual checks and discard pending writes');
                const isolation=await run('import js, os\nreturn {"fetch":hasattr(js,"fetch"),"window":hasattr(js,"window"),"host":os.path.exists("/workspace/scratch")}');
                check(JSON.stringify(isolation.result)==='{"fetch":false,"window":false,"host":false}','Python isolation boundary');
                checks.push('Python exposes neither parent-window access, direct fetch nor the host filesystem');
                const controller=new AbortController();let busy=false,stopped;
                const pending=run('vars.set("pending", "discard")\nprint("busy-started")\nwhile True:\n    pass',{},
                    {signal:controller.signal,timeoutMs:15000,onLog:log=>{if(log.message==='busy-started'){busy=true;setTimeout(()=>controller.abort(),30);}}});
                try{await pending;}catch(error){stopped=error;}
                check(busy&&stopped?.name==='AbortError','Busy Python cancellation');
                check(stopped.logs.some(log=>log.message==='busy-started'),'Cancellation log missing');
                checks.push('Stop terminates a genuinely running infinite CPython loop and retains completed logs');
                let timedOut,entered=false;
                try{await run('print("timeout-started")\nwhile True:\n    pass',{},
                    {timeoutMs:5000,onLog:log=>{if(log.message==='timeout-started')entered=true;}});}catch(error){timedOut=error;}
                check(entered&&/5000 ms/.test(timedOut?.message||''),'Busy Python timeout');
                checks.push('Configured timeout kills a genuinely running infinite CPython loop');
                const after=await run('return 42');check(after.result===42,'Execution after stop');
                check(document.querySelectorAll('.script-sandbox').length===0,'Sandbox frame leak');
                checks.push('A new Python run succeeds after cancellation/timeout and sandbox frames are cleaned up');
                return {checks,version:first.result.version,assertions:first.assertions};
            }''')
            host = urlsplit(url).netloc
            external = [request for request in requests if urlsplit(request).scheme in ('http', 'https') and urlsplit(request).netloc != host]
            assert not external, external
            assert not errors, errors
            result['checks'].append('Browser network log contains no runtime CDN or external package downloads')
            result.update({'requests': requests, 'page_errors': errors, 'inline': False})
            (out / 'checks.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
            for message in result['checks']:
                print('PASS ' + message, flush=True)
            browser.close()
    finally:
        if app:
            app.shutdown()
            app.server_close()


if __name__ == '__main__':
    main()
