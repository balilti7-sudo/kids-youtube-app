'use strict';

const { createHash } = require('node:crypto');
const { createSearchQueue } = require('./search-queue.cjs');
const { runSearchWorker } = require('./search-worker.cjs');
const { recordMetric } = require('./youtube-quota-metrics.cjs');
const schedule = createSearchQueue();
const pending = new Map();
const cache = new Map();

async function searchYouTube(query, continuationToken) {
  const q = String(query || '').trim().replace(/\s+/g, ' ');
  if (!q) return { videos: [], continuation: null, hasMore: false };
  const key = createHash('sha256').update(JSON.stringify([q, continuationToken || null])).digest('hex');
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) {
    if (cached.error) throw cached.error;
    void recordMetric('cache_hit');
    return cached.value;
  }
  if (pending.has(key)) return pending.get(key);
  const work = schedule(() => {
    void recordMetric('bridge_search');
    return runSearchWorker(q, continuationToken);
  });
  pending.set(key, work);
  try {
    const value = await work;
    if (cache.size >= 500) cache.delete(cache.keys().next().value);
    cache.set(key, { value, expires: Date.now() + 60000 });
    return value;
  } catch (error) {
    if (cache.size >= 500) cache.delete(cache.keys().next().value);
    cache.set(key, { error, expires: Date.now() + 2000 });
    throw error;
  } finally { pending.delete(key); }
}

module.exports = {
  searchYouTube,
};
