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
    const outgoing = http.request(target, {method, headers: Object.fromEntries(headers), signal, agent: false}, incoming => {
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
  if (!isAppURL(request.url)) return errorResponse(403, 'このアドレスは開けません。');
  const origin = request.headers.get('origin');
  const initiator = request.initiatorOrigin;
  if ((origin !== null && origin !== APP_ORIGIN) || (initiator !== undefined && initiator !== APP_ORIGIN)) {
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
  try {
    upload = await requestBody(request, headers);
    const response = await forwardToBackend(target, {method: request.method, headers, body: upload.body, signal: request.signal});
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
    if (error.name !== 'AbortError') log(`App transport: ${error.message}`);
    return errorResponse(error.name === 'AbortError' ? 499 : 502, error.name === 'AbortError' ? '処理を停止しました。' : '内蔵サーバーとの通信に失敗しました。');
  } finally { if (upload) await upload.cleanup(); }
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
  mainWindow.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  mainWindow.webContents.on('will-navigate', (event, url) => { if (!isAppURL(url)) event.preventDefault(); });
  mainWindow.webContents.on('will-redirect', (event, url) => { if (!isAppURL(url)) event.preventDefault(); });
  mainWindow.webContents.on('will-attach-webview', event => event.preventDefault());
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
        phase: argument('--smoke-phase') || 'seed', backendBase});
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
        await fsp.writeFile(smokeOutput, JSON.stringify({ok: false, error: String(error.stack || error), phase: argument('--smoke-phase') || 'seed'}, null, 2));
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
