'use strict';

// The renderer has no Node bridge. Its fixed origin owns IndexedDB while the
// authenticated loopback server can use a different free port on every start.
const {app, BrowserWindow, dialog, Menu, protocol, session} = require('electron');
const {spawn} = require('node:child_process');
const {randomBytes} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {Readable, Transform} = require('node:stream');
const {pipeline} = require('node:stream/promises');

const APP_ORIGIN = 'minipost://app';
const APP_URL = APP_ORIGIN + '/';
const TOKEN_HEADER = 'X-MiniPost-Desktop-Token';
const MAX_BODY_BYTES = 256 * 1024 * 1024;
// Custom-scheme module loads bypass Chromium's normal HTTP host connection pool.
// Bound the private bridge rather than opening a socket for every ESM import.
const backendAgent = new http.Agent({keepAlive: true, maxSockets: 8, maxFreeSockets: 4, timeout: 0});
const smokeMode = process.argv.includes('--smoke-test');
const argument = name => {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] && !process.argv[at + 1].startsWith('--') ? process.argv[at + 1] : undefined;
};
const smokeOutput = argument('--smoke-output');
app.setName('MiniPost');
const profilePath = smokeMode && process.env.MINIPOST_USER_DATA
  ? path.resolve(process.env.MINIPOST_USER_DATA)
  : path.join(app.getPath('appData'), 'MiniPost');
try {
  // setPath requires the directory to exist, including on a brand new install.
  fs.mkdirSync(profilePath, {recursive: true, mode: 0o700});
  app.setPath('userData', profilePath);
  app.setPath('sessionData', profilePath);
} catch (error) {
  const message = `保存先を作成できませんでした。\n${profilePath}\n\n${error.message}`;
  if (smokeMode) process.stderr.write(message + '\n');
  else dialog.showErrorBox('MiniPostを起動できません', message);
  app.exit(1);
  return;
}
if (process.platform === 'win32') app.setAppUserModelId('io.github.youkanman.minipost');
protocol.registerSchemesAsPrivileged([{scheme: 'minipost', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
}}]);

let mainWindow = null;
let desktopSession = null;
let backend = null;
let backendBase = '';
let backendReady = false;
let quitting = false;
let shutdownPromise = null;
let lastBackendErrors = '';
let logFile = '';
const sessionToken = randomBytes(32).toString('hex');
const smokeDiagnostics = {console: [], network: [], transport: []};
const pendingProtocolRequests = new Map();
let protocolRequestId = 0;

function diagnosticPath(value) {
  try { return new URL(value).pathname.replace(/(\/api\/uploads\/)[a-f0-9]{64}/g, '$1[session]'); }
  catch { return ''; }
}

function diagnose(category, value) {
  if (!smokeMode) return;
  const entries = smokeDiagnostics[category];
  entries.push({time: new Date().toISOString(), ...value});
  if (entries.length > 80) entries.shift();
}

function isAppURL(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'minipost:' && url.hostname === 'app' && !url.port && !url.username && !url.password;
  } catch { return false; }
}

function log(message) {
  // Startup diagnostics never include the authentication token or request data.
  const line = `${new Date().toISOString()} ${String(message).replaceAll(sessionToken, '[redacted]')}\n`;
  if (logFile) { try { fs.appendFileSync(logFile, line, {mode: 0o600}); } catch {} }
  if (smokeMode && process.stderr) process.stderr.write(line);
}

function errorResponse(status, message) {
  return new Response(JSON.stringify({ok: false, error: message}), {
    status, headers: {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'},
  });
}

async function startBackend() {
  const userData = app.getPath('userData');
  await fsp.mkdir(userData, {recursive: true, mode: 0o700});
  logFile = path.join(userData, 'desktop.log');
  try { if ((await fsp.stat(logFile)).size > 2 * 1024 * 1024) await fsp.rename(logFile, logFile + '.previous'); } catch {}
  const command = app.isPackaged
    ? path.join(process.resourcesPath, 'backend', process.platform === 'win32' ? 'minipost-server.exe' : 'minipost-server')
    : (process.env.MINIPOST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'));
  const args = app.isPackaged ? [] : [path.join(__dirname, 'server.py')];
  backend = spawn(command, args, {cwd: userData, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: {...process.env, PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1'}});
  backend.stdin.on('error', error => { if (!quitting) log(`Backend input: ${error.code || error.message}`); });
  backend.stderr.on('data', bytes => {
    const message = bytes.toString('utf8');
    lastBackendErrors = (lastBackendErrors + message).slice(-8000);
    log('Backend: ' + message.trimEnd());
  });
  const ready = new Promise((resolve, reject) => {
    let buffer = '', settled = false;
    const timer = setTimeout(() => finish(new Error('内蔵サーバーの起動がタイムアウトしました。')), 45000);
    function finish(error, value) {
      if (settled) return;
      settled = true; clearTimeout(timer); backend.stdout.removeListener('data', receive);
      if (error) reject(error); else resolve(value);
    }
    function receive(bytes) {
      buffer += bytes.toString('utf8');
      if (buffer.length > 16384) return finish(new Error('内蔵サーバーの起動応答が不正です。'));
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const result = JSON.parse(buffer.slice(0, newline));
        if (!Number.isInteger(result.port) || result.port < 1 || result.port > 65535) throw new Error('port');
        finish(null, result);
      } catch { finish(new Error('内蔵サーバーの起動応答を読み取れませんでした。')); }
    }
    backend.stdout.on('data', receive);
    backend.once('error', error => finish(new Error(`内蔵サーバーを起動できませんでした: ${error.message}`)));
    backend.once('exit', (code, signal) => {
      if (!settled) finish(new Error(`内蔵サーバーが起動中に終了しました (${signal || code})。${lastBackendErrors}`));
      else if (backendReady && !quitting) void fail(new Error(`内蔵サーバーが終了しました (${signal || code})。`));
    });
  });
  backend.stdin.write(JSON.stringify({token: sessionToken, data_dir: userData}) + '\n');
  const result = await ready;
  backendBase = `http://127.0.0.1:${result.port}`;
  backendReady = true;
  // Consume unexpected informational stdout without allowing a full pipe to stall it.
  backend.stdout.resume();
  log(`MiniPost ${app.getVersion()} started (${process.platform}/${process.arch}).`);
}

async function requestBody(request, headers) {
  if (request.method === 'GET' || request.method === 'HEAD' || !request.body) {
    headers.delete('content-length');
    return {body: undefined, cleanup: async () => {}};
  }
  const declared = headers.get('content-length');
  if (declared !== null) {
    if (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES) throw new Error('リクエスト本文が上限を超えています。');
    return {body: request.body, cleanup: async () => {}};
  }
  // Chromium does not always expose Content-Length for protocol upload streams.
  // Spool only that case to disk so large workspaces never become a second RAM copy.
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'minipost-transfer-'));
  const filename = path.join(directory, 'body');
  const cleanup = () => fsp.rm(directory, {recursive: true, force: true});
  let length = 0;
  const bound = new Transform({transform(chunk, encoding, callback) {
    length += chunk.length;
    callback(length > MAX_BODY_BYTES ? new Error('リクエスト本文が256 MiBを超えています。') : null, chunk);
  }});
  try {
    await pipeline(Readable.fromWeb(request.body), bound, fs.createWriteStream(filename, {flags: 'wx', mode: 0o600}), {signal: request.signal});
    headers.set('Content-Length', String(length));
    const body = fs.createReadStream(filename);
    return {body, cleanup: async () => {
      if (!body.closed) {
        const closed = once(body, 'close').catch(() => {});
        body.destroy();
        await closed;
      }
      await cleanup();
    }};
  } catch (error) { await cleanup(); throw error; }
}

function forwardToBackend(target, {method, headers, body, signal}) {
  // No bridge timeout: MiniPost's request timeout (including 0 = unlimited)
  // remains authoritative. Node fetch would impose an additional 5 minute cap.
  return new Promise((resolve, reject) => {
    const outgoing = http.request(target, {method, headers: Object.fromEntries(headers), signal, agent: backendAgent}, incoming => {
      const responseHeaders = new Headers();
      for (let at = 0; at < incoming.rawHeaders.length; at += 2) responseHeaders.append(incoming.rawHeaders[at], incoming.rawHeaders[at + 1]);
      resolve({status: incoming.statusCode, statusText: incoming.statusMessage,
        headers: responseHeaders, body: Readable.toWeb(incoming)});
    });
    outgoing.once('error', reject);
    if (body) {
      const readable = typeof body.getReader === 'function' ? Readable.fromWeb(body) : body;
      pipeline(readable, outgoing, {signal}).catch(reject);
    } else outgoing.end();
  });
}

async function serveApp(request) {
  if (!isAppURL(request.url)) {
    diagnose('transport', {path: diagnosticPath(request.url), status: 403, reason: 'unexpected app URL'});
    return errorResponse(403, 'このアドレスは開けません。');
  }
  const origin = request.headers.get('origin');
  const initiator = request.initiatorOrigin;
  if ((origin !== null && origin !== APP_ORIGIN) || (initiator !== undefined && initiator !== APP_ORIGIN)) {
    diagnose('transport', {path: diagnosticPath(request.url), status: 403, origin, initiator, reason: 'unexpected origin'});
    return errorResponse(403, '別のページからのアクセスは許可されていません。');
  }
  if (!backendReady || quitting) return errorResponse(503, '内蔵サーバーが停止しています。');
  const source = new URL(request.url), target = new URL(backendBase);
  target.pathname = source.pathname; target.search = source.search;
  const headers = new Headers();
  for (const name of ['accept', 'content-type', 'content-length', 'content-encoding', 'x-minipost-offset', 'range']) {
    const value = request.headers.get(name); if (value !== null) headers.set(name, value);
  }
  headers.set(TOKEN_HEADER, sessionToken);
  headers.set('Origin', APP_ORIGIN);
  headers.set('Accept-Encoding', 'identity');
  let upload = null;
  const requestId = ++protocolRequestId;
  const requestInfo = {method: request.method, path: diagnosticPath(request.url), startedAt: Date.now()};
  if (smokeMode) pendingProtocolRequests.set(requestId, requestInfo);
  try {
    upload = await requestBody(request, headers);
    const response = await forwardToBackend(target, {method: request.method, headers, body: upload.body, signal: request.signal});
    diagnose('transport', {...requestInfo, status: response.status, elapsedMs: Date.now() - requestInfo.startedAt});
    if (response.status >= 400) log(`App transport ${requestInfo.path}: HTTP ${response.status}`);
    const responseHeaders = new Headers(response.headers);
    // The bridge does not decompress or buffer the response, or follow redirects.
    for (const name of ['transfer-encoding', 'connection', 'set-cookie']) responseHeaders.delete(name);
    responseHeaders.set('Cache-Control', 'no-store');
    responseHeaders.set('X-Content-Type-Options', 'nosniff');
    responseHeaders.set('Referrer-Policy', 'no-referrer');
    if ((responseHeaders.get('content-type') || '').includes('text/html')) {
      // Existing script runners use inline code and eval inside an opaque sandbox.
      // Their own stricter CSP still denies network access from that sandbox.
      responseHeaders.set('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; frame-src 'self' about: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'");
    }
    const location = responseHeaders.get('location');
    if (location) {
      const redirect = new URL(location, backendBase);
      if (redirect.origin !== backendBase) return errorResponse(502, '内蔵サーバーの転送先が不正です。');
      responseHeaders.set('location', APP_ORIGIN + redirect.pathname + redirect.search);
    }
    const noBody = request.method === 'HEAD' || [204, 205, 304].includes(response.status);
    return new Response(noBody ? null : response.body, {status: response.status, statusText: response.statusText, headers: responseHeaders});
  } catch (error) {
    diagnose('transport', {...requestInfo, error: error.code || error.message, elapsedMs: Date.now() - requestInfo.startedAt});
    if (error.name !== 'AbortError') log(`App transport ${requestInfo.path}: ${error.code || error.message}`);
    return errorResponse(error.name === 'AbortError' ? 499 : 502, error.name === 'AbortError' ? '処理を停止しました。' : '内蔵サーバーとの通信に失敗しました。');
  } finally { pendingProtocolRequests.delete(requestId); if (upload) await upload.cleanup(); }
}

function installMenu() {
  const edit = {label: '編集', submenu: [
    {role: 'undo', label: '元に戻す'}, {role: 'redo', label: 'やり直す'}, {type: 'separator'},
    {role: 'cut', label: '切り取り'}, {role: 'copy', label: 'コピー'}, {role: 'paste', label: '貼り付け'},
    {role: 'pasteAndMatchStyle', label: '書式なしで貼り付け'}, {role: 'delete', label: '削除'}, {role: 'selectAll', label: 'すべて選択'},
  ]};
  const template = [
    ...(process.platform === 'darwin' ? [{role: 'appMenu', label: 'MiniPost'}] : [{label: 'ファイル', submenu: [{role: 'quit', label: '終了'}]}]),
    edit,
    {label: '表示', submenu: [{role: 'reload', label: '再読み込み'}, {type: 'separator'},
      {role: 'resetZoom', label: '実際のサイズ'}, {role: 'zoomIn', label: '拡大'}, {role: 'zoomOut', label: '縮小'},
      {type: 'separator'}, {role: 'togglefullscreen', label: '全画面表示'}]},
    ...(process.platform === 'darwin' ? [{role: 'windowMenu', label: 'ウィンドウ'}] : []),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Use Chromium's editing commands so that paste, undo, and selection remain native.
// A preview frame must never invoke a command on the main editor.
async function textMenu(window, params) {
  const contents = window.webContents;
  const {frame, isEditable, editFlags:flags} = params;
  if (!frame || frame !== contents.mainFrame || !isAppURL(frame.url) || (!isEditable && !flags.canCopy)) return;
  const entries = [];
  if (isEditable) entries.push(
    {role:'undo', label:'元に戻す', enabled:flags.canUndo},
    {role:'redo', label:'やり直す', enabled:flags.canRedo}, {type:'separator'},
    {role:'cut', label:'切り取り', enabled:flags.canCut});
  entries.push({role:'copy', label:'コピー', enabled:flags.canCopy});
  if (isEditable) entries.push({role:'paste', label:'貼り付け', enabled:flags.canPaste});
  entries.push({role:'selectAll', label:'すべて選択', enabled:flags.canSelectAll});
  if (isEditable && await frame.executeJavaScript("document.activeElement?.id === 'url'")) {
    const convert = operation => {
      if (!window.isDestroyed() && frame === contents.mainFrame && isAppURL(frame.url))
        void frame.executeJavaScript(`if(document.activeElement?.id === 'url') document.activeElement.dispatchEvent(new Event('minipost-url-${operation}'))`).catch(() => {});
    };
    entries.push({type:'separator'},
      {label:params.selectionText ? '選択範囲をURLエンコード' : 'URLエンコード', click:()=>convert('encode')},
      {label:params.selectionText ? '選択範囲をURLデコード' : 'URLデコード', click:()=>convert('decode')});
  }
  if (!window.isDestroyed() && frame === contents.mainFrame) Menu.buildFromTemplate(entries).popup({window});
}

async function createWindow() {
  desktopSession = session.defaultSession;
  desktopSession.protocol.handle('minipost', serveApp);
  desktopSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(permission === 'clipboard-sanitized-write' && isAppURL(details.requestingUrl || contents.getURL()));
  });
  desktopSession.setPermissionCheckHandler((contents, permission, requestingOrigin) =>
    permission === 'clipboard-sanitized-write' && isAppURL(requestingOrigin || contents?.getURL()));
  mainWindow = new BrowserWindow({width: 1440, height: 960, minWidth: 880, minHeight: 600,
    title: 'MiniPost', backgroundColor: '#f6f8fb', show: false, autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: {nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
      contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
      webviewTag: false, spellcheck: false},
  });
  mainWindow.webContents.on('context-menu', (_event, params) => {
    void textMenu(mainWindow, params).catch(error => log('Text menu: ' + error.message));
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  mainWindow.webContents.on('will-navigate', (event, url) => { if (!isAppURL(url)) event.preventDefault(); });
  mainWindow.webContents.on('will-redirect', (event, url) => { if (!isAppURL(url)) event.preventDefault(); });
  mainWindow.webContents.on('will-attach-webview', event => event.preventDefault());
  if (smokeMode) {
    mainWindow.webContents.on('console-message', details => {
      if (!['warning', 'error'].includes(details.level)) return;
      const message = String(details.message || '').replaceAll(sessionToken, '[redacted]').slice(0, 2000);
      diagnose('console', {level: details.level, message, path: diagnosticPath(details.sourceId), line: details.lineNumber});
      log(`Renderer ${details.level}: ${message}`);
    });
    mainWindow.webContents.on('did-fail-load', (_event, code, description, url, mainFrame) => {
      diagnose('network', {path: diagnosticPath(url), code, error: description, mainFrame});
    });
    mainWindow.webContents.on('preload-error', (_event, _preload, error) => {
      diagnose('console', {level: 'error', message: String(error.message).slice(0, 2000)});
    });
    desktopSession.webRequest.onErrorOccurred(details => {
      if (isAppURL(details.url)) diagnose('network', {path: diagnosticPath(details.url), error: details.error, resourceType: details.resourceType, fromCache: details.fromCache});
    });
  }
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (!quitting) void fail(new Error(`画面の処理が終了しました (${details.reason})。`));
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  installMenu();
  await mainWindow.loadURL(APP_URL);
  mainWindow.show();
  if (smokeMode) {
    const {runSmoke} = require('./smoke.cjs');
    try {
      await runSmoke({window: mainWindow, appSession: desktopSession, output: smokeOutput,
        phase: argument('--smoke-phase') || 'seed', backendBase, diagnostics: smokeDiagnostics});
      await shutdown(0);
    } catch (error) { await fail(error); }
  }
}

async function stopBackend() {
  const child = backend;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.stdin.end();
  await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 1500))]);
  }
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

function shutdown(code = 0) {
  if (shutdownPromise) return shutdownPromise;
  quitting = true;
  shutdownPromise = (async () => {
    try { desktopSession?.flushStorageData(); } catch {}
    backendAgent.destroy();
    await stopBackend();
    app.exit(code);
  })();
  return shutdownPromise;
}

async function fail(error) {
  if (quitting) return;
  log(error.stack || error.message || error);
  if (smokeMode) {
    if (smokeOutput) {
      try {
        await fsp.mkdir(path.dirname(path.resolve(smokeOutput)), {recursive: true});
        let renderer = null, timer;
        try {
          if (mainWindow && !mainWindow.isDestroyed()) renderer = await Promise.race([
            mainWindow.webContents.executeJavaScript(`({readyState: document.readyState, saveState: document.querySelector('#saveState')?.textContent, connection: document.querySelector('#connectionStatus')?.textContent, resources: performance.getEntriesByType('resource').slice(-120).map(value => ({name: value.name.split('?')[0], type: value.initiatorType, duration: value.duration, status: value.responseStatus}))})`),
            new Promise(resolve => {timer = setTimeout(() => resolve({error: 'renderer diagnostics timed out'}), 1500);}),
          ]);
        } catch (failure) { renderer = {error: String(failure.message)}; }
        finally { clearTimeout(timer); }
        await fsp.writeFile(smokeOutput, JSON.stringify({ok: false, error: String(error.stack || error), phase: argument('--smoke-phase') || 'seed',
          diagnostics: smokeDiagnostics, pending: [...pendingProtocolRequests.values()], renderer}, null, 2));
        if (mainWindow && !mainWindow.isDestroyed()) await fsp.writeFile(smokeOutput.replace(/\.json$/i, '') + '.png', (await mainWindow.webContents.capturePage()).toPNG());
      } catch {}
    }
  } else {
    dialog.showErrorBox('MiniPostを起動できません', `${error.message || error}\n\nログ: ${logFile || app.getPath('userData')}`);
  }
  await shutdown(1);
}

app.on('before-quit', event => { if (!quitting) { event.preventDefault(); void shutdown(); } });
app.on('window-all-closed', () => app.quit());
app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.on('exit', () => { if (backend && backend.exitCode === null && backend.signalCode === null) backend.kill(); });

if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(async () => { await startBackend(); await createWindow(); }).catch(error => void fail(error));
