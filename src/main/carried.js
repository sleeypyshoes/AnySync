'use strict';
// The settings that come along to the person's other machine. GORILLAGEAR Studio on two linked machines swaps two small files in the
// shared folder: AnySync lists what was ever changed here and when in settings-anysync.json, and Studio leaves what is newer on the
// other machine in settings-for-anysync.json. Each has one writer, so neither needs a lock. The latest change to a setting counts.
// Which settings those are, and what they may be, is known where they are kept: renderer/carried.js.
const fs = require('fs');
const path = require('path');
const { studioDir } = require('../engine/busy');
const { writeWhole } = require('../engine/jobs');

const VERSION = 1;
const ownFile = () => path.join(studioDir(), 'settings-anysync.json');
const waitingFile = () => path.join(studioDir(), 'settings-for-anysync.json');

const good = (values) => Object.fromEntries(Object.entries(values && typeof values === 'object' ? values : {})
  .filter(([, s]) => s && typeof s === 'object' && 'value' in s && Number.isInteger(s.at)));
function listed(file) {
  try {
    const found = JSON.parse(fs.readFileSync(file, 'utf8'));
    return found.version === VERSION ? good(found.values) : {};
  } catch (_) { return {}; }
}

const latest = (...lists) => {
  const all = {};
  for (const list of lists) for (const [name, s] of Object.entries(list)) if (!Object.hasOwn(all, name) || s.at > all[name].at) all[name] = { value: s.value, at: s.at };
  return all;
};

/** Lists what a page knows ({ name: { value, at } }), and answers with the latest of that and what came from the other machine. What
    came is only listed here once a page took it and says so the next time: a page can tell whether it makes sense, and this can't. */
function together(known) {
  const own = listed(ownFile()), mine = latest(own, good(known));
  // Written the first time as well, though it is empty then, and after that only with something new in it
  if (JSON.stringify(mine) !== JSON.stringify(own) || !fs.existsSync(ownFile())) writeWhole(ownFile(), JSON.stringify({ version: VERSION, values: mine }, null, 2));
  return latest(mine, listed(waitingFile()));
}

module.exports = { together };
