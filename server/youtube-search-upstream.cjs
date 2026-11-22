'use strict';

const ytsr = require('ytsr');

const SEARCH_LOCALE = {
  hl: 'he',
  gl: 'IL',
};

function encodeContinuation(continuation) {
  if (!continuation) return null;
  try {
    return Buffer.from(JSON.stringify(continuation), 'utf8').toString('base64url');
  } catch {
    return null;
  }
}

function decodeContinuation(token) {
  if (!token) return null;
  try {
    if (typeof token !== 'string' || token.length > 32768 || !/^[A-Za-z0-9_-]+$/.test(token)) throw new Error();
    const json = Buffer.from(token, 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed) || parsed.length !== 4) throw new Error();
    const [key, cursor, context] = parsed;
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(key)) throw new Error();
    if (typeof cursor !== 'string' || cursor.length > 16384 || !/^(?:[A-Za-z0-9_=\-]|%[A-Fa-f0-9]{2})+$/.test(cursor)) throw new Error();
    const version = context?.client?.clientVersion;
    if (typeof version !== 'string' || !/^[0-9][0-9.]{0,63}$/.test(version)) throw new Error();
    const client = {clientName:'WEB',clientVersion:version,...SEARCH_LOCALE};
    const visitor = context.client.visitorData;
    if (visitor !== undefined) {
      if (typeof visitor !== 'string' || visitor.length > 4096 || !/^(?:[A-Za-z0-9_=\-]|%[A-Fa-f0-9]{2})+$/.test(visitor)) throw new Error();
      client.visitorData = visitor;
    }
    // Rebuild ytsr's private continuation shape. Never deserialize networking
    // options, headers, URL fields or provider request/user controls from callers.
    const endpoint = `/youtubei/v1/search?key=${key}`;
    // ytsr's safeSearch uses enableSafetyMode; lockedSafetyMode is not a substitute.
    return [key,cursor,{client,user:{lockedSafetyMode:true,enableSafetyMode:true},request:{}},{limit:null,pages:1,requestOptions:{
      maxRedirects:0,
      transform(options) {
        if (options.protocol !== 'https:' || options.hostname !== 'www.youtube.com' ||
            options.port !== '' || options.path !== endpoint || options.method !== 'POST') {
          throw new Error('Invalid search continuation endpoint');
        }
        return options;
      },
    }}];
  } catch {
    throw new Error('Invalid search continuation');
  }
}

function mapVideoItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => item && item.type === 'video' && typeof item.id === 'string' && item.id.length === 11)
    .map((item) => ({
      videoId: item.id,
      title: item.title || 'ללא כותרת',
      thumbnail:
        item.bestThumbnail?.url ||
        (Array.isArray(item.thumbnails) && item.thumbnails[0]?.url) ||
        `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`,
      channelTitle: item.author?.name || '',
      channelId: item.author?.channelID || item.author?.channelId || null,
    }));
}

async function resolveVideoSearchUrl(query) {
  const filters = await ytsr.getFilters(query, { hl: 'en', gl: 'US' });
  const typeFilters = filters.get('Type');
  const videoFilter =
    typeFilters?.get('Videos') ||
    typeFilters?.get('Video') ||
    [...(typeFilters?.values() ?? [])].find((entry) => /video/i.test(entry?.name || ''));
  if (videoFilter?.url) {
    return videoFilter.url;
  }
  throw new Error('video_filter_unavailable');
}

async function searchVideosByQuery(query, continuationToken) {
  const decoded = decodeContinuation(continuationToken);
  let batch;

  if (decoded) {
    batch = await ytsr.continueReq(decoded);
  } else {
    let searchTarget = query;
    try {
      searchTarget = await resolveVideoSearchUrl(query);
    } catch (err) {
      console.warn('[youtube-search] video filter unavailable, searching all results:', err?.message || err);
    }
    batch = await ytsr(searchTarget, {
      ...SEARCH_LOCALE,
      safeSearch: true,
      pages: 1,
    });
  }

  const items = batch.items ?? batch;
  const videos = mapVideoItems(Array.isArray(items) ? items : []);
  const nextContinuation = encodeContinuation(batch.continuation || null);

  return {
    videos,
    continuation: nextContinuation,
    hasMore: Boolean(batch.continuation),
  };
}

async function lookupVideoById(videoId) {
  const yts = require('yt-search');
  const video = await yts({ videoId });
  if (!video?.videoId) {
    return [];
  }
  return [
    {
      videoId: video.videoId,
      title: video.title || 'ללא כותרת',
      thumbnail:
        video.thumbnail ||
        (video.image && typeof video.image === 'string' ? video.image : '') ||
        `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`,
      channelTitle: video.author?.name || '',
    },
  ];
}

async function performSearch(query, continuationToken) {
  const q = String(query || '').trim();
  if (!q) {
    return { videos: [], continuation: null, hasMore: false };
  }

  if (/^[\w-]{11}$/.test(q) && !continuationToken) {
    const videos = await lookupVideoById(q);
    return { videos, continuation: null, hasMore: false };
  }

  return searchVideosByQuery(q, continuationToken);
}

module.exports = { performSearch };
