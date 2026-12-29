'use strict';
// AnySync as a page, for GORILLAGEAR Studio's window: the same page and the same work as in AnySync's own window, with this in
// place of Electron's messages. It answers this computer only, and only its own page: it can read files, so no website may ask.
// A page on another device comes through Studio, which lets it in, passes on what it asks and says so: see away.js.
//
//   POST /api/call/<channel>  [arguments]   what the page would ask the main process
//   GET  /api/events?client=  what the main process would tell the page (server-sent events)
//   GET  /media?path=         a clip for the viewer
//   GET  /api/ping            who this is, as every app of the suite answers it
const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { MEDIA, typeOf } = require('./types');
const places = require('./places');
const away = require('./away');

const PORT = 8060;
const RENDERER = path.join(__dirname, '..', 'renderer');
const ASSETS = path.join(__dirname, '..', 'assets');
const MOST = 32 * 1024 * 1024;       // a project with thousands of clips is a few

const handlers = new Map();
const clients = new Map();            // id -> its open line
const questions = new Map();          // id -> { client, answer }: a folder or file being chosen
const asking = new AsyncLocalStorage();   // which page a call came from
const out = new Set();                // the pages that aren't the one being used: AnySync has one shoot open at a time
let holder = null;                    // { client, seat } of the one that is. A page that loads again has the same seat
let info = {}, server = null, port = 0;

/** Stands where Electron's ipcMain does: keeps the same handlers for the page. */
const over = (ipcMain) => ({ handle(channel, fn) { handlers.set(channel, fn); ipcMain.handle(channel, fn); } });

const tell = (line, event, data) => line.write(`event: ${event}\ndata: ${JSON.stringify(data === undefined ? null : data)}\n\n`);
function send(channel, payload) { for (const [id, line] of clients) if (!out.has(id)) tell(line, 'message', { channel, payload }); }

/** The page asking becomes the one that is used. If another is open, only once the person has said so (now). */
function take(seat, now) {
  const client = asking.getStore(), old = holder;
  if (old && old.client !== client) {
    const open = clients.get(old.client);
    if (open && old.seat !== seat && !now) return { taken: false };
    out.add(old.client);
    if (open) tell(open, 'elsewhere');
  }
  holder = { client, seat };
  out.delete(client);
  return { taken: true };
}

/** Electron's showOpenDialog, asked in the page that made the call. */
function choose(options) {
  const client = asking.getStore(), line = clients.get(client);
  if (!line) return Promise.resolve({ canceled: true, filePaths: [] });
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    questions.set(id, { client, answer: (p) => { questions.delete(id); resolve(p ? { canceled: false, filePaths: [p] } : { canceled: true, filePaths: [] }); } });
    tell(line, 'choose', { id, title: options.title || 'Choose', start: options.defaultPath || null, folder: (options.properties || []).includes('openDirectory'),
      make: (options.properties || []).includes('createDirectory'), types: (options.filters || []).flatMap((f) => f.extensions) });
  });
}

const OWN = {
  'page-take': take,
  'page-starts': () => places.starts(),
  'page-look': (dir, types) => places.look(dir, types),
  'page-new-folder': (dir, name) => places.newFolder(dir, name),
  'page-find-dropped': (things) => places.findDropped(things),
  'page-chosen': (id, p) => { const q = questions.get(id); if (q && q.client === asking.getStore()) q.answer(p); return true; },
};

function read(req, list = true) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (d) => { size += d.length; if (size > MOST) { reject(new Error('Too much at once.')); req.destroy(); } else parts.push(d); });
    req.on('end', () => { try { const v = JSON.parse(Buffer.concat(parts).toString('utf8') || '[]'); if (list && !Array.isArray(v)) throw new Error(); resolve(v); } catch (_) { reject(new Error('That wasn\'t understood.')); } });
    req.on('error', reject);
  });
}

/** From AnySync's own page, or a program that is no browser. Another website could point its own name here, so the name counts too. */
function ours(req) {
  const name = String(req.headers.host || '').replace(/:\d+$/, '');
  if (name !== '127.0.0.1' && name !== 'localhost') return false;
  const { origin } = req.headers;
  return !origin || origin === `http://${req.headers.host}`;
}
const fromPage = (req) => { const site = req.headers['sec-fetch-site']; return !site || site === 'same-origin'; };

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value === undefined ? null : value));
}

function file(req, res, at, type, headers = {}) {
  fs.stat(at, (err, s) => {
    if (err || !s.isFile()) { res.writeHead(404).end(); return; }
    let start = 0, end = s.size - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2]) && s.size) {
      if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); } else start = Math.max(0, s.size - Number(m[2]));
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${s.size}` }).end(); return; }
      status = 206;
    }
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': s.size ? end - start + 1 : 0, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', ...headers,
      ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${s.size}` } : {}) });
    if (req.method === 'HEAD' || !s.size) { res.end(); return; }
    const from = fs.createReadStream(at, { start, end });
    from.on('error', () => res.destroy());
    res.on('close', () => from.destroy());
    from.pipe(res);
  });
}

const FRAMES = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*";

async function serve(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (!ours(req)) { json(res, 403, { error: 'AnySync only answers its own page.' }); return; }
  if (req.method === 'GET' && url.pathname === '/api/ping') {
    json(res, 200, { app: 'anysync', id: 'anysync', kind: 'app', suite: 1, version: info.version, api: 1, pid: process.pid, busy: info.busy(), here_only: true, through_studio: true, ts: Date.now() });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/quit' && !req.headers.origin) { json(res, 200, { busy: info.busy()[0] || '' }); return; }
  const far = away.isAway(req);
  if (far && url.pathname === '/api/quit') { json(res, 403, { error: 'Only Studio can do that.' }); return; }
  if (req.method === 'POST') {
    if (!fromPage(req) && url.pathname !== '/api/quit' || !/^application\/json\b/.test(req.headers['content-type'] || '')) { json(res, 403, { error: 'That came from another page, so it was refused.' }); return; }
    if (url.pathname === '/api/quit') {        // Studio is closing, or being updated. Work that is going on isn't stopped for it
      if (req.headers.origin) { json(res, 403, { error: 'Only Studio can do that.' }); return; }
      const { gently } = (await read(req, false).catch(() => null)) || {};     // gently: nor while a page of it is still open
      const busy = info.busy()[0] || (gently && clients.size ? 'in use' : '');
      if (busy) { json(res, 409, { error: 'AnySync is busy.', busy }); return; }
      json(res, 200, {});
      setTimeout(info.quit, 100);
      return;
    }
    const channel = decodeURIComponent(url.pathname.replace(/^\/api\/call\//, ''));
    const fn = url.pathname.startsWith('/api/call/') ? (Object.hasOwn(OWN, channel) ? OWN[channel] : handlers.get(channel)) : null;
    if (!fn) { json(res, 404, { error: 'There is no such thing to ask.' }); return; }
    try {
      const args = await read(req), client = String(req.headers['x-client'] || '');
      if (out.has(client) && channel !== 'page-take') { json(res, 409, { error: 'Sync is being used somewhere else now.', elsewhere: true }); return; }
      if (far) away.check(channel, args, info);
      const said = await asking.run(client, () => (Object.hasOwn(OWN, channel) ? fn(...args) : fn({}, ...args)));
      json(res, 200, { value: far ? away.shown(channel, said, info) : said });
    } catch (e) { json(res, e instanceof away.Refused ? 403 : 500, { error: String((e && e.message) || e) }); }
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
  if (url.pathname === '/api/events') {
    if (!fromPage(req)) { res.writeHead(403).end(); return; }
    const id = url.searchParams.get('client') || crypto.randomUUID();
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(':\n\n');
    clients.set(id, res);
    // it only hears what happens once it has the seat. One that lost it while it was asleep is told now
    if (url.searchParams.has('seat') && !(holder && holder.client === id)) { if (out.has(id)) tell(res, 'elsewhere'); out.add(id); }
    const alive = setInterval(() => res.write(':\n\n'), 20000);
    res.on('close', () => {
      clearInterval(alive);
      if (clients.get(id) !== res) return;
      clients.delete(id);
      // the page is loading again or gone: nobody is left to answer
      setTimeout(() => { if (!clients.has(id)) for (const q of [...questions.values()]) if (q.client === id) q.answer(null); }, 5000).unref();
    });
    return;
  }
  if (url.pathname === '/media') {
    const at = url.searchParams.get('path') || '';
    if (!fromPage(req) || !path.isAbsolute(at) || !MEDIA.has(path.extname(at).slice(1).toLowerCase())) { res.writeHead(403).end(); return; }
    if (far && (/(^|[\\/])\.\.([\\/]|$)/.test(at) || !away.gate(info)(at))) { res.writeHead(403).end(); return; }
    file(req, res, at, typeOf(at), { 'Cache-Control': 'no-store' });
    return;
  }
  if (url.pathname === '/start.js') {        // what the page needs before anything can be asked
    if (!fromPage(req)) { res.writeHead(403).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`window.anysyncPage = ${JSON.stringify({ ...info.page(), away: far, machine: os.hostname() }).replace(/</g, '\\u003c')};`);
    return;
  }
  const name = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
  const top = name.startsWith('/assets/') ? ASSETS : RENDERER, at = path.join(top, name.replace(/^\/assets\//, '/'));
  if (!at.startsWith(top + path.sep)) { res.writeHead(404).end(); return; }
  file(req, res, at, typeOf(at), { 'Cache-Control': 'no-cache', 'Content-Security-Policy': FRAMES });
}

/** Starts answering, on the first free port from 8060. what: { version, busy(), page(), quit(), port, projectsDir, practice: its folder } */
async function start(what) {
  info = what;
  server = http.createServer((req, res) => { serve(req, res).catch(() => { if (!res.headersSent) res.writeHead(400); res.end(); }); });
  const first = what.port == null ? PORT : what.port;
  for (let p = first; ; p++) {
    const ok = await new Promise((resolve, reject) => {
      const no = (e) => { if ((e.code === 'EADDRINUSE' || e.code === 'EACCES') && first && p < first + 9) resolve(false); else reject(e); };
      server.once('error', no);
      server.listen(p, '127.0.0.1', () => { server.off('error', no); resolve(true); });
    });
    if (ok) break;
  }
  port = server.address().port;
  return port;
}

module.exports = { start, over, send, choose, port: () => port, open: () => clients.size };
