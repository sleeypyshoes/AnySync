'use strict';
// The Home button: only with GORILLAGEAR Studio running, and a press brings Studio's window forward. And Studio's projects, for Shoots.
//   node test/studio-home.js
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anysync-studio-'));
process.env.GORILLAGEAR_STUDIO_DIR = dir;
const studio = require('../src/main/studio');
let failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failed++; };

(async () => {
  let id = 'hub', shown = 0, screen = true, old = false;
  const flat = { name: 'Bike review', tracks: [] };
  const server = http.createServer((req, res) => {
    if (req.url === '/api/window/show' && req.method === 'POST' && req.headers['content-type'] === 'application/json') { shown++; res.statusCode = screen ? 200 : 409; res.end('{}'); }
    else if (req.url.startsWith('/api/sync/projects') && old) { res.statusCode = 404; res.end('404 page not found'); }
    else if (req.url === '/api/sync/projects') res.end(JSON.stringify({ projects: [{ id: 'a b', name: 'Bike review', parts: [] }] }));
    else if (req.url === '/api/sync/projects/a%20b') res.end(JSON.stringify(flat));
    else if (req.url.startsWith('/api/sync/projects/')) { res.statusCode = 404; res.end(JSON.stringify({ error: 'That project isn’t here.' })); }
    else res.end(JSON.stringify({ id }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  check('no Studio, no button', await studio.home(false) === false);
  check('no Studio, no projects', await studio.projects() === null && await studio.project('a b') === null);
  fs.mkdirSync(path.join(dir, 'running'));
  fs.writeFileSync(path.join(dir, 'running', 'hub.json'), JSON.stringify({ port: server.address().port, pid: 1 }));
  check('Studio running: a button, and its window is left alone', await studio.home(false) === true && shown === 0);
  check('a press brings its window forward', await studio.home(true) === true && shown === 1);
  check('its projects', ((await studio.projects()) || []).map((p) => p.name).join() === 'Bike review');
  check('and one of them, laid out', (await studio.project('a b') || {}).name === 'Bike review');
  check('one that has gone says so, in Studio\'s words', await studio.project('gone').then(() => '', (e) => e.message) === 'That project isn’t here.');
  old = true;
  check('a Studio too old to say is as if it had none', await studio.projects() === null && await studio.project('a b') === null);
  screen = false;
  check('it says when there is no window to show', await studio.home(true) === false);
  id = 'something-else';
  check('another program on that port is not Studio', await studio.home(true) === false && shown === 2);
  server.closeAllConnections(); await new Promise((r) => server.close(r));
  check('closed since', await studio.home(true) === false);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failed ? `${failed} failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
})();
