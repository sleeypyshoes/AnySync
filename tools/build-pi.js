'use strict';
// Packs AnySync for a Raspberry Pi: the engine, --sync, and the page that GORILLAGEAR Studio shows. No window of its own.
//   node tools/build-pi.js        writes dist/AnySync-<version>-pi.tar.gz
//
// Nothing in it is compiled, so it can be made on any computer. It uses the Pi's own Node,
// ffmpeg and ffprobe, because ffprobe-static has none for 64-bit ARM.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const { version } = require('../package.json');
const name = `AnySync-${version}-pi`;
const dist = path.join(root, 'dist');
const stage = path.join(dist, name);

fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(path.join(stage, 'src'), { recursive: true });
for (const f of ['src/cli.js', 'src/engine', 'src/main', 'src/page', 'src/renderer', 'src/assets', 'LICENSE']) fs.cpSync(path.join(root, f), path.join(stage, f), { recursive: true });
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: 'anysync', version, license: 'MIT', private: true }, null, 2) + '\n');
// what this version does: no window of its own, and it is updated by hand or with Studio
const { window: _w, updates: _u, ...suite } = require('../suite-app.json');
fs.writeFileSync(path.join(stage, 'suite-app.json'), JSON.stringify({ ...suite, version, runs_on: ['pi'], window: { desktop: false, fullscreen: false, none: true }, provides: { 'shoot.sync': suite.provides['shoot.sync'], 'export.timeline': 1 } }, null, 2) + '\n');
for (const f of ['install.sh', 'READ ME.txt']) fs.copyFileSync(path.join(__dirname, 'pi', f), path.join(stage, f));
fs.chmodSync(path.join(stage, 'install.sh'), 0o755);
fs.chmodSync(path.join(stage, 'src', 'cli.js'), 0o755);
const out = path.join(dist, `${name}.tar.gz`);
execFileSync('tar', ['--owner=0', '--group=0', '-czf', out, '-C', dist, name]);
fs.rmSync(stage, { recursive: true });
console.log(out, `${Math.round(fs.statSync(out).size / 1024)} KB`);
