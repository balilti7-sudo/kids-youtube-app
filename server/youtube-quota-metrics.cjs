'use strict';

const metricNames = Object.freeze([
  'local_search', 'cache_hit', 'search_list', 'search_page', 'budget_blocked', 'bridge_search',
]);
let nextWarning = 0;

async function metricsRequest(path, options = {}) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Metrics database configuration missing');
  const response = await fetch(new URL('/rest/v1/' + path, url), {
    ...options,
    headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(2000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Metrics database returned HTTP ' + response.status);
  return response;
}

const pacificDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});
const pending = new Map();
let active = null;
let timer = null;

function warnUnconfirmed() {
  if (Date.now() < nextWarning) return;
  console.warn('[youtube-quota] Counter writes unconfirmed; report may be incomplete');
  nextWarning = Date.now() + 60000;
}

async function writeDay(day, batch) {
  try {
    await metricsRequest('rpc/record_youtube_quota_batch', {
      method: 'POST', body: JSON.stringify({ p_day: day, p_counts: batch.counts }),
    });
    batch.resolve(true);
  } catch {
    // After a timeout the commit is ambiguous. Never replay a batch automatically.
    warnUnconfirmed();
    batch.resolve(false);
  }
}

function startFlush() {
  if (active || !pending.size) return;
  clearTimeout(timer);
  timer = null;
  const batches = [...pending];
  pending.clear();
  active = (async () => {
    for (const [day, batch] of batches) await writeDay(day, batch);
  })().finally(() => {
    active = null;
    if (pending.size) scheduleFlush();
  });
}

function scheduleFlush() {
  // A referenced short timer lets pending counters drain on natural process exit.
  if (!timer && !active) timer = setTimeout(startFlush, 250);
}

// Await this on graceful shutdown. Includes all events queued before the call.
async function flushMetrics() {
  const receipts = [...pending.values()].map(batch => batch.receipt);
  const previous = active;
  if (previous) await previous;
  startFlush();
  await Promise.all(receipts);
  if (active) await active;
}

function recordMetric(name) {
  if (!metricNames.includes(name)) return Promise.resolve(false);
  const day = pacificDate.format(Date.now());
  let batch = pending.get(day);
  if (!batch) {
    // Two buckets cover midnight even while a previous write is stalled.
    if (pending.size >= 2) { warnUnconfirmed(); return Promise.resolve(false); }
    batch = { counts: Object.create(null) };
    batch.receipt = new Promise(resolve => { batch.resolve = resolve; });
    pending.set(day, batch);
  }
  const count = batch.counts[name] || 0;
  if (count >= 2147483647) { warnUnconfirmed(); return Promise.resolve(false); }
  batch.counts[name] = count + 1;
  scheduleFlush();
  return batch.receipt;
}

async function readMetricDays(first, last) {
  const params = new URLSearchParams({ select: 'quota_day,name,events', order: 'quota_day,name' });
  params.append('quota_day', 'gte.' + first);
  params.append('quota_day', 'lte.' + last);
  return (await metricsRequest('youtube_quota_daily?' + params)).json();
}

module.exports = { metricNames, recordMetric, flushMetrics, readMetricDays };
