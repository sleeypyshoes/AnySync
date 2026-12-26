'use strict';
// AnySync as a page for GORILLAGEAR Studio's window: on plain Node, answering only this machine and its own page.
//   node test/page.js
//   ANYSYNC_MAIN=<path>  another copy's src/main/main.js, such as the one packed for a Raspberry Pi
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anysync-page-'));
const note = path.join(dir, 'studio', 'running', 'anysync.json');
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Any headers at all, which fetch wouldn't allow. */
const ask = (port, method, url, { body, ...headers } = {}) => new Promise((resolve, reject) => {
  const q = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers } }, (r) => {
    let text = '';
    r.on('data', (d) => { text += d; }).on('end', () => { let json = null; try { json = JSON.parse(text); } catch (_) { /* a page */ } resolve({ status: r.statusCode, text, json, headers: r.headers }); });
  });
  q.on('error', reject);
  q.end(body === undefined ? undefined : JSON.stringify(body));
});

(async () => {
  fs.mkdirSync(path.join(dir, 'Shoots', 'Bike review'), { recursive: true });
  const proc = spawn(process.execPath, [process.env.ANYSYNC_MAIN || path.join(__dirname, '..', 'src', 'main', 'main.js'), '--no-window'], {
    stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, ANYSYNC_SETTINGS: path.join(dir, 'settings'), GORILLAGEAR_STUDIO_DIR: path.join(dir, 'studio') } });
  let ended = false;
  proc.on('exit', () => { ended = true; });
  try {
    for (let i = 0; i < 100 && !fs.existsSync(note); i++) await sleep(100);
    const { port, pid } = JSON.parse(fs.readFileSync(note, 'utf8'));
    check('it says where it is', pid === proc.pid && port >= 8060);
    const ping = await ask(port, 'GET', '/api/ping');
    check('and who it is, for this machine only', ping.json.id === 'anysync' && ping.json.here_only === true && !ping.json.busy.length);
    const page = await ask(port, 'GET', '/?in=studio');
    check('its page can be shown in Studio\'s, and in no other', page.status === 200 && /start\.js/.test(page.text) && /frame-ancestors 'self' http:\/\/127\.0\.0\.1:\*/.test(page.headers['content-security-policy'] || ''));

    const own = { Origin: `http://127.0.0.1:${port}`, body: [path.join(dir, 'Shoots')] };
    const look = await ask(port, 'POST', '/api/call/page-look', own);
    check('its page can look for a folder', look.status === 200 && JSON.stringify(look.json).includes('Bike review'), String(look.status));
    check('another website can\'t', (await ask(port, 'POST', '/api/call/page-look', { ...own, Origin: 'http://evil.example' })).status === 403);
    check('nor by a name pointed here', (await ask(port, 'GET', '/api/ping', { Host: `evil.example:${port}` })).status === 403);
    check('nor a form', (await ask(port, 'POST', '/api/call/page-look', { ...own, 'Content-Type': 'text/plain' })).status === 403);
    check('only what the page may ask is there', (await ask(port, 'POST', '/api/call/constructor', own)).status === 404);

    const line = http.get({ host: '127.0.0.1', port, path: '/api/events?client=test' });
    line.on('error', () => {});
    await new Promise((r) => line.on('response', r));
    const kept = await ask(port, 'POST', '/api/quit', { body: { gently: true } });
    check('it stays while its page is open somewhere', kept.status === 409 && kept.json.busy === 'in use');
    line.destroy();
    await sleep(200);
    check('a website can\'t close it', (await ask(port, 'POST', '/api/quit', { body: {}, Origin: own.Origin })).status === 403);
    check('Studio can', (await ask(port, 'POST', '/api/quit', { body: { gently: true } })).status === 200);
    for (let i = 0; i < 50 && !ended; i++) await sleep(100);
    check('it has gone, and its note with it', ended && !fs.existsSync(note));
  } finally {
    if (!ended) proc.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failed ? `${failed} failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
