'use strict';
// AnySync's own settings folder, the one Electron would use, so the same shoots are there on plain Node too.
const os = require('os');
const path = require('path');

function settingsFolder(env = process.env, home = os.homedir()) {
  if (env.ANYSYNC_SETTINGS) return env.ANYSYNC_SETTINGS;
  if (process.platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'AnySync');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'AnySync');
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'AnySync');
}

module.exports = { settingsFolder };
