'use strict';
// Shared plumbing for the long background jobs (proxies, review renders, deliveries):
// clean-up that can never crash the app, pausing, time-left estimates and live stills.
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { tools } = require('./tools');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY', 'EMFILE']);

/** AnySync's own scratch folder on the local disk, outside any synced cloud folder. */
function workRoot() {
  return path.join(os.tmpdir(), 'AnySync');
}

/**
 * Deletes a file or folder without ever throwing. Sync apps and virus scanners
 * often hold a file for a moment after it is written, so a refused delete is
 * tried again a few times in the background and then given up on quietly.
 */
function removeQuietly(target, attempt = 0) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
    return true;
  } catch (e) {
    if (attempt < 6 && BUSY.has(e.code)) {
      const t = setTimeout(() => removeQuietly(target, attempt + 1), 1500 * (attempt + 1));
      if (t.unref) t.unref();
    }
    return false;
  }
}

/** Removes scratch files an earlier run left behind (after a crash or a power cut). */
function cleanLeftovers(dir, pattern, olderThanMs = 10 * 60 * 1000) {
  let removed = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return 0; }
  for (const e of entries) {
    if (pattern && !pattern.test(e.name)) continue;
    const full = path.join(dir, e.name);
    try {
      if (Date.now() - fs.statSync(full).mtimeMs < olderThanMs) continue;
    } catch (_) { continue; }
    if (removeQuietly(full)) removed++;
  }
  return removed;
}

/** Writes a file so that it is either all there or not there at all, even if the power goes. */
function writeWhole(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `~${path.basename(file)}.${process.pid}.anysync-part.tmp`);
  try {
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) { removeQuietly(tmp); throw e; }
}

/** Copies a file in chunks, so it can be paused or stopped between any two of them. */
async function copyStream(from, to, onBytes, gate, isCancelled) {
  const src = await fs.promises.open(from, 'r');
  let dst = null;
  try {
    dst = await fs.promises.open(to, 'w');
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    for (;;) {
      if (gate && gate.paused) await gate.wait();
      if (isCancelled && isCancelled()) throw new Error('cancelled');
      const { bytesRead } = await src.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      let off = 0;
      while (off < bytesRead) off += (await dst.write(buf, off, bytesRead - off)).bytesWritten;
      if (onBytes) onBytes(bytesRead);
    }
  } finally {
    await src.close().catch(() => {});
    if (dst) await dst.close().catch(() => {});
  }
}

/**
 * Moves a finished file into place. A rename is instant when both are on the same
 * disk; across disks, or when a sync app keeps refusing the rename, the file is
 * copied instead (onBytes reports the copy, so the interface can show it).
 */
async function moveFile(from, to, { onBytes, gate, isCancelled } = {}) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  for (let attempt = 0; attempt < 6; attempt++) {
    try { fs.renameSync(from, to); return 'renamed'; }
    catch (e) {
      if (e.code === 'EXDEV') break;
      if (!BUSY.has(e.code)) throw e;
      await sleep(400 * (attempt + 1));
    }
  }
  try { await copyStream(from, to, onBytes, gate, isCancelled); }
  catch (e) { removeQuietly(to); throw e; }
  removeQuietly(from);
  return 'copied';
}

// ---------- pausing

function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** The PowerShell that freezes or thaws processes on Windows (there is no signal for it). */
function windowsSuspendScript(pids, resume) {
  return [
    "$ErrorActionPreference = 'Stop'",
    "$sig = '[DllImport(\"ntdll.dll\")] public static extern int NtSuspendProcess(IntPtr h); [DllImport(\"ntdll.dll\")] public static extern int NtResumeProcess(IntPtr h);'",
    '$nt = Add-Type -MemberDefinition $sig -Name Nt -Namespace AnySync -PassThru',
    '$bad = 0',
    `foreach ($id in @(${pids.join(',')})) {`,
    '  $p = $null',
    '  try { $p = [System.Diagnostics.Process]::GetProcessById($id) } catch { $p = $null }',
    '  if ($p -ne $null) {',
    '    $done = $false',
    `    try { $done = $nt::${resume ? 'NtResumeProcess' : 'NtSuspendProcess'}($p.Handle) -eq 0 } catch { $done = $false }`,
    // One that ended while this was starting can't be frozen, and needn't be: that is no reason to undo the rest
    '    if (-not $done) { try { $done = $p.WaitForExit(1000) } catch { try { $null = [System.Diagnostics.Process]::GetProcessById($id) } catch { $done = $true } } }',
    '    if (-not $done) { $bad = 1 }',
    '  }',
    '}',
    'exit $bad',
  ].join('\n');
}

/** Freezes (or thaws) running child processes. Resolves true when it worked. */
function setSuspended(procs, suspended) {
  const live = procs.filter((p) => p && p.pid && p.exitCode == null && p.signalCode == null);
  if (!live.length) return Promise.resolve(true);
  if (process.platform !== 'win32') {
    let ok = true;
    for (const p of live) { try { ok = p.kill(suspended ? 'SIGSTOP' : 'SIGCONT') && ok; } catch (_) { ok = false; } }
    return Promise.resolve(ok);
  }
  return new Promise((resolve) => {
    const script = windowsSuspendScript(live.map((p) => p.pid), !suspended);
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(script)],
      { timeout: 20000, windowsHide: true }, (err) => resolve(!err));
  });
}

/**
 * One pause switch for a job. Child processes registered with track() are frozen
 * while paused, and loops call wait() before starting the next piece of work.
 */
class Gate {
  constructor() {
    this.paused = false;
    this.procs = new Set();
    this.waiters = [];
    this.pausedMs = 0;
    this.since = 0;
    this.busy = Promise.resolve();
  }
  track(proc) {
    this.procs.add(proc);
    proc.once('close', () => this.procs.delete(proc));
    if (this.paused) setSuspended([proc], true);
    return proc;
  }
  wait() {
    return this.paused ? new Promise((r) => this.waiters.push(r)) : Promise.resolve();
  }
  pause() {
    if (!this.paused) { this.paused = true; this.since = Date.now(); }   // takes effect at once for loops and copies
    this.busy = this.busy.then(async () => {
      if (!this.paused) return true;                                      // resumed again before the freeze happened
      if (await setSuspended([...this.procs], true)) return true;
      await setSuspended([...this.procs], false);
      this._open();
      return false;
    });
    return this.busy;
  }
  resume() {
    this.busy = this.busy.then(async () => {
      if (!this.paused) return true;
      const ok = await setSuspended([...this.procs], false);
      if (ok) this._open();
      return ok;
    });
    return this.busy;
  }
  /** For stopping a job: a frozen process ignores a polite stop, so thaw first. */
  release() {
    if (!this.paused) return;
    setSuspended([...this.procs], false);
    this._open();
  }
  /** Ends the job: anything running is stopped and nothing waits any more. */
  stop() {
    this.release();
    for (const p of this.procs) { try { p.kill('SIGKILL'); } catch (_) { /* already gone */ } }
  }
  _open() {
    if (this.paused) this.pausedMs += Date.now() - this.since;
    this.paused = false;
    const w = this.waiters; this.waiters = [];
    for (const r of w) r();
  }
  /** Milliseconds actually spent working since t0 (time spent paused is left out). */
  activeMs(t0) {
    return Date.now() - t0 - this.pausedMs - (this.paused ? Date.now() - this.since : 0);
  }
}

// ---------- time left

/** Turns "how much is done" into a speed and a time-left estimate, from the last 20 seconds of work. */
class Meter {
  constructor(total) { this.total = total; this.samples = []; }
  update(done, activeMs) {
    const s = this.samples;
    if (!s.length || activeMs - s[s.length - 1].t >= 500) s.push({ t: activeMs, done });
    while (s.length > 2 && activeMs - s[0].t > 20000) s.shift();
    const first = s[0];
    let rate = null;
    if (activeMs - first.t >= 2000 && done > first.done) rate = (done - first.done) / ((activeMs - first.t) / 1000);
    else if (activeMs >= 2000 && done > 0) rate = done / (activeMs / 1000);
    const eta = rate ? Math.max(0, (this.total - done) / rate) : null;
    return { rate, etaSeconds: eta };
  }
}

// ---------- live stills

/**
 * ffmpeg output options that write a small JPEG of the frame being worked on every
 * few seconds, as a numbered series "<prefix>-000001.jpg". Each file is written once
 * and never touched again by ffmpeg, so reading or deleting them here cannot get in
 * the encoder's way (overwriting one file can, on Windows).
 */
function stillOutput(dir, prefix, everySeconds = 2) {
  return { filter: `fps=1/${everySeconds}:round=up,scale=320:-2:flags=fast_bilinear`, args: ['-an', '-q:v', '6', '-f', 'image2', path.join(dir, `${prefix}-%06d.jpg`)] };
}

function readStill(file) {
  try {
    const data = fs.readFileSync(file);
    const n = data.length;
    // a whole JPEG starts with FFD8 and ends with FFD9; anything else is still being written
    if (n < 200 || data[0] !== 0xff || data[1] !== 0xd8 || data[n - 2] !== 0xff || data[n - 1] !== 0xd9) return null;
    return 'data:image/jpeg;base64,' + data.toString('base64');
  } catch (_) { return null; }
}

/**
 * Watches a folder of still series and reports the newest finished still about once
 * a second, deleting the ones it has passed. add(prefix, label) registers a series;
 * remove(prefix) ends one; stop() ends them all.
 */
function stillWatcher(dir, onStill) {
  const series = new Map();   // prefix -> label
  let lastFile = '';
  const filesOf = (prefix, names) => names.filter((n) => n.startsWith(prefix + '-') && n.endsWith('.jpg')).sort();
  const timer = setInterval(() => {
    if (!series.size) return;
    let names;
    try { names = fs.readdirSync(dir); } catch (_) { return; }
    let best = null;
    for (const [prefix, label] of series) {
      const mine = filesOf(prefix, names);
      if (!mine.length) continue;
      // the newest may still be being written; the one before it is certainly complete
      let pick = mine.length - 1;
      let data = readStill(path.join(dir, mine[pick]));
      if (!data && pick > 0) { pick--; data = readStill(path.join(dir, mine[pick])); }
      for (let i = 0; i < pick; i++) removeQuietly(path.join(dir, mine[i]));
      if (!data) continue;
      let mtime = 0;
      try { mtime = fs.statSync(path.join(dir, mine[pick])).mtimeMs; } catch (_) { /* gone */ }
      if (!best || mtime > best.mtime) best = { file: mine[pick], data, label, mtime };
    }
    if (!best || best.file === lastFile) return;
    lastFile = best.file;
    onStill({ data: best.data, label: best.label });
  }, 1000);
  if (timer.unref) timer.unref();
  const clear = (prefix) => { try { for (const n of filesOf(prefix, fs.readdirSync(dir))) removeQuietly(path.join(dir, n)); } catch (_) { /* nothing there */ } };
  return {
    dir,
    add: (prefix, label) => series.set(prefix, label),
    remove: (prefix) => { series.delete(prefix); clear(prefix); },
    stop: () => { clearInterval(timer); series.clear(); removeQuietly(dir); },
  };
}

/** Grabs one frame of a video as a small JPEG data URL (null if that fails). */
function grabStill(file, atSeconds = 1) {
  return new Promise((resolve) => {
    const out = path.join(workRoot(), `still-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`);
    try { fs.mkdirSync(path.dirname(out), { recursive: true }); } catch (_) { return resolve(null); }
    execFile(tools().ffmpeg, ['-v', 'error', '-nostdin', '-y', '-ss', String(atSeconds), '-i', file, '-frames:v', '1', '-vf', 'scale=320:-2:flags=fast_bilinear', '-q:v', '6', '-f', 'image2', out],
      { timeout: 15000, windowsHide: true }, () => { const d = readStill(out); removeQuietly(out); resolve(d); });
  });
}

module.exports = { sleep, workRoot, removeQuietly, cleanLeftovers, writeWhole, copyStream, moveFile, setSuspended, windowsSuspendScript, encodePowerShell, Gate, Meter, stillOutput, readStill, stillWatcher, grabStill };
