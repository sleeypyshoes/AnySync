'use strict';
// Recording comes first: before and during heavy work, ask the other GORILLAGEAR Studio
// apps open on this machine whether they are busy, and pause while any of them is.
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

/** Where the suite's apps say they are installed and running. */
function studioDir(env = process.env, home = os.homedir()) {
  if (env.GORILLAGEAR_STUDIO_DIR) return env.GORILLAGEAR_STUDIO_DIR;
  if (process.platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'GorillaGear', 'Studio');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'GorillaGear', 'Studio');
  return path.join(home, '.local', 'share', 'gorillagear', 'studio');
}

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };
const listJson = (dir) => { try { return fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch (_) { return []; } };

/** The ports the other apps answer on: the one each says it is using, else its usual one. */
function ports(dir = studioDir()) {
  const found = new Map();
  const add = (id, port) => { if (id !== 'anysync' && Number.isInteger(port) && port > 0 && port < 65536) found.set(id, port); };
  for (const n of listJson(path.join(dir, 'apps'))) { const a = readJson(path.join(dir, 'apps', n)); add(path.basename(n, '.json'), a && a.serves && a.serves.port); }
  for (const n of listJson(path.join(dir, 'running'))) { const r = readJson(path.join(dir, 'running', n)); add(path.basename(n, '.json'), r && r.port); }
  return found;
}

/** Asks one app: a list of what it is busy with, null when it isn't there, undefined when it was too slow to say. */
function ask(port) {
  return new Promise((resolve) => {
    let body = '';
    const req = http.get({ host: '127.0.0.1', port, path: '/api/ping', timeout: 2000 }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; if (body.length > 65536) req.destroy(); });
      res.on('end', () => {
        try { const p = JSON.parse(body); resolve(Array.isArray(p.busy) ? p.busy.map(String) : []); } catch (_) { resolve(null); }
      });
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => { resolve(undefined); req.destroy(); });
    req.on('error', () => resolve(null));
  });
}

/**
 * Pauses gate whenever another app is busy and lets it go again afterwards. Resolves once
 * the first look is done. onChange(app) gets the busy app's id, or null when work goes on.
 */
async function watchBusy(gate, { dir, everyMs = 4000, onChange = () => {} } = {}) {
  const last = new Map();
  let current = null, stopped = false, timer = null;
  async function look() {
    const asked = ports(dir);
    await Promise.all([...asked].map(async ([id, port]) => {
      const busy = await ask(port);
      if (busy !== undefined) last.set(id, !!(busy && busy.length));   // too slow to answer: what it last said still holds
    }));
    if (stopped) return;
    const now = [...asked.keys()].find((id) => last.get(id)) || null;
    if (now && !gate.paused) await gate.pause();
    else if (!now && gate.paused) await gate.resume();
    if (now !== current) { current = now; onChange(now); }
  }
  const next = () => { if (!stopped) timer = setTimeout(async () => { await look(); next(); }, everyMs); };
  await look();
  next();
  return () => { stopped = true; clearTimeout(timer); gate.release(); };
}

module.exports = { studioDir, ports, watchBusy };
