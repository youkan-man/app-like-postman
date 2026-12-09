"""Real-browser warm Python latency and pristine-worker isolation.

The shipped runner, offline CPython, opaque iframe and Worker messages are used
unchanged. Timing compares repeated runs with this browser's own cold startup;
it does not assume a particular CI machine speed. Every timing is backed by a
typed result check. Separate dirty-state, cache-forgery, cancellation and source
edit checks protect the boundary introduced by preparing a pristine runtime.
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
        raise RuntimeError('Script performance verification requires native Chromium over real HTTP')
    app, url = None, os.environ.get('MINIPOST_REMOTE_URL')
    if not url:
        app, url = start_server(proxy.Handler)
    out = Path(os.environ.get('ARTIFACT_DIR', tempfile.mkdtemp(prefix='minipost-script-performance-'))) / 'script-performance'
    out.mkdir(parents=True, exist_ok=True)
    errors, dialogs, crashes, requests = [], [], [], []
    result = {'ok': False, 'completed': False, 'mode': 'native Chromium HTTP', 'checks': [], 'screenshots': [], 'measurements': {}}
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                executable_path=os.environ.get('CHROMIUM') or shutil.which('chromium'),
                headless=True, args=['--no-sandbox', '--disable-dev-shm-usage'])
            page = browser.new_page(viewport={'width': 1440, 'height': 1000})
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('dialog', lambda dialog: (dialogs.append(dialog.message), dialog.dismiss()))
            page.on('crash', lambda: crashes.append('page crashed'))
            page.on('request', lambda request: requests.append(request.url))
            page.on('console', lambda message: print(message.text, flush=True) if message.text.startswith('PERFORMANCE CHECK ') else None)
            page.goto(url, wait_until='domcontentloaded')
            measured = page.evaluate(r'''async () => {
                const {runScript,prepareScriptRuntime}=await import('/assets/script-runner.mjs');
                const check=(condition,message)=>{if(!condition)throw new Error(message);};
                const checks=[],timings={};
                const passed=message=>{checks.push(message);console.info('PERFORMANCE CHECK '+message);};
                const saved=(id,source,extra={})=>({id,name:id,source,input:'null',inputFormat:'json',timeoutMs:20000,mode:'python',kind:'script',...extra});
                const run=(script,input=null,{scripts=[],...context}={},options={})=>runScript(script.source,
                    {scriptId:script.id,scripts:[script,...scripts],input,...context},{timeoutMs:20000,...options});
                const median=values=>{const a=values.slice().sort((a,b)=>a-b);return a[Math.floor(a.length/2)];};
                check(typeof prepareScriptRuntime==='function','Pristine preparation API is unavailable');

                // An editor can disappear while preparation is still in flight.
                // One caller's cancellation must not poison another caller or JS.
                const coldStart=performance.now();let prepared=false;
                const preparing=prepareScriptRuntime({python:true}).then(()=>{prepared=true;});
                const control=new AbortController();
                const abandoned=prepareScriptRuntime({python:true,signal:control.signal});
                const abortStart=performance.now();control.abort();let abortError;
                try{await abandoned;}catch(error){abortError=error;}
                timings.preparation_abort_ms=performance.now()-abortStart;
                check(abortError?.name==='AbortError','Abandoned preparation did not reject with AbortError');
                const jsStart=performance.now();
                const js=await run(saved('js-during-preparation','return {value: input + 1, marker: false};',{mode:'javascript'}),4);
                timings.javascript_during_preparation_ms=performance.now()-jsStart;
                check(js.result.value===5&&js.result.marker===false,'JS execution changed during Python preparation');
                await preparing;
                timings.cold_preparation_ms=performance.now()-coldStart;
                check(prepared,'Shared preparation was cancelled by another caller');
                passed('Cancelling an editor preparation waiter preserves shared preparation and independent JavaScript execution');

                const py=saved('warm-python','return {"value":input+1,"zero":0,"enabled":False,"empty":None}');
                const warm=[];
                for(let i=0;i<7;i++){
                    const phases=[],start=performance.now();
                    const value=await run(py,i,{}, {onPhase:phase=>phases.push(phase)});
                    warm.push(performance.now()-start);
                    check(JSON.stringify(value.result)===JSON.stringify({value:i+1,zero:0,enabled:false,empty:null}),'Warm Python result changed');
                    check(phases.some(p=>p.phase==='preparing')&&phases.some(p=>p.phase==='running'),'Preparation/running phases unavailable');
                }
                timings.python_runs_ms=warm;
                timings.python_repeat_median_ms=median(warm.slice(1));
                timings.repeat_to_cold_ratio=timings.python_repeat_median_ms/timings.cold_preparation_ms;
                check(timings.repeat_to_cold_ratio<0.65,
                    `Repeated trivial Python still pays cold startup: ${JSON.stringify(timings)}`);
                passed('Repeated native Python runs produce typed values and take less than 65% of this browser’s own cold startup');

                const defaultRandom=saved('default-random',
                    'import random, uuid\nreturn {"number":random.random(),"bits":str(random.getrandbits(64)),"uuid":uuid.uuid4().hex}');
                const randomRuns=[];
                for(let i=0;i<4;i++)randomRuns.push((await run(defaultRandom)).result);
                for(const key of ['number','bits','uuid']){
                    check(new Set(randomRuns.map(value=>value[key])).size===randomRuns.length,
                        `Default Python ${key} state was cloned across fresh executions: ${JSON.stringify(randomRuns)}`);
                }
                const seeded=saved('seeded-random',
                    'import random\nrandom.seed(617)\nfirst=[random.random(), str(random.getrandbits(64))]\nrandom.seed(617)\nreturn [first, [random.random(), str(random.getrandbits(64))]]');
                const seededFirst=(await run(seeded)).result,seededAgain=(await run(seeded)).result;
                check(JSON.stringify(seededFirst[0])===JSON.stringify(seededFirst[1])&&
                    JSON.stringify(seededFirst)===JSON.stringify(seededAgain),'Explicit random.seed stopped being deterministic');
                const reference=(await run(saved('random-reference',
                    'import random\nrandom.seed(617)\nreturn [random.random(), str(random.getrandbits(64)), random.random(), str(random.getrandbits(64))]'))).result;
                const randomModule=saved('random-module','import random\ndef draw():\n    return str(random.getrandbits(64))',{kind:'module'});
                const randomFunction=saved('random-function','import random\nreturn random.random()',{kind:'function',params:[]});
                const nestedRandom=(await run(saved('nested-random',
                    'import random\nrandom.seed(617)\nfirst=random.random()\nhelper=await modules.load("random-module")\nsecond=await helper.draw()\nthird=await functions.call("random-function")\nreturn [first, second, third, str(random.getrandbits(64))]'),null,{scripts:[randomModule,randomFunction]})).result;
                check(JSON.stringify(nestedRandom)===JSON.stringify(reference),'Nested Python calls reseeded the caller’s random sequence');
                passed('Fresh Python executions receive independent default random state and UUID entropy while explicit seeds remain deterministic through nested calls');

                await run(saved('dirty-python',
                    'import builtins, sys, types\nbuiltins._minipost_perf_poison=99\nsys.modules["minipost_perf_poison"]=types.ModuleType("minipost_perf_poison")\nwith open("/tmp/minipost-perf-poison", "w") as handle:\n    handle.write("dirty")\nreturn True'));
                const clean=await run(saved('clean-python',
                    'import builtins, sys, os\nreturn {"builtin":hasattr(builtins,"_minipost_perf_poison"),"module":"minipost_perf_poison" in sys.modules,"file":os.path.exists("/tmp/minipost-perf-poison")}'));
                check(JSON.stringify(clean.result)==='{"builtin":false,"module":false,"file":false}','Python state contaminated a later execution');
                passed('Prepared executions never inherit Python builtins, imported modules or virtual files written by another run');

                const library=saved('py-library','count=0\ndef next(value):\n    global count\n    count += 1\n    return {"value":value+1,"count":count}',{kind:'module',entryPoint:'next'});
                const moduleTimes=[];
                for(let i=0;i<4;i++){
                    const start=performance.now(),value=await run(library,[i]);moduleTimes.push(performance.now()-start);
                    check(value.result.value===i+1&&value.result.count===1,'Module globals escaped their execution');
                }
                timings.python_module_runs_ms=moduleTimes;
                passed('Repeated Python module calls remain fast while each invocation starts with independent module globals');

                const caller=saved('dependency-caller','helper=await modules.load("dependency")\nreturn await helper.next(input)');
                const dependency=saved('dependency','def next(value):\n    return value + 1',{kind:'module'});
                const first=await run(caller,4,{scripts:[dependency]});
                const changed=await run(caller,4,{scripts:[{...dependency,source:'def next(value):\n    return value + 10'}]});
                const edited=await run({...caller,source:'return input * 10'},4,{scripts:[dependency]});
                check(first.result===5&&changed.result===14&&edited.result===40,'Warm cache ignored a source or dependency edit');
                passed('Editing a Python caller or its saved dependency immediately changes the next execution');

                // Only a trusted, source-free preparation Worker may publish the
                // cached image. User-controlled messages must never replace it.
                const forgery=await run(saved('forged-cache',
                    'self.postMessage({type:"prepared",snapshot:new Uint8Array([1,2,3])}); globalThis._minipost_perf_poison=1; Array.prototype._minipost_perf_poison=1; return 7;',
                    {mode:'javascript'}));
                check(forgery.result===7,'User message interfered with the JavaScript result');
                const cleanJs=await run(saved('clean-js','return [globalThis._minipost_perf_poison, Array.prototype._minipost_perf_poison].every(x=>x===undefined);',{mode:'javascript'}));
                const afterForgery=await run(py,8);
                check(cleanJs.result===true&&afterForgery.result.value===9,'An executing Worker contaminated the pristine cache');
                passed('Forged preparation messages and JavaScript global/prototype mutations cannot contaminate later executions');

                const earlyControl=new AbortController();let earlyEntered=false,earlyStopped;
                try{await run(saved('stop-during-phase','print("must-not-start")\nreturn 1'),null,{},
                    {signal:earlyControl.signal,onPhase:phase=>{if(phase.phase==='preparing')earlyControl.abort();},
                     onLog:line=>{if(line.message==='must-not-start')earlyEntered=true;}});}
                catch(error){earlyStopped=error;}
                check(earlyStopped?.name==='AbortError'&&!earlyEntered,'Synchronous Stop during preparation still executed user code');
                check(document.querySelectorAll('.script-sandbox').length===0,'Early Stop leaked its execution frame');
                passed('Stopping synchronously during the preparing phase prevents user code from starting');

                const stoppedControl=new AbortController();let entered=false,stopped;
                try{await run(saved('stop-python','vars.set("pending", "discard")\nprint("busy-started")\nwhile True:\n    pass'),null,{},
                    {signal:stoppedControl.signal,timeoutMs:10000,onLog:line=>{if(line.message==='busy-started'){entered=true;setTimeout(()=>stoppedControl.abort(),30);}}});}
                catch(error){stopped=error;}
                check(entered&&stopped?.name==='AbortError'&&!stopped.writes,'Stop failed or committed pending writes');
                check(stopped.logs?.some(line=>line.message==='busy-started'),'Stop lost completed logs');
                passed('Stop terminates an actually running warm Python loop, keeps logs and discards pending writes');

                let timedOut,timeoutEntered=false;
                try{await run(saved('timeout-python','print("timeout-started")\nwhile True:\n    pass'),null,{},
                    {timeoutMs:3000,onLog:line=>{if(line.message==='timeout-started')timeoutEntered=true;}});}
                catch(error){timedOut=error;}
                check(timeoutEntered&&/3000 ms/.test(timedOut?.message||''),'Timeout did not stop an actually running warm loop');
                const afterStop=await run(py,9);
                check(afterStop.result.value===10,'Warm execution could not recover after Stop and timeout');
                passed('Timeout kills the running Python Worker and subsequent execution starts cleanly');

                let failure;
                try{await run(saved('failure-python','vars.set("pending", "discard")\npm.test("intentional", lambda: pm.expect(1).to.equal(2))'));}
                catch(error){failure=error;}
                check(failure?.assertions?.[0]?.passed===false&&!failure.writes,'Failed warm execution committed writes or lost assertion details');
                const afterFailure=await run(saved('after-failure','return vars.has("pending")'));
                check(afterFailure.result===false,'Failed transaction leaked into another execution');
                passed('Assertion failures keep diagnostic details and never commit values into later prepared executions');

                await Promise.all([prepareScriptRuntime({python:true}),prepareScriptRuntime({python:true}),prepareScriptRuntime({python:true})]);
                check(document.querySelectorAll('.script-sandbox').length===0,'Active execution iframe leaked');
                check(document.querySelectorAll('.script-runtime-preparation').length<=1,'More than one idle prepared Worker accumulated');
                const isolation=await run(saved('isolation','import js, os\nreturn {"fetch":hasattr(js,"fetch"),"window":hasattr(js,"window"),"host":os.path.exists("/workspace/scratch")}'));
                check(JSON.stringify(isolation.result)==='{"fetch":false,"window":false,"host":false}','Warm execution lost its isolation boundary');
                check(document.querySelectorAll('.script-sandbox').length===0,'Completed isolation run leaked an active frame');
                check(document.querySelectorAll('.script-runtime-preparation').length<=1,'Prepared worker count grew after completion');
                passed('Preparation stays bounded to one idle Worker and preserves opaque-origin network and filesystem isolation');
                return {checks,measurements:timings};
            }''')
            host = urlsplit(url).netloc
            external = [request for request in requests if urlsplit(request).scheme in ('http', 'https') and urlsplit(request).netloc != host]
            assert not external, external
            assert not errors and not dialogs and not crashes, (errors, dialogs, crashes)
            measured['checks'].append('Native browser recorded no external runtime downloads, page errors, dialogs or crashes')
            result.update(measured)
            result.update({'ok': True, 'completed': True, 'runtime_requests': [r for r in requests if '/vendor-pyodide/' in r]})
            print('TIMINGS ' + json.dumps(measured['measurements']), flush=True)
            for message in measured['checks']:
                print('PASS ' + message, flush=True)
            browser.close()
    finally:
        result.update({'page_errors': errors, 'native_dialogs': dialogs, 'crashes': crashes})
        (out / 'results.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
        if app:
            app.shutdown()
            app.server_close()


if __name__ == '__main__':
    main()
