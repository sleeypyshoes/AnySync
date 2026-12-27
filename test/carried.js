'use strict';
// The settings that come along to the person's other machine: both halves, with two machines that each have an own window and a page.
//   node test/carried.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anysync-carried-'));
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail !== undefined ? `  (${JSON.stringify(detail)})` : ''}`); if (!ok) failed++; };
const { together } = require('../src/main/carried');
const own = (machine) => path.join(dir, machine, 'settings-anysync.json'), waiting = (machine) => path.join(dir, machine, 'settings-for-anysync.json');

// The lines of the page that keep these settings, as they are in it
const app = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const page = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
const part = (from, to) => { const a = app.indexOf(from), b = app.indexOf(to, a); if (a < 0 || b < 0) throw new Error(`app.js has no ${from}`); return app.slice(a, b); };
const keeps = part('const PROXY_DEFAULTS', 'const saveProxySettings') + part('const EXPORT_DEFAULTS', 'const saveExportPrefs') + part('const DELIVER_DEFAULTS', 'function readDeliverForm');
const carried = fs.readFileSync(path.join(__dirname, '../src/renderer/carried.js'), 'utf8');

/** One window, or one page in Studio, on a machine: with a storage of its own. */
function screen(machine, { hevc = true } = {}) {
  const store = new Map(), open = new Set(), on = {};
  let ask = null;
  const el = (sel) => ({
    options: [...((new RegExp(`<select id="${sel.slice(1)}"[^>]*>([\\s\\S]*?)</select>`).exec(page) || [])[1] || '').matchAll(/value="([^"]*)"/g)].map((m) => ({ value: m[1] })),
    classList: { contains: () => !open.has(sel) },
  });
  const it = {
    store, open, filled: 0, clock: 1000,
    load: (key) => JSON.parse(store.get(`anysync.${key}`) || 'null'),
    set: (key, change) => store.set(`anysync.${key}`, JSON.stringify({ ...it.load(key), ...change })),
    meanwhile: (fn) => { ask = fn; },
    look: async () => { on.focus(); await new Promise((r) => setTimeout(r, 5)); },
  };
  const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  const api = { carrySettings: async (known) => { process.env.GORILLAGEAR_STUDIO_DIR = path.join(dir, machine); const all = together(JSON.parse(JSON.stringify(known))); if (ask) { ask(); ask = null; } return JSON.parse(JSON.stringify(all)); } };
  const D = class extends Date { static now() { return it.clock; } };
  vm.runInNewContext(`const canPlayHevc = ${hevc};\n${keeps}\nconst fillProxyForm = () => { it.filled++; };\nit.vars = () => ({ proxySettings, exportPrefs, deliverPrefs });\n${carried}`,
    { it, api, localStorage, Date: D, $: el, setInterval: () => {}, document: { hidden: false }, window: { addEventListener: (name, fn) => { on[name] = fn; } } });
  return it;
}
/** What Studio does: the newer ones of each are left for the other. */
function swap(a, b) {
  const values = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')).values; } catch (_) { return {}; } };
  const [va, vb] = [values(own(a)), values(own(b))];
  fs.writeFileSync(waiting(a), JSON.stringify({ version: 1, values: vb }));
  fs.writeFileSync(waiting(b), JSON.stringify({ version: 1, values: va }));
}

(async () => {
  fs.mkdirSync(path.join(dir, 'pc')); fs.mkdirSync(path.join(dir, 'pi'));
  const pc = screen('pc'), pi = screen('pi');
  await new Promise((r) => setTimeout(r, 5));
  check('the choices offered in the page are found', pc.vars().proxySettings.resolution === '1080' && fs.existsSync(own('pc')));

  pc.set('proxy', { resolution: '540', location: 'folder', folder: 'D:\\Proxies', hardware: false, existingFolder: 'D:\\Old' });
  pc.set('exportPrefs', { editors: { premiere: false, resolve: true, finalcut: false }, template: 'D:\\t.prproj', subsEngine: 'assemblyai' });
  pc.set('deliverPrefs', { media: 'full' });
  await pc.look(); swap('pc', 'pi'); await pi.look();
  check('proxies, export and delivery come along', pi.load('proxy').resolution === '540' && pi.load('exportPrefs').editors.resolve === true && pi.load('exportPrefs').editors.premiere === false && pi.load('deliverPrefs').media === 'full', Object.fromEntries(pi.store));
  check('and are used at once', pi.vars().proxySettings.resolution === '540' && pi.vars().exportPrefs.editors.resolve && pi.vars().deliverPrefs.media === 'full' && pi.filled === 1);
  const listed = fs.readFileSync(own('pc'), 'utf8');
  check('folders, the template, the graphics card and the subtitle engine stay', !/Proxies|Old|prproj|hardware|location|assemblyai/.test(listed) && pi.load('proxy').folder === null && pi.load('proxy').hardware === true);

  pi.clock = 5;           // a clock far behind
  pi.set('proxy', { resolution: '720' });
  await pi.look(); swap('pc', 'pi'); await pc.look();
  check('the latest change counts, whatever the clocks say', pc.load('proxy').resolution === '720' && pc.load('proxy').folder === 'D:\\Proxies');
  const before = fs.statSync(own('pc')).mtimeMs;
  await pc.look(); swap('pc', 'pi'); await pi.look(); await pc.look();
  check('then it is quiet', fs.statSync(own('pc')).mtimeMs === before && pi.load('proxy').resolution === '720');

  const inStudio = screen('pc');
  await new Promise((r) => setTimeout(r, 5));
  check('AnySync\'s page in Studio, with a storage of its own, takes them', inStudio.load('proxy').resolution === '720');
  inStudio.clock = 9000; inStudio.set('proxy', { quality: 'high' });
  await inStudio.look(); await pc.look();
  check('and the window has what was changed there', pc.load('proxy').quality === 'high' && pc.load('proxy').resolution === '720');

  swap('pc', 'pi'); pi.open.add('#proxyPanel'); await pi.look();
  check('nothing changes under an open form', pi.load('proxy').quality === undefined || pi.load('proxy').quality === 'balanced');
  pi.open.clear(); await pi.look();
  check('and it does once that is closed', pi.load('proxy').quality === 'high');

  pc.clock = 20000; pc.set('proxy', { quality: 'small' }); await pc.look(); swap('pc', 'pi');
  pi.clock = 30000; pi.meanwhile(() => pi.set('proxy', { quality: 'balanced' }));
  await pi.look(); await pi.look(); swap('pc', 'pi'); await pc.look();
  check('a choice made at that very moment is not lost', pi.load('proxy').quality === 'balanced' && pc.load('proxy').quality === 'balanced', [pi.load('proxy').quality, pc.load('proxy').quality]);

  pc.clock = 40000; pc.set('proxy', { codec: 'hevc' }); await pc.look(); swap('pc', 'pi');
  const old = screen('pi', { hevc: false });
  await new Promise((r) => setTimeout(r, 5));
  check('H.265 stays away where it can\'t be played', (old.load('proxy') || {}).codec !== 'hevc');

  await pi.look();
  const bad = { 'proxy.resolution': '9000', 'proxy.auto': 'no', 'proxy.folder': '/etc', 'export.sound': '<b>', '__proto__.x': 1, 'constructor': 1 };
  fs.writeFileSync(waiting('pi'), JSON.stringify({ version: 1, values: Object.fromEntries(Object.entries(bad).map(([k, value]) => [k, { value, at: 1e15 }])) }));
  let was = pi.store.get('anysync.proxy') + pi.store.get('anysync.exportPrefs');
  await pi.look();
  check('what the page could never have chosen is left', pi.store.get('anysync.proxy') + pi.store.get('anysync.exportPrefs') === was);
  pi.clock = 50000; pi.set('proxy', { resolution: 'half' }); await pi.look();
  check('and is not in the way of a choice made here', JSON.parse(fs.readFileSync(own('pi'), 'utf8')).values['proxy.resolution'].value === 'half');
  was = pi.store.get('anysync.proxy') + pi.store.get('anysync.exportPrefs');
  fs.writeFileSync(waiting('pi'), '{'); await pi.look();
  check('nor does a damaged file stop anything', pi.store.get('anysync.proxy') + pi.store.get('anysync.exportPrefs') === was);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failed ? `${failed} failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
