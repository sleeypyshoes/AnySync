'use strict';
/* The one menu of every list, as in Studio: from the three dots, a right click, or a press and hold. Shift and a right click keep
   the browser's own, and so do boxes to type in. On a phone it comes up from the bottom (style.css). */
const ICON = {
  turn: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>',
  dots: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  tick: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
};
const Menu = (() => {
  let box = null, from = null, made = false;
  const items = () => [...box.querySelectorAll('button')].filter((b) => b.offsetParent);

  function shut(back) {
    if (!box) return;
    if (made) box.remove(); else box.classList.add('hidden');
    if (from && from.hasAttribute && from.hasAttribute('aria-expanded') && from.getAttribute('aria-haspopup')) from.setAttribute('aria-expanded', 'false');
    document.body.classList.remove('menu-open');
    box = null;
    if (back && from && from.isConnected) from.focus();
  }
  function place(el, x, y) {
    shut();
    box = el;
    from = document.activeElement;
    box.classList.remove('hidden');
    document.body.classList.add('menu-open');
    box.style.left = `${Math.max(8, Math.min(x, innerWidth - box.offsetWidth - 8))}px`;
    box.style.top = `${Math.max(8, Math.min(y, innerHeight - box.offsetHeight - 8))}px`;
    const first = items()[0];
    if (first) first.focus({ preventScroll: true });
  }
  /** One that is on the page already, under its button. */
  function under(el, button) {
    made = false;
    const at = button.getBoundingClientRect();
    place(el, at.right - 284, at.bottom + 4);
    from = button;
    button.setAttribute('aria-expanded', 'true');
  }
  /** What: [words, what it does, 'bad' for one that takes something away], null for a line between, false for one left out. */
  function show(name, what, x, y) {
    const el = document.createElement('div'), title = document.createElement('p');
    el.className = 'menu'; el.setAttribute('role', 'menu'); el.setAttribute('aria-label', name);
    title.textContent = name;
    el.append(title);
    for (const one of what.filter((w) => w !== false && w !== undefined)) {
      if (!one) { el.append(document.createElement('hr')); continue; }
      const b = document.createElement('button');
      b.textContent = one[0]; b.setAttribute('role', 'menuitem');
      if (one[2]) b.className = one[2];
      b.addEventListener('click', () => { shut(true); one[1](); });
      el.append(b);
    }
    document.body.append(el);
    place(el, x, y);
    made = true;
  }
  /** The menu of whatever in this list matches, on a right click. open(element, x, y) */
  function over(list, match, open) {
    list.addEventListener('contextmenu', (e) => {
      const el = e.target.closest(match);
      if (!el || e.shiftKey || e.target.closest('input, textarea, select')) return;
      e.preventDefault();
      open(el, e.clientX, e.clientY);
    });
  }

  document.addEventListener('mousedown', (e) => { if (box && !box.contains(e.target)) { shut(); if (!e.target.closest('[aria-haspopup]')) { e.preventDefault(); e.stopPropagation(); } } }, true);
  document.addEventListener('click', (e) => { if (box && !made && box.contains(e.target)) shut(); });
  addEventListener('blur', () => shut());
  addEventListener('resize', () => shut());
  addEventListener('keydown', (e) => {
    if (!box) return;
    const list = items(), at = list.indexOf(document.activeElement);
    const to = { ArrowDown: at + 1, ArrowUp: at < 0 ? list.length - 1 : at - 1, Home: 0, End: list.length - 1 }[e.key];
    if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); shut(true); }
    else if (to !== undefined) { e.preventDefault(); e.stopPropagation(); list[(to + list.length) % list.length].focus(); }
  }, true);
  return { show, under, over, shut };
})();
