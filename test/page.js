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

/** On another of the person's devices: Studio passes on what the page asks, and marks it. */
async function fromAfar(port) {
  const inHome = (...p) => path.join(dir, ...p);
  for (const d of [['Videos', 'Day 1'], ['.private'], ['AppData', 'Roaming'], ['Videos', '.private']]) fs.mkdirSync(inHome(...d), { recursive: true });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'anysync-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'clip.mp4'), 'x');
    fs.writeFileSync(inHome('Videos', 'Day 1', 'clip.mp4'), 'x');
    fs.symlinkSync(outside, inHome('Videos', 'Link'), 'junction');
    const far = { 'X-Studio-Away': '1' };
    const call = (channel, ...body) => ask(port, 'POST', `/api/call/${channel}`, { Origin: `http://127.0.0.1:${port}`, ...far, body });
    const media = (p) => ask(port, 'GET', `/media?path=${encodeURIComponent(p)}`, far);
    check('the page keeps the browser\'s own right-click menu away', (await ask(port, 'GET', '/')).text.includes('<script src="right-click.js"></script>') && (await ask(port, 'GET', '/right-click.js')).status === 200);
    check('from another device: the ping says it may, through Studio', (await ask(port, 'GET', '/api/ping')).json.through_studio === true);
    check('its page knows, and which machine this is', (await ask(port, 'GET', '/start.js', far)).text.includes(`"away":true,"machine":${JSON.stringify(os.hostname())}`) && (await ask(port, 'GET', '/start.js')).text.includes('"away":false'));
    const starts = await call('page-starts');
    check('it is offered the places footage is kept', starts.json.value.some((s) => s.path === inHome('Videos')), JSON.stringify(starts.json.value.map((s) => s.path)));
    const look = await call('page-look', inHome('Videos'));
    check('it can choose a folder there, and isn\'t shown what leads elsewhere', look.status === 200 && look.json.value.dirs.map((d) => d.name).join() === 'Day 1', JSON.stringify(look.json));
    check('and make one', (await call('page-new-folder', inHome('Videos'), 'Day 2')).status === 200 && fs.existsSync(inHome('Videos', 'Day 2')));
    check('up ends at the person\'s own folder', (await call('page-look', dir)).json.value.up === null);
    check('it can scan one', (await call('scan', inHome('Videos', 'Day 1'))).status === 200);
    for (const [name, p] of [['a folder nobody offers', outside], ['one by a link', inHome('Videos', 'Link')], ['a hidden one', inHome('.private')], ['programs\' own', inHome('AppData', 'Roaming')], ['one that isn\'t a whole path', 'Videos'], ['a way round', `${inHome('Videos')}${path.sep}..${path.sep}.private`]]) {
      const said = await call('page-look', p);
      check(`not ${name}`, said.status === 403, `${said.status} ${said.text.slice(0, 80)}`);
    }
    check('nor to export to, however deep it is said', (await call('export', outside, {})).status === 403 && (await call('project-save', { root: inHome('Videos'), devices: [{ clips: [{ path: path.join(outside, 'clip.mp4') }] }] }, false)).status === 403);
    check('it can play a clip there, and no other', (await media(inHome('Videos', 'Day 1', 'clip.mp4'))).status === 200 && (await media(path.join(outside, 'clip.mp4'))).status === 403 && (await media(inHome('Videos', 'Link', 'clip.mp4'))).status === 403);
    check('it opens nothing on this screen, and updates nothing', (await Promise.all(['open-path', 'show-in-folder', 'open-log', 'update-install'].map((c) => call(c, inHome('Videos'))))).every((r) => r.status === 403));
    const dropped = await call('page-find-dropped', []);
    check('it says what is dropped has to be copied first', dropped.status === 403 && dropped.json.error.includes('Copy it there first'));
    check('it can\'t close AnySync', (await ask(port, 'POST', '/api/quit', { ...far, body: {} })).status === 403);
    check('on the machine itself nothing has changed', (await ask(port, 'POST', '/api/call/page-look', { Origin: `http://127.0.0.1:${port}`, body: [outside] })).status === 200);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
}

/** One shoot is open at a time, so one page is used at a time. */
async function oneAtATime(port) {
  const pages = [];
  const open = async (client) => {
    const p = { client, heard: '' };
    p.line = http.get({ host: '127.0.0.1', port, path: `/api/events?client=${client}&seat=1` }, (r) => r.on('data', (d) => { p.heard += d; }));
    p.line.on('error', () => {});
    await new Promise((r) => p.line.on('response', r));
    p.ask = (channel, ...body) => ask(port, 'POST', `/api/call/${channel}`, { Origin: `http://127.0.0.1:${port}`, 'X-Client': client, body });
    pages.push(p);
    return p;
  };
  const laptop = await open('laptop');
  check('a page takes the seat before anything else', (await laptop.ask('projects-list')).status === 409 && (await laptop.ask('page-take', 'a', false)).json.value.taken && (await laptop.ask('projects-list')).status === 200);
  const phone = await open('phone');
  check('a second one has to ask', (await phone.ask('page-take', 'b', false)).json.value.taken === false && (await laptop.ask('projects-list')).status === 200);
  check('then the first is told, and can change nothing any more', (await phone.ask('page-take', 'b', true)).json.value.taken && (await laptop.ask('project-new')).status === 409 && (await phone.ask('project-new')).status === 200);
  await sleep(100);
  check('it heard', laptop.heard.includes('event: elsewhere') && !phone.heard.includes('event: elsewhere'));
  const again = await open('phone-again');
  check('a page that loads again has its seat still', (await again.ask('page-take', 'b', false)).json.value.taken);
  for (const p of pages) p.line.destroy();
  await sleep(200);
  const later = await open('later');
  check('and with none open, anyone has it', (await later.ask('page-take', 'c', false)).json.value.taken);
  later.line.destroy();
  await sleep(200);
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

    await fromAfar(port);
    await oneAtATime(port);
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
