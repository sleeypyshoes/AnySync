'use strict';
/* AnySync's own settings as a part of GORILLAGEAR Studio's Settings (in-studio.js): the same page in a second frame, with only
   these shown. What is chosen for one export stays in Export. */
(() => {
  if (!window.ONLY_SETTINGS) { window.studioReady?.(); return; }
  const page = document.createElement('div');
  page.id = 'settingsPage';
  document.body.append(page);
  const card = (name, about) => {
    const box = document.createElement('section');
    box.dataset.name = name;
    box.innerHTML = `<h2>${name}</h2>${about ? `<p class="muted">${about}</p>` : ''}`;
    page.append(box);
    return box;
  };
  openProxyPanel();     // fills the form
  $('#proxyPanel').classList.add('hidden');
  const proxies = card('Proxies', 'Small copies of every camera clip, for smooth editing. Used for the next ones made.');
  proxies.append($('#pxSettings'));
  $('#pxSettings').open = true;
  proxies.addEventListener('change', readProxyPanel);
  proxies.addEventListener('click', () => { $('#pxSettings').open = true; });
  showExportForm();
  card('Project folders', 'Used when an export makes project folders.').append($('#pjOwn'));
  const subs = card('Subtitles', 'What listens to the sound, unless you pick another in Export.');
  subs.append($('#fmtSubsEngine'), $('#subsAbout'));
  $('#subsAbout').classList.add('muted');
  $('#fmtSubsEngine').addEventListener('change', () => { saveExportPrefs(); updateExportSummary(); });
  api.speechEngines().then((list) => { state.engines = list; showEngines(); updateExportSummary(); }).catch(() => {});

  window.giveStudioSettings({
    root: page,
    has: [
      { entry: 'sync', name: 'Proxies', words: 'resolution codec quality h264 h265 hevc folder graphics card automatic' },
      { entry: 'sync', name: 'Project folders', words: 'template premiere resolve final cut' },
      { entry: 'sync', name: 'Subtitles', words: 'captions srt engine assemblyai transcript' },
    ],
    show: () => {},
    find: (name) => [...page.children].find((c) => c.dataset.name === name),
    over: () => !!document.querySelector('.chooser'),
  });
})();
