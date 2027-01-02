// A right click anywhere in the app no longer opens the browser's own menu (Back, Refresh, Inspect and so on), with Shift or without.
// The app's own menus come first and are untouched. A box to type in keeps the browser's, for paste and spelling. With a finger held
// down, only links and pictures have such a menu: words can still be picked, and what is dragged by holding it still can be.
// PiPrompter, Multicam, AnySync and Studio have the same file: change it in all four. Written for old browsers too (a TV's).
(function () {
  'use strict';
  var TYPED = 'textarea, [contenteditable=""], [contenteditable=true], input:not([type=button]):not([type=submit]):not([type=reset]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=color]):not([type=file]):not([type=image])';
  window.addEventListener('contextmenu', function (e) {
    var at = e.target && e.target.closest ? e.target : document.documentElement;
    if (at.closest(TYPED)) return;
    if (e.pointerType === 'touch' && (!at.closest('a, img, video, canvas') || at.closest('[draggable=true]'))) return;
    e.preventDefault();
  });
})();
