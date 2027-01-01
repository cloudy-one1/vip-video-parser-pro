'use strict';

/* 真实加载 MV3 扩展，验证 MAIN world 行为层、DNR 正负例与 HLS 备用播放器域覆盖。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const EXTENSION_SOURCE = path.join(ROOT, 'extension');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function findChrome() {
  const candidates = [];
  if (process.env.CHROME_BIN) candidates.push(process.env.CHROME_BIN);
  const playwrightRoot = path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright');
  if (fs.existsSync(playwrightRoot)) {
    const versions = fs.readdirSync(playwrightRoot).filter(name => name.startsWith('chromium-')).sort().reverse();
    for (const version of versions) {
      candidates.push(path.join(playwrightRoot, version, 'chrome-win64', 'chrome.exe'));
      candidates.push(path.join(playwrightRoot, version, 'chrome-linux', 'chrome'));
    }
  }
  candidates.push(
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  );
  const found = candidates.find(candidate => fs.existsSync(candidate));
  if (!found) throw new Error('未找到 Chrome/Edge，可设置 CHROME_BIN');
  return found;
}

function startSite(root) {
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8' };
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function waitForJson(url, timeout = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch {}
    await sleep(100);
  }
  throw new Error('等待 Chrome 调试端口超时: ' + url);
}

async function main() {
  const webRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vvpro-extension-web-'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vvpro-extension-profile-'));
  const extensionTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'vvpro-extension-copy-'));
  const extension = path.join(extensionTemp, 'extension');
  fs.cpSync(EXTENSION_SOURCE, extension, { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'ad.js'), 'window.__AD_LOADED__ = true;');
  fs.writeFileSync(path.join(webRoot, 'watch.js'), 'window.__NEGATIVE_LOADED__ = true;');

  const server = await startSite(webRoot);
  const port = server.address().port;
  fs.writeFileSync(path.join(webRoot, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><title>extension smoke</title></head><body>
<ins class="adsbygoogle" id="ad">ad</ins>
<script src="http://ads.example:${port}/ad.js"></script>
<script src="http://video.example:${port}/watch.js?next=/ad.js"></script>
</body></html>`);

  const chrome = spawn(findChrome(), [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-proxy-server',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--enable-unsafe-extension-debugging',
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
    '--host-resolver-rules=MAP lxyy.club 127.0.0.1, MAP yutujx.com 127.0.0.1, MAP ads.example 127.0.0.1, MAP video.example 127.0.0.1',
    '--remote-debugging-port=9555', `--user-data-dir=${profile}`, 'about:blank'
  ], { stdio: 'ignore' });

  let ws;
  try {
    const targets = await waitForJson('http://127.0.0.1:9555/json/list');
    const page = targets.find(target => target.type === 'page');
    assert.ok(page, 'Chrome 应提供 page target');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let seq = 0;
    const pending = new Map();
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        message.error ? waiter.reject(new Error(JSON.stringify(message.error))) : waiter.resolve(message.result);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const waitFor = async (expression, timeout = 10000) => {
      const started = Date.now();
      while (Date.now() - started < timeout) {
        try { if (await evaluate(expression)) return; } catch {}
        await sleep(100);
      }
      throw new Error('扩展注入超时: ' + expression);
    };

    await send('Page.enable');
    await send('Runtime.enable');
    for (const host of ['lxyy.club', 'yutujx.com']) {
      await send('Page.navigate', { url: `http://${host}:${port}/` });
      await waitFor("document.readyState==='complete'&&!!document.querySelector('style[data-parse-ad-shield]')");
      const state = await evaluate(`(() => {
        const opened = window.open('about:blank');
        return {
          engine: document.querySelector('style[data-parse-ad-shield]').getAttribute('data-parse-ad-shield'),
          openBlocked: !!(opened && opened.opener === null && opened.location && opened.location.href === '' && typeof opened.document.write === 'function'),
          adHidden: getComputedStyle(document.querySelector('.adsbygoogle')).display === 'none',
          positiveAdBlocked: typeof window.__AD_LOADED__ === 'undefined',
          negativeQueryLoaded: window.__NEGATIVE_LOADED__ === true
        };
      })()`);
      assert.deepEqual(state, {
        engine: '2.0.2',
        openBlocked: true,
        adHidden: true,
        positiveAdBlocked: true,
        negativeQueryLoaded: true
      }, host + ' 扩展行为不符合预期');
    }
    console.log('extension smoke ok: MAIN world / DNR positive+negative / HLS backup host');
  } finally {
    if (ws) ws.close();
    if (process.platform === 'win32' && chrome.pid) {
      spawnSync('taskkill', ['/pid', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      chrome.kill('SIGTERM');
    }
    await sleep(500);
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(webRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    fs.rmSync(extensionTemp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
