'use strict';
/* Show me how: the button, the offer the first time, and in the practice (main/practice.js) the strip along the bottom that
   says what to do next. Each step watches for what it asked to happen. */
const ShowMe = (() => {
  const SEEN = 'anysync.showMeSeen';
  const tab = (name) => $(`.tab[data-tab="${name}"]`).classList.contains('active');
  const open = (id) => !$(id).classList.contains('hidden');
  const at = { step: 0, since: 0, over: false, drawn: '' };

  // title, say(), want: what to press, done(): whether it has happened
  const STEPS = [
    { title: 'Find the footage', want: () => '#btnScan', done: () => clipCount() > 0,
      say: () => "Press Scan folder. Usually you'd then choose the folder you copied your cards into. Here it's a small made-up shoot." },
    { title: 'Sync it', want: () => '#btnSync', done: () => !!state.synced,
      say: () => "Each box is a camera or a sound recorder. Their clocks don't agree, so press Sync and AnySync lines them up by listening." },
    { title: "Check what it wasn't sure of", start: () => { const f = $('[data-filter="estimated"]'); if (f && tab('report')) f.scrollIntoView({ block: 'center' }); },
      want: () => (tab('report') ? '[data-filter="estimated"]' : '[data-tab="report"]'), done: () => tab('report') && state.filter === 'estimated',
      say: () => (tab('report') ? 'Five clips matched by sound. Press Estimated to see the one that didn\'t.' : 'Press Report.') },
    { title: 'Watch it together', want: () => (tab('timeline') ? '#tlPlay' : '[data-tab="timeline"]'), done: () => TL.playing,
      say: () => `That clip has no sound, so it went in by its camera's clock and is marked Check. Look at clips like that yourself. ${tab('timeline') ? 'Now press Play.' : 'Now press Timeline.'}` },
    { title: 'Send it to your editing app', want: () => (open('#exportPanel') ? '#btnExportGo' : '#btnExport'), done: () => !!state.lastOutDir,
      say: () => (open('#exportPanel') ? 'Choose the app you edit in, then press Export.' : "The white squares move together, so it's in step. Press Export to take it into Premiere Pro, DaVinci Resolve or Final Cut Pro.") },
  ];

  function card(title, body, buttons) {
    const box = $('#showMe .dialog');
    box.innerHTML = `<h2>${esc(title)}</h2>${body}<div class="show-me-buttons">${buttons.map(([label], i) => `<button class="btn${i ? '' : ' primary'}">${esc(label)}</button>`).join('')}</div>`;
    $$('button', box).forEach((b, i) => b.addEventListener('click', () => { $('#showMe').classList.add('hidden'); buttons[i][1](); }));
    $('#showMe').classList.remove('hidden');
    $('button', box).focus();
  }
  const practise = () => guard(() => api.openPractice(Theme.current()));

  function offer() {
    if (api.practice || api.phone || localStorage.getItem(SEEN) || clipCount()) return;
    localStorage.setItem(SEEN, '1');   // asked once, however it is closed
    card('Welcome to AnySync', `<p>Try it on a small made-up shoot first. It takes about 2 minutes, and nothing of yours is touched.</p>
      <p class="muted small-text">You can come back to it any time: Show me how, under the three dots.</p>`,
    [['Show me how', practise], ['Scan my own footage', scanFolder], ['Skip', () => {}]]);
  }

  function finish() {
    at.over = true;
    card("That's all there is to it", `<dl class="show-me-list"><dt>Scan folder</dt><dd>Find a shoot's cameras and recorders</dd><dt>Sync</dt><dd>Line them up by their sound</dd>
      <dt>Check</dt><dd>Look at this clip yourself</dd><dt>Export</dt><dd>Take it into your editing app</dd><dt>Deliver</dt><dd>Send it to a client, by Google Drive or Dropbox</dd></dl>
      <p class="muted small-text">Your camera files are never changed.</p>`,
    [['Leave practice', () => window.close()], ['Go through it again', again], ['Look around', draw]]);
    draw();
  }
  async function again() {
    $$('.overlay').forEach((o) => o.classList.add('hidden'));
    await guard(() => api.newProject());
    resetProject();
    state.filter = 'all';
    Object.assign(at, { step: 0, over: false });
    showTab('tracks');
    render();
    draw();
  }
  function next() {
    at.step++;
    at.since = Date.now();
    if (at.step >= STEPS.length) { finish(); return; }
    if (STEPS[at.step].start) STEPS[at.step].start();
    draw();
  }

  function draw() {
    const step = at.over ? null : STEPS[at.step];
    const want = step && !open('#showMe') ? $(step.want()) : null;
    for (const el of $$('.sm-want')) if (el !== want) el.classList.remove('sm-want');
    if (want) want.classList.add('sm-want');
    const title = step ? step.title : 'Look around', say = step ? step.say() : 'Try anything you like. None of this is yours to lose.';
    if (at.drawn === title + say) return;
    at.drawn = title + say;
    $('#coachCount').textContent = step ? `${at.step + 1} of ${STEPS.length}` : '';
    $('#coachTitle').textContent = title;
    $('#coachSay').textContent = say;
    $('#coachSkip').classList.toggle('hidden', !step);
  }
  function tick() {
    const step = STEPS[at.step];
    if (step && !at.over && !open('#showMe') && !open('#progress') && Date.now() - at.since > 700 && step.done()) next(); else draw();
  }

  $('#btnShowMe').addEventListener('click', practise);
  if (api.practice) {
    if (Theme.NAMES.some(([id]) => id === api.practiceLook)) Theme.choose(api.practiceLook);
    proxySettings.auto = false;      // small already, and there is enough to look at
    document.body.classList.add('practice');
    $('#coach').classList.remove('hidden');
    $('#coachSkip').addEventListener('click', next);
    $('#coachLeave').addEventListener('click', () => window.close());
    // windows and dialogs of the app stay above the strip, however many lines it has
    new ResizeObserver(() => document.body.style.setProperty('--coach', `${$('#coach').offsetHeight}px`)).observe($('#coach'));
    setInterval(tick, 250);
  }
  return { offer, at, STEPS };
})();
