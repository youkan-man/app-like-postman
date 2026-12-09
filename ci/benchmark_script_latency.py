"""Measure script latency against a source checkout or a git-archive snapshot.

Usage: python ci/benchmark_script_latency.py SOURCE_ROOT OUTPUT_DIR

SOURCE_ROOT must contain the application, static assets and test helpers.
CHROMIUM selects an existing executable; otherwise Playwright's installed
Chromium is used. Install the project browser-test dependencies beforehand.
Run baseline and candidate serially on the same otherwise-idle machine.

UI timings use trusted button clicks and end when the real rendered result
changes to its terminal state. No runtime, transport, Worker, storage or clock
is replaced. The complete samples and before/after source fingerprints are
written to OUTPUT_DIR/results.json; paths to local workspaces are not recorded.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import statistics
import sys

parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
parser.add_argument('source_root', type=Path, help='Checkout or archive containing app.py, static/ and tests/')
parser.add_argument('output_dir', type=Path, help='Directory for JSON measurements and screenshots')
parser.add_argument('--source-ref', default=None, help='Optional commit SHA or descriptive label for the measured source')
args = parser.parse_args()
root = args.source_root.resolve()
out = args.output_dir.resolve()
out.mkdir(parents=True, exist_ok=True)
source_paths = (
    'static/script-runner.mjs', 'static/python-runtime.mjs', 'static/script-worker.mjs',
    'static/script-workspace.mjs', 'static/script-workspace.css', 'static/no-code-editor.mjs',
    'static/no-code.css', 'static/studio.mjs',
)


def source_hashes():
    return {name: hashlib.sha256((root / name).read_bytes()).hexdigest() for name in source_paths}


before_hashes = source_hashes()
sys.path.insert(0, str(root / 'tests'))
from test_proxy import proxy, start_server
from ui_standalone_scripts import READ_WORKSPACE
from playwright.sync_api import sync_playwright, expect

app, url = start_server(proxy.Handler)
report = {'ok': False, 'completed': False, 'mode': 'native Chromium HTTP',
          'source_ref': args.source_ref, 'source_before': before_hashes,
          'page_errors': [], 'runtime': {}, 'ui': {}}
try:
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get('CHROMIUM') or p.chromium.executable_path, headless=True,
                                    args=['--no-sandbox', '--disable-dev-shm-usage'])
        report['browser_version'] = browser.version
        report['viewport'] = {'width': 1440, 'height': 1000}
        page = browser.new_page(viewport={'width': 1440, 'height': 1000})
        page.on('pageerror', lambda error: report['page_errors'].append(str(error)))
        requests, workers = [], []
        page.on('request', lambda request: requests.append(request.url))
        page.on('worker', lambda worker: workers.append(worker.url))
        page.on('console', lambda message: print(message.text, flush=True) if message.text.startswith('PERFBASE ') else None)
        page.goto(url, wait_until='domcontentloaded')
        expect(page.locator('#connectionStatus')).to_contain_text('connected')
        page.evaluate("""() => {window.__sandboxAdds=0;new MutationObserver(records=>{for(const r of records)for(const n of r.addedNodes)if(n.nodeType===1&&n.matches('.script-sandbox'))window.__sandboxAdds++;}).observe(document.body,{childList:true});}""")
        report['runtime'] = page.evaluate(r'''async () => {
            const {runScript}=await import('/assets/script-runner.mjs');
            const result={};
            const saved=(id,source,extra={})=>({id,name:id,mode:'javascript',kind:'script',source,inputFormat:'json',input:'null',timeoutMs:20000,...extra});
            const run=async(script,input=1)=>runScript(script.source,{scriptId:script.id,scripts:[script],input:script.kind==='module'?[input]:input},{timeoutMs:20000});
            const bench=async(name,script,repeats=6)=>{
                const durations=[],values=[],framesStart=window.__sandboxAdds;
                for(let i=0;i<repeats;i++){
                    const start=performance.now();const value=await run(script,i);
                    durations.push(performance.now()-start);values.push(value.result);
                }
                result[name]={durations,values,frames:window.__sandboxAdds-framesStart};
                console.log('PERFBASE '+name+' '+JSON.stringify(result[name]));
            };
            await bench('javascript',saved('js','return input + 1;'),10);
            await bench('python',saved('py','return input + 1',{mode:'python'}));
            await bench('javascript_module',saved('jsmod','let count=0; exports.increment = value => ({value:value+1,count:++count});',{kind:'module',entryPoint:'increment'}));
            await bench('python_module',saved('pymod','count=0\ndef increment(value):\n    global count\n    count += 1\n    return {"value":value+1,"count":count}',{mode:'python',kind:'module',entryPoint:'increment'}));
            return result;
        }''')
        for key, result in report['runtime'].items():
            result['first_ms'] = result['durations'][0]
            result['repeat_median_ms'] = statistics.median(result['durations'][1:])
            expected = list(range(1, len(result['durations']) + 1))
            if key.endswith('module'):
                assert result['values'] == [{'value': item, 'count': 1} for item in expected], result
            else:
                assert result['values'] == expected, result
            print(key, json.dumps({k:v for k,v in result.items() if k != 'values'}), flush=True)
        report['runtime_requests'] = [request for request in requests if '/vendor-pyodide/' in request]
        report['runtime_workers'] = len(workers)
        (out / 'runtime.json').write_text(json.dumps(report, indent=2) + '\n')

        # Fresh browser page: UI timings include the actual click and rendered result.
        page.close()
        page = browser.new_page(viewport={'width': 1440, 'height': 1000})
        page.on('pageerror', lambda error: report['page_errors'].append(str(error)))
        scripts = [
            {'id':'speed-js','name':'Speed JS','mode':'javascript','kind':'script','source':'return input + 1;', 'inputFormat':'json','input':'1','timeoutMs':20000},
            {'id':'speed-py','name':'Speed Python','mode':'python','kind':'script','source':'return input + 1', 'inputFormat':'json','input':'1','timeoutMs':20000},
            {'id':'speed-module','name':'Speed Python module','mode':'python','kind':'module','entryPoint':'increment',
             'source':'count=0\ndef increment(value):\n    global count\n    count += 1\n    return {"value":value+1,"count":count}', 'inputFormat':'json','input':'[1]','timeoutMs':20000}
        ]
        relation = {'id':'speed-plan','name':'Repeated Python steps','steps':[
            {'id':f'py-step-{i}','type':'script','scriptId':'speed-module','inputFormat':'arguments','functionName':'increment',
             'arguments':[{'source':'literal','valueType':'number','value':str(i),'path':''}],'resultVariable':f'result{i}'} for i in range(5)
        ],'stopOnError':True}
        initial = {'version':2,'collections':[{'_mpId':'speed-collection','info':{'name':'Script speed'},'item':[
            {'_mpId':'speed-flow','name':'Repeated Python steps','request':{'type':'relation','relation':relation}}
        ]}],'scripts':scripts,'environments':[],'environmentId':'','globals':[],'tabs':[],'history':[],'scriptData':{},
            'scriptBindings':{},'relations':[],'relationRuns':[],'collapsed':[],'theme':'light'}
        page.goto(url, wait_until='domcontentloaded')
        expect(page.locator('#connectionStatus')).to_contain_text('connected')
        page.locator('#import').click()
        page.get_by_label('インポートJSON',exact=True).fill(json.dumps({'kind':'minipost.workspace','version':1,'workspace':initial}))
        page.locator('#modalSubmit').click()
        expect(page.locator('#modalTitle')).to_contain_text('全体バックアップ')
        with page.expect_navigation(wait_until='domcontentloaded'):
            page.locator('#modalSubmit').click()
        expect(page.locator('#connectionStatus')).to_contain_text('connected')
        page.evaluate(r'''() => {
            window.__uiSpeed={active:null,measurements:[]};
            document.addEventListener('click',event=>{
                if(event.target.closest('#runStandaloneScript,#send'))window.__uiSpeed.active={start:performance.now(),kind:event.target.closest('#runStandaloneScript')?'script':'relation',trusted:event.isTrusted};
            },true);
            new MutationObserver(()=>{
                const active=window.__uiSpeed.active;if(!active)return;
                const target=document.querySelector(active.kind==='script'?'#standaloneScriptStatus':'#relationRunLog');
                const state=target?.getAttribute(active.kind==='script'?'data-state':'data-run-status');
                if(state==='running'){active.runningObserved=true;return;}
                if(active.runningObserved&&['success','error','succeeded','failed','cancelled'].includes(state)){
                    window.__uiSpeed.measurements.push({...active,state,duration:performance.now()-active.start});window.__uiSpeed.active=null;
                }
            }).observe(document.body,{subtree:true,attributes:true,childList:true});
        }''')
        def run_ui(button, state='success'):
            before=page.evaluate('window.__uiSpeed.measurements.length')
            button.click()
            try:
                page.wait_for_function('(before)=>window.__uiSpeed.measurements.length>before',arg=before,timeout=60000)
            except Exception:
                page.screenshot(path=str(out/'failure.png'),full_page=True)
                print('UI FAILURE',page.evaluate("({measure:window.__uiSpeed,status:document.querySelector('#relationRunLog')?.outerHTML,body:document.body.innerText})"),report['page_errors'],flush=True)
                raise
            record=page.evaluate('window.__uiSpeed.measurements.at(-1)')
            assert record['trusted'] and record['runningObserved'] and record['state']==state, record
            return record['duration']
        for kind,identifier in [('javascript','speed-js'),('python','speed-py'),('python_module','speed-module')]:
            page.locator('#sidebarTabs [data-sidebar="scripts"]').click()
            page.locator(f'[data-script-id="{identifier}"] .tree-open').click()
            durations=[]
            for i in range(4):
                durations.append(run_ui(page.locator('#runStandaloneScript')))
                result=json.loads(page.locator('#standaloneScriptResult').inner_text())
                assert result==({'value':2,'count':1} if kind=='python_module' else 2),result
            report['ui'][kind]={'durations':durations,'first_ms':durations[0],'repeat_median_ms':statistics.median(durations[1:])}
            (out/'results.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
            page.screenshot(path=str(out/(kind+'-ui.png')),full_page=True)
            print('UI',kind,json.dumps(report['ui'][kind]),flush=True)
        page.locator('#sidebarTabs [data-sidebar="collections"]').click()
        page.locator('[data-item-id="speed-flow"] .tree-open').click()
        durations=[]
        for i in range(2):
            durations.append(run_ui(page.locator('#send'),'succeeded'))
            expect(page.locator('#saveState')).to_have_text('ローカルに保存済み')
            run=page.evaluate(READ_WORKSPACE)['relationRuns'][-1]
            assert run['status']=='succeeded' and len(run['entries'])==5,run
            assert [entry['result'] for entry in run['entries']]==[{'value':n+1,'count':1} for n in range(5)],run
        report['ui']['five_python_steps']={'durations':durations}
        print('UI five_python_steps',json.dumps(durations),flush=True)
        page.screenshot(path=str(out/'python-relation-ui.png'),full_page=True)
        assert not report['page_errors'],report['page_errors']
        report.update({'ok': True, 'completed': True})
        (out/'results.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
        browser.close()
finally:
    report['source_after'] = source_hashes()
    report['source_unchanged'] = report['source_before'] == report['source_after']
    if not report['source_unchanged']:
        report['ok'] = False
    (out/'results.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    app.shutdown()
    app.server_close()
    if not report['source_unchanged']:
        raise RuntimeError('Source files changed during the measurement; repeat against a stable checkout')
