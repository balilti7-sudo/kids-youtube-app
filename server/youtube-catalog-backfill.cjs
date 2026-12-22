'use strict';
// Preserve the obsolete import for existing job definitions without touching the database.
async function backfillOnce(){return {pages:0};}
function createBackfillPacer(now = () => performance.now(), random = Math.random) {
  let due = 0, failures = 0;
  function schedule(ms) {
    const delay = ms + Math.floor(random() * 1000);
    due = now() + delay;
    return delay;
  }
  return {
    ready: () => now() >= due,
    finish(result, elapsed) {
      if (!result || elapsed >= 10000 || (result.outcome && result.outcome !== 'page')) {
        failures = Math.min(failures + 1, 5);
        return schedule(Math.min(900000, 60000 * 2 ** (failures - 1)));
      }
      failures = 0;
      return schedule(result.pages === 1 ? 8000 : 180000);
    }
  };
}
module.exports={backfillOnce,createBackfillPacer};
