'use strict';

const { Worker } = require('node:worker_threads');
const path = require('node:path');

// ytsr/yt-search do not consistently expose cancellation for requests, retries
// and parsing. Each cold operation owns a worker, including all of its sockets.
// The queue remains occupied until that worker has actually exited.
function runSearchWorker(query, continuationToken, {
  timeoutMs = 15000,
  workerFile = path.join(__dirname, 'youtube-search-worker.cjs'),
  WorkerClass = Worker,
} = {}) {
  return new Promise((resolve, reject) => {
    const worker = new WorkerClass(workerFile, { workerData: { query, continuationToken } });
    let stopping = false;
    let received = false;
    let value;
    let failure;
    const timer = setTimeout(() => {
      stop(Object.assign(new Error('YouTube search timed out; please retry'), { code: 'SEARCH_TIMEOUT' }));
    }, timeoutMs);

    function stop(error) {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      if (error) failure = error;
      // Do not resolve/reject here: terminate() starts shutdown; exit confirms it.
      void worker.terminate().catch(error => { failure = failure || error; });
    }

    function onMessage(message) {
      if (stopping) return;
      if (message?.ok === true) {
        received = true;
        value = message.value;
        stop();
      } else {
        stop(Object.assign(new Error(message?.error?.message || 'YouTube search failed'), {
          code: message?.error?.code,
        }));
      }
    }
    function onError(error) {
      failure = failure || error;
      stop(error);
    }
    function onExit() {
      clearTimeout(timer);
      worker.removeListener('message', onMessage);
      worker.removeListener('error', onError);
      worker.removeListener('exit', onExit);
      if (failure) reject(failure);
      else if (received) resolve(value);
      else reject(new Error('YouTube search worker exited without a result'));
    }
    worker.on('message', onMessage);
    worker.once('error', onError);
    worker.once('exit', onExit);
  });
}

module.exports = { runSearchWorker };
