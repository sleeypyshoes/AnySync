'use strict';
// Where the window was, what it was started with, and full screen.
const { app, screen } = require('./host');
const fs = require('fs');
const path = require('path');

const file = () => path.join(app.getPath('userData'), 'window.json');

/** What AnySync was started with: --open <folder>, --fullscreen, --window. */
function startOptions(argv) {
  const at = argv.indexOf('--open');
  const folder = at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--') ? path.resolve(argv[at + 1]) : null;
  return { folder, fullScreen: argv.includes('--fullscreen') ? true : argv.includes('--window') ? false : null };
}

/** The size and place the window had last time, if that is still on a screen. */
function lastPlace() {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch (_) { return {}; }
  const b = saved && saved.bounds;
  if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite)) return {};
  const seen = screen.getAllDisplays().some(({ workArea: a }) => {
    const across = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x);
    // enough of the title bar has to be there to take hold of
    return across >= 200 && b.y >= a.y - 10 && b.y < a.y + a.height - 60;
  });
  return { bounds: seen ? { x: b.x, y: b.y, width: b.width, height: b.height } : { width: b.width, height: b.height }, maximized: !!saved.maximized };
}

/** Keeps the window's place, lets F11 and Alt+Enter change full screen, and tells the page when it does. */
function look(win, tell) {
  let timer = null;
  const save = () => {
    clearTimeout(timer);
    if (win.isDestroyed()) return;
    try { fs.writeFileSync(file(), JSON.stringify({ bounds: win.getNormalBounds(), maximized: win.isMaximized() })); } catch (_) { /* it opens in its usual place */ }
  };
  for (const e of ['resize', 'move', 'maximize', 'unmaximize']) win.on(e, () => { clearTimeout(timer); timer = setTimeout(save, 500); });
  win.on('close', save);
  win.webContents.on('before-input-event', (e, key) => {
    if (key.type !== 'keyDown' || key.control || key.meta || key.shift || !(key.alt ? key.key === 'Enter' : key.key === 'F11')) return;
    e.preventDefault();
    if (!key.isAutoRepeat) win.setFullScreen(!win.isFullScreen());
  });
  win.on('enter-full-screen', () => tell(true));
  win.on('leave-full-screen', () => tell(false));
}

module.exports = { startOptions, lastPlace, look };
