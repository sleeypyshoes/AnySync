'use strict';
// Opens the AnySync that is installed on this Windows computer, chooses a look and syncs the made-up shoot.
//   node test/installed.js        (needs playwright-core, and test/make-fixtures.js run first)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { _electron } = require('playwright-core');

const shoot = path.join(__dirname, 'fixtures', 'shoot');
const out = path.join(__dirname, 'out', 'installed');
const programs = path.join(process.env.LOCALAPPDATA, 'Programs');

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const exe = fs.readdirSync(programs).map((d) => path.join(programs, d, 'AnySync.exe')).find((f) => fs.existsSync(f));
  assert.ok(exe, 'AnySync is not installed');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // nothing from the machine's own ffmpeg: only what came with the app
  env.PATH = env.Path = `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}`;
  const app = await _electron.launch({ executablePath: exe, env });
  const page = await app.firstWindow(), errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.waitForSelector('#lookLink');
  assert.equal(await app.evaluate(({ app: a }) => a.getVersion()), require('../package.json').version);

  await page.click('#lookLink');
  await page.click('.theme[data-gg-theme=light]');
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(out, '1-look.png') });
  assert.equal(await page.evaluate(() => document.fonts.check('600 14px "GG Inter"') || [...document.fonts].some((f) => f.status === 'loaded')), true, 'no font loaded');
  await page.click('.theme[data-gg-theme=midnight]');
  await page.click('#btnLookClose');

  await app.evaluate(({ dialog }, dir) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] }); }, shoot);
  await page.click('#btnScan');
  await page.waitForFunction(() => /clips/.test(document.querySelector('#statusLine').textContent), null, { timeout: 60000 });
  await page.click('#btnSync');
  await page.waitForFunction(() => /confirmed/.test(document.querySelector('#statusLine').textContent), null, { timeout: 180000 });
  await page.waitForTimeout(1000);
  await page.screenshot({ path: path.join(out, '2-synced.png') });
  const status = await page.textContent('#statusLine');
  console.log(exe, '|', status);
  assert.match(status, /14 confirmed · 1 estimated · 1 slow motion · 1 unsynced/);
  assert.deepEqual(errors, []);
  await app.close();

  // the same app with no window, as another app starts it
  const shared = path.join(out, 'shared shoot');
  fs.rmSync(shared, { recursive: true, force: true });
  for (const [from, to] of [['CAM1_A7IV', 'Footage/Wide'], ['CAM2_FX30', 'Footage/Close'], ['MIC1', 'Audio/Lav']]) fs.cpSync(path.join(shoot, from), path.join(shared, to), { recursive: true, preserveTimestamps: true });
  fs.writeFileSync(path.join(shared, 'shoot.json'), JSON.stringify({ format: 'shoot', version: 1, name: 'Shared' }));
  const run = spawnSync(exe, ['--sync', shared], { env, encoding: 'utf8', timeout: 180000 });
  const last = JSON.parse(run.stdout.trim().split('\n').pop());
  console.log('no window:', run.status, last);
  assert.equal(run.status, 0);
  assert.match(last.result, /^(ready|check)$/);
  for (const f of ['XML/Shared synced.xml', 'Misc/AnySync/sync.json']) assert.ok(fs.existsSync(path.join(shared, f)), `${f} was not made`);
})().catch((e) => { console.error(e); process.exit(1); });
