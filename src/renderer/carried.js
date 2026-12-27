'use strict';
/* The settings that come along to the person's other machine, through GORILLAGEAR Studio (main/carried.js). What belongs to this one
   stays: folders, the template, the graphics card, what listens for subtitles, and H.265 where it can't be played. This page keeps
   what it knew of each and when it was changed, as AnySync's window and its page in Studio each have a storage of their own. */
(() => {
  const KNOWN = 'anysync.carried';
  const yes = (v) => typeof v === 'boolean';
  const among = (sel) => (v) => typeof v === 'string' && [...$(sel).options].some((o) => o.value === v);
  const of = (key, load, usual, take) => ({ key, load, usual, take });
  const GROUPS = {
    proxy: of('anysync.proxy', loadProxySettings, PROXY_DEFAULTS, () => { proxySettings = loadProxySettings(); fillProxyForm(); }),
    export: of('anysync.exportPrefs', loadExportPrefs, EXPORT_DEFAULTS, () => { exportPrefs = loadExportPrefs(); }),
    deliver: of('anysync.deliverPrefs', loadDeliverPrefs, DELIVER_DEFAULTS, () => { deliverPrefs = loadDeliverPrefs(); }),
  };
  const CHECKS = {
    'proxy.auto': yes, 'proxy.resolution': among('#pxRes'), 'proxy.quality': among('#pxQuality'), 'proxy.useExisting': yes,
    ...(canPlayHevc ? { 'proxy.codec': among('#pxCodec') } : {}),
    'export.editors.premiere': yes, 'export.editors.resolve': yes, 'export.editors.finalcut': yes, 'export.sound': among('#fmtSound'),
    'export.multicam': yes, 'export.cut': yes, 'export.projectFolders': yes, 'export.report': yes, 'export.subtitles': yes,
    'export.review': yes, 'export.reviewSeq': among('#fmtReviewSeq'), 'export.reviewSize': among('#fmtReviewSize'),
    'deliver.media': among('#dlMedia'), 'deliver.audio': yes, 'deliver.review': yes, 'deliver.reviewSeq': among('#dlReviewSeq'), 'deliver.reviewSize': among('#dlReviewSize'),
  };
  const split = (name) => { const [group, ...rest] = name.split('.'); return [GROUPS[group], rest]; };
  const get = (from, keys) => keys.reduce((o, k) => (o == null ? undefined : o[k]), from);
  const now = () => Object.fromEntries(Object.keys(CHECKS).map((name) => { const [group, keys] = split(name); return [name, get(group.load(), keys)]; }));
  const usual = (name) => { const [group, keys] = split(name); return get(group.usual, keys); };
  const known = () => { try { return JSON.parse(localStorage.getItem(KNOWN)); } catch (_) { return null; } };

  /** What was changed here since the last look gets its time. The first time nobody knows when, so anything known elsewhere is newer. */
  function note(values) {
    const before = known(), all = { ...before };
    for (const [name, value] of Object.entries(values)) {
      const was = all[name];
      if (value === (was ? was.value : usual(name))) continue;
      all[name] = { value, at: before ? Math.max(Date.now(), (was ? was.at : 0) + 1) : 1 };
    }
    return all;
  }

  // A form that is open is somebody's, and is read as a whole when it closes
  const formOpen = () => ['#proxyPanel', '#exportPanel', '#deliverPanel'].some((p) => !$(p).classList.contains('hidden'));
  let looking = false;
  async function look() {
    if (looking || api.practice || !api.carrySettings || formOpen()) return;
    looking = true;
    try {
      const sent = now(), mine = note(sent), all = await api.carrySettings(mine);
      if (!all || formOpen() || JSON.stringify(now()) !== JSON.stringify(sent)) return;       // changed meanwhile: the next look has it
      const taken = new Set();
      let news = false;
      for (const [name, s] of Object.entries(all)) {
        if (!Object.hasOwn(CHECKS, name) || !CHECKS[name](s.value) || (mine[name] && s.at <= mine[name].at)) continue;
        mine[name] = s;
        news = true;
        if (s.value === sent[name]) continue;
        const [group, keys] = split(name), kept = group.load();
        get(kept, keys.slice(0, -1))[keys.at(-1)] = s.value;
        localStorage.setItem(group.key, JSON.stringify(kept));
        taken.add(group);
      }
      localStorage.setItem(KNOWN, JSON.stringify(mine));
      for (const group of taken) group.take();
      if (news) await api.carrySettings(mine);      // now it is listed as had here
    } catch (_) { /* Studio's folder can't be written just now. Nothing here needs it */ } finally { looking = false; }
  }
  window.addEventListener('focus', look);
  setInterval(() => { if (!document.hidden) look(); }, 5000);
  look();
})();
