'use strict';
// Runs the sync off the main thread so the window stays responsive.
const { parentPort, workerData } = require('worker_threads');
const engine = require('../engine');

engine.sync(workerData.project, {
  ...workerData.options,
  onProgress: (p) => parentPort.postMessage({ type: 'progress', progress: p }),
}).then(
  (synced) => parentPort.postMessage({ type: 'done', synced }),
  (err) => parentPort.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) }),
);
