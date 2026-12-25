'use strict';
// The made-up shoot of Show me how syncs the way its words say: five clips by sound, and one to check.
//   node test/practice-shoot.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('../src/engine');
const { makePracticeShoot, SILENT } = require('../src/engine/practice-shoot');

let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`); if (!ok) failed++; };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'practice-shoot-'));
  try {
    const { devices, skipped } = await E.scanFolder(await makePracticeShoot(dir));
    check('two cameras and a recorder', devices.map((d) => `${d.type} ${d.clips.length}`).sort().join() === 'audio 1,camera 2,camera 3' && !(skipped || []).length, devices.map((d) => d.name).join(', '));
    const { report } = await E.sync({ name: 'Practice', devices, anchors: null, skipped: [], manualOffsets: {} }, { cacheDir: path.join(dir, 'cache') });
    check('five placed by sound, one to check', report.counts.confirmed === 5 && report.counts.estimated === 1 && report.uncertain === 1);
    check('the one to check is the silent one', report.clips.filter((c) => c.status === 'estimated').map((c) => c.name).join() === SILENT);
    check('the only warning is about that one', report.warnings.length === 1 && /marked Check/.test(report.warnings[0]), report.warnings.join(' '));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
