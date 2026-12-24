'use strict';
// The theme chosen for this copy of AnySync. Loaded in the head, so the window never shows in another theme first.
window.Theme = {
  KEY: 'anysync.theme',
  NAMES: [['midnight', 'Midnight'], ['purple', 'Purple'], ['dark', 'Dark'], ['blue', 'Blue'], ['light', 'Light']],
  current() {
    const saved = localStorage.getItem(this.KEY);
    return this.NAMES.some(([name]) => name === saved) ? saved : this.NAMES[0][0];
  },
  show() { document.documentElement.dataset.ggTheme = this.current(); },
  choose(name) { localStorage.setItem(this.KEY, name); this.show(); },
};
window.Theme.show();
