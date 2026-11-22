'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { performSearch } = require('./youtube-search-upstream.cjs');

performSearch(workerData.query, workerData.continuationToken).then(
  value => parentPort.postMessage({ ok: true, value }),
  error => parentPort.postMessage({ ok: false, error: {
    message: error?.message || String(error),
    code: error?.code,
  } }),
);
