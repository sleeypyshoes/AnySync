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

/** In the phone apps: nothing can be started there, so the page is given an address to open. */
async function phones() {
  for (const phone of ['ios', 'android']) {
    const home = path.join(dir, phone), shoot = path.join(home, 'Bike review, day 1'), as = path.join(dir, `${phone}.js`);
    fs.mkdirSync(shoot, { recursive: true });
    fs.symlinkSync(home, path.join(dir, `${phone}-videos`), 'junction');
    fs.writeFileSync(as, `Object.defineProperty(process, 'platform', { value: '${phone}' });`);
    const said = path.join(dir, phone, 'studio', 'running', 'anysync.json');
    const proc = spawn(process.execPath, ['--require', as, process.env.ANYSYNC_MAIN || path.join(__dirname, '..', 'src', 'main', 'main.js'), '--no-window'], {
      stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, HOME: home, ANYSYNC_SETTINGS: path.join(home, 'settings'), GORILLAGEAR_STUDIO_DIR: path.join(home, 'studio') } });
    try {
      for (let i = 0; i < 100 && !fs.existsSync(said); i++) await sleep(100);
      const { port } = JSON.parse(fs.readFileSync(said, 'utf8'));
      const own = (...body) => ({ Origin: `http://127.0.0.1:${port}`, body });
      let heard = '';
      const line = http.get({ host: '127.0.0.1', port, path: '/api/events?client=phone' }, (r) => r.on('data', (d) => { heard += d; }));
      line.on('error', () => {});
      await sleep(300);
      check(`${phone}: the page knows where it is`, (await ask(port, 'GET', '/start.js')).text.includes(`"phone":"${phone}"`));
      await ask(port, 'POST', '/api/call/open-path', own(path.join(dir, `${phone}-videos`, 'Bike review, day 1')));
      await sleep(300);
      const address = (/shareddocuments:[^"]+/.exec(heard) || [''])[0];
      if (phone === 'ios') check('ios: a folder is opened by its real address', decodeURIComponent(address) === `shareddocuments://${fs.realpathSync(shoot)}`, address);
      else check('android: a folder isn\'t opened', !heard.includes('open-address'));
      heard = '';
      await ask(port, 'POST', '/api/call/update-download-page', own());
      await sleep(300);
      check(`${phone}: a website is`, /open-address.*https:/.test(heard));
      line.destroy();
    } finally { proc.kill('SIGKILL'); }
  }
}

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

    const order = [...page.text.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    check('its settings can be a part of Studio\'s', order[0] === 'in-studio.js' && order.at(-1) === 'settings-page.js'
      && (await ask(port, 'GET', '/in-studio.js')).text.includes('giveStudioSettings') && (await ask(port, 'GET', '/settings-page.js')).text.includes("entry: 'sync'"));
    const shared = (await ask(port, 'GET', '/in-studio.js')).text;
    check('its web links are handed to Studio\'s own window, once Studio has said so', shared.includes('let links = false;') && shared.includes('links = e.data.links === true') && shared.includes('"studio-link"'));
    check('and what they show is in the page', ['pxSettings', 'pjOwn', 'fmtSubsEngine', 'subsAbout'].every((id) => page.text.includes(`id="${id}"`)));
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
    if (process.platform !== 'win32') await phones();
  } finally {
    if (!ended) proc.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failed ? `${failed} failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
