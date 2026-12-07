'use strict';

// Runs against the actual packaged Chromium and Python server, with a separate
// temporary profile supplied by CI. No test-only renderer privileges are added.
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const {once} = require('node:events');

async function inRenderer(window, source) {
  let timer;
  try {
    return await Promise.race([
      window.webContents.executeJavaScript(source, true),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Renderer smoke operation exceeded 40 seconds.')), 40000); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function waitFor(window, expression, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await inRenderer(window, expression)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Desktop smoke timed out: ' + expression);
}

async function runSmoke({window, appSession, output, phase, backendBase, diagnostics}) {
  if (!output || !['seed', 'check'].includes(phase)) throw new Error('Smoke requires --smoke-output and --smoke-phase seed/check.');
  const destination = path.resolve(output), stem = destination.replace(/\.json$/i, '');
  await fs.mkdir(path.dirname(destination), {recursive: true});
  const checks = [];
  const record = name => checks.push(name);
  const fixture = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      response.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
      response.end(JSON.stringify({method: request.method, path: request.url, body: body.toString('utf8'), bytes: body.length, desktopTokenReceived: Boolean(request.headers['x-minipost-desktop-token'])}));
    });
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const fixtureURL = `http://127.0.0.1:${fixture.address().port}/echo?desktop=smoke`;
  try {
    await waitFor(window, "document.querySelector('#connectionStatus')?.textContent.includes('connected')");
    record('native window, ES module app and authenticated backend connected');
    const security = await inRenderer(window, "({origin: location.origin, secure: isSecureContext, node: typeof require, process: typeof process})");
    if (security.origin !== 'minipost://app' || !security.secure || security.node !== 'undefined' || security.process !== 'undefined') {
      throw new Error('Renderer origin or sandbox mismatch: ' + JSON.stringify(security));
    }
    record('stable secure origin and no Node access in renderer');
    const denied = await fetch(backendBase + '/api/health');
    if (![401, 403].includes(denied.status)) throw new Error('Unauthenticated loopback API was not rejected.');
    record('loopback API rejects requests without session token');
    const worker = await inRenderer(window, `(async () => {
      const {createScriptIntelligenceClient} = await import('/assets/script-intelligence-client.mjs');
      const client = createScriptIntelligenceClient();
      try { const source = 'const value = {name: "MiniPost"}; value.';
        const result = await client.analyze(source, source.length);
        return result.engine?.name;
      } finally { client.dispose(); }
    })()`);
    if (worker !== 'TypeScript') throw new Error('Bundled language Worker did not respond.');
    record('bundled TypeScript module Worker and dictionary');
    const script = await inRenderer(window, `(async () => {
      const {runScript} = await import('/assets/script-runner.mjs');
      const result = await runScript('return {answer: input.answer + 1, node: typeof require, process: typeof process};', {input: {answer: 41}});
      return result.result;
    })()`);
    if (script?.answer !== 42 || script.node !== 'undefined' || script.process !== 'undefined') throw new Error('Isolated user-script Worker failed.');
    record('existing opaque-origin script sandbox executes without Node access');
    await inRenderer(window, `(async () => {
      const input = document.querySelector('#url'); input.value = ${JSON.stringify(fixtureURL)};
      input.dispatchEvent(new Event('input', {bubbles: true})); input.dispatchEvent(new Event('change', {bubbles: true}));
      document.querySelector('#send').click();
    })()`);
    await waitFor(window, "document.querySelector('#responseStatus')?.textContent.includes('200')");
    record('real UI request round trip through packaged Python transport');
    const transfer = await inRenderer(window, `(async () => {
      const {sendThroughProxy} = await import('/assets/transport.mjs');
      const file = new File([new Uint8Array(1024 * 1024 + 17).fill(65)], 'desktop-smoke.bin');
      const result = await sendThroughProxy({method: 'POST', url: ${JSON.stringify(fixtureURL)}, body_file: file, headers: []}, new AbortController().signal);
      const echo = JSON.parse(result.body); return {status: result.status, bytes: echo.bytes, leaked: echo.desktopTokenReceived};
    })()`);
    if (transfer.status !== 200 || transfer.bytes !== 1024 * 1024 + 17 || transfer.leaked) throw new Error('Binary transfer failed: ' + JSON.stringify(transfer));
    record('chunked binary upload and proxy request; desktop token stays private');
    const persisted = await inRenderer(window, `(async () => {
      const phase = ${JSON.stringify(phase)};
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open('minipost.desktop.smoke', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('state');
        request.onerror = () => reject(request.error); request.onsuccess = () => resolve(request.result);
      });
      try {
        const marker = await new Promise((resolve, reject) => {
          const transaction = database.transaction('state', phase === 'seed' ? 'readwrite' : 'readonly', phase === 'seed' ? {durability: 'strict'} : undefined);
          const store = transaction.objectStore('state');
          const request = phase === 'seed' ? store.put('desktop-persistent-v1', 'marker') : store.get('marker');
          transaction.onabort = () => reject(transaction.error); transaction.oncomplete = () => resolve(phase === 'seed' ? 'desktop-persistent-v1' : request.result);
        });
        if (phase === 'seed') localStorage.setItem('minipost.desktop.smoke', 'desktop-persistent-v1');
        return marker === 'desktop-persistent-v1' && localStorage.getItem('minipost.desktop.smoke') === 'desktop-persistent-v1';
      } finally { database.close(); }
    })()`);
    if (!persisted) throw new Error('IndexedDB/localStorage data did not survive a full restart.');
    record(phase === 'seed' ? 'persistent IndexedDB and localStorage seeded' : 'IndexedDB and localStorage survive a complete process restart');
    const workspace = await inRenderer(window, `(async () => {
      const phase = ${JSON.stringify(phase)};
      if (phase === 'seed') {
        const bundle = {kind: 'minipost.workspace', version: 1, exported_at: 'desktop-smoke', workspace: {version: 2, collections: [], environments: [], globals: [], tabs: [], history: [], desktopSmoke: 'persistent'}};
        const saved = await fetch('/api/workspace', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(bundle)});
        if (!saved.ok) throw new Error('Workspace save: ' + await saved.text());
      }
      const loaded = await fetch('/api/workspace'); const result = await loaded.json();
      return loaded.ok && result.workspace?.desktopSmoke === 'persistent';
    })()`);
    if (!workspace) throw new Error('Explicit workspace file save/reload failed.');
    record(phase === 'seed' ? 'workspace file saved in app user data' : 'workspace file survives a complete process restart');
    const downloadPath = stem + '-export.txt';
    const download = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {appSession.removeListener('will-download', receive); reject(new Error('Export download did not start.'));}, 15000);
      function receive(_event, item) {
        clearTimeout(timer); item.setSavePath(downloadPath);
        item.once('done', (_event, state) => state === 'completed' ? resolve() : reject(new Error('Export download: ' + state)));
      }
      appSession.once('will-download', receive);
    });
    await inRenderer(window, `(() => {
      const url = URL.createObjectURL(new Blob(['MiniPost desktop export\\n'], {type:'text/plain'}));
      const link = document.createElement('a'); link.href = url; link.download = 'MiniPost-desktop-export.txt';
      document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
    })()`);
    await download;
    if (await fs.readFile(downloadPath, 'utf8') !== 'MiniPost desktop export\n') throw new Error('Export content mismatch.');
    record('Blob export/download reaches a real local file');
    appSession.flushStorageData();
    await fs.writeFile(stem + '.png', (await window.webContents.capturePage()).toPNG());
    await fs.writeFile(destination, JSON.stringify({ok: true, phase, platform: process.platform, arch: process.arch, checks, security, diagnostics}, null, 2));
  } finally { fixture.closeAllConnections(); await new Promise(resolve => fixture.close(resolve)); }
}

module.exports = {runSmoke};
