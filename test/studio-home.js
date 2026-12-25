'use strict';
// The Home button: only with GORILLAGEAR Studio running, and a press brings Studio's window forward.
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
  let id = 'hub', shown = 0, screen = true;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/window/show' && req.method === 'POST' && req.headers['content-type'] === 'application/json') { shown++; res.statusCode = screen ? 200 : 409; res.end('{}'); } else res.end(JSON.stringify({ id }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  check('no Studio, no button', await studio.home(false) === false);
  fs.mkdirSync(path.join(dir, 'running'));
  fs.writeFileSync(path.join(dir, 'running', 'hub.json'), JSON.stringify({ port: server.address().port, pid: 1 }));
  check('Studio running: a button, and its window is left alone', await studio.home(false) === true && shown === 0);
  check('a press brings its window forward', await studio.home(true) === true && shown === 1);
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
