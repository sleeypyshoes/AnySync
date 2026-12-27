'use strict';
// AnySync's place in GORILLAGEAR Studio: two small files that say it is installed and
// running, and the colours all the apps share. The other apps work without any of this,
// and so does AnySync: nothing here may ever stop it.
const fs = require('fs');
const path = require('path');
const { studioDir } = require('../engine/busy');
const { writeWhole } = require('../engine/jobs');

const manifest = require('../../suite-app.json');
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };
const quietly = (fn) => { try { return fn(); } catch (_) { return null; } };
const appFile = () => path.join(studioDir(), 'apps', 'anysync.json');
const runningFile = () => path.join(studioDir(), 'running', 'anysync.json');
const settingsFile = () => path.join(studioDir(), 'settings.json');

/** Says AnySync is installed and open, and with a port, where its page is. Only for an installed copy: one run from source must not hide it. */
function started(launch, port) {
  quietly(() => {
    const before = readJson(appFile());
    if (!launch) launch = (before && before.launch) || [process.execPath, path.join(__dirname, '..', 'cli.js')];
    writeWhole(appFile(), JSON.stringify({ ...manifest, installed_at: (before && before.installed_at) || new Date().toISOString(), launch }, null, 2));
  });
  quietly(() => writeWhole(runningFile(), JSON.stringify({ pid: process.pid, ...(port ? { port } : {}) })));
}
function stopped() {
  const r = readJson(runningFile());
  if (r && r.pid === process.pid) quietly(() => fs.unlinkSync(runningFile()));
}

// The other apps lock settings.json and shoots.json before they write them, in a way Node
// can't join in with. So AnySync only ever reads those two.
function sharedTheme() {
  const s = readJson(settingsFile());
  return s && typeof s.theme === 'string' ? s.theme : null;
}

/** GORILLAGEAR Studio on this computer: is it running, and with show, bring its window forward. False when it isn't there. */
async function home(show) {
  const { port } = readJson(path.join(studioDir(), 'running', 'hub.json')) || {};
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const at = `http://127.0.0.1:${port}/api/`, wait = () => ({ redirect: 'error', signal: AbortSignal.timeout(4000) });
  try {
    if ((await (await fetch(at + 'ping', wait())).json()).id !== 'hub') return false;
    if (!show) return true;
    return (await fetch(at + 'window/show', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', ...wait() })).ok;
  } catch (_) { return false; }
}

/** Studio's projects, or one of them laid out as a timeline. Null when Studio isn't running here, or is too old to say. */
async function ask(what) {
  const { port } = readJson(path.join(studioDir(), 'running', 'hub.json')) || {};
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  let r;
  try { r = await fetch(`http://127.0.0.1:${port}/api/sync/projects${what}`, { redirect: 'error', signal: AbortSignal.timeout(20000) }); } catch (_) { return null; }
  const said = await r.json().catch(() => null);
  if (r.ok) return said;
  if (what && said && typeof said.error === 'string') throw new Error(said.error);
  return null;
}
async function projects() {
  const said = await ask('');
  return said && Array.isArray(said.projects) ? said.projects : null;
}
const project = (id) => ask(`/${encodeURIComponent(id)}`);

/** Whether this copy came with GORILLAGEAR Studio, which then updates all its parts together. */
function holds() {
  const hub = readJson(path.join(studioDir(), 'apps', 'hub.json'));
  return !!(hub && Array.isArray(hub.holds) && hub.holds.includes('anysync'));
}

module.exports = { started, stopped, sharedTheme, home, projects, project, holds };
