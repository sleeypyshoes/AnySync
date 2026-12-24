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

/** Says AnySync is installed and open. Only for an installed copy: one run from source must not hide it. */
function started(launch) {
  quietly(() => {
    const before = readJson(appFile());
    writeWhole(appFile(), JSON.stringify({ ...manifest, installed_at: (before && before.installed_at) || new Date().toISOString(), launch }, null, 2));
  });
  quietly(() => writeWhole(runningFile(), JSON.stringify({ pid: process.pid })));
}
function stopped() {
  const r = readJson(runningFile());
  if (r && r.pid === process.pid) quietly(() => fs.unlinkSync(runningFile()));
}

function sharedTheme() {
  const s = readJson(settingsFile());
  return s && typeof s.theme === 'string' ? s.theme : null;
}
function shareTheme(theme) {
  quietly(() => {
    const there = fs.existsSync(settingsFile());
    const now = readJson(settingsFile());
    if (there && (!now || typeof now !== 'object' || Number(now.version) > 1)) return;   // damaged, or newer than this knows: not ours to replace
    writeWhole(settingsFile(), JSON.stringify({ version: 1, ...now, theme: String(theme) }));
  });
}

module.exports = { started, stopped, sharedTheme, shareTheme };
