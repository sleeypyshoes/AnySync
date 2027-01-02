'use strict';
// Runs the sync off the main thread so the window stays responsive, and the making of a whole Studio project.
const { parentPort, workerData } = require('worker_threads');
const engine = require('../engine');
const { exportProject } = require('../engine/wholeproject');

const options = { ...workerData.options, onProgress: (p) => parentPort.postMessage({ type: 'progress', progress: p }) };
(workerData.whole ? exportProject(workerData.whole, workerData.flat, options) : engine.sync(workerData.project, options)).then(
  (made) => parentPort.postMessage({ type: 'done', made }),
  (err) => parentPort.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) }),
);
