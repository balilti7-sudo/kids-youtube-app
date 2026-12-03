'use strict';
const { SaxesParser } = require('saxes');
const { CHANNEL, VIDEO } = require('./youtube-registry.cjs');

const YOUTUBE = 'https://www.youtube.com';
const MUSIC = 'https://music.youtube.com';
const BROWSE = /^MPRE[A-Za-z0-9_-]{6,72}$/;
const RELEASE = /^OLAK5uy_[\w-]{10,72}$/;
const ATOM = 'http://www.w3.org/2005/Atom';
const YT = 'http://www.youtube.com/xml/schemas/2015';

function validSongs(songs) {
  return Array.isArray(songs) && songs.length > 0 && songs.length <= 50 &&
    songs.every(row => row && typeof row.id === 'string' && VIDEO.test(row.id) &&
      Object.keys(row).every(key => key === 'id' || key === 'album') &&
      (row.album === undefined || (typeof row.album === 'string' && (RELEASE.test(row.album) || BROWSE.test(row.album))))) &&
    new Set(songs.map(row => row.id)).size === songs.length;
}

// Only fixed public pages, no credentials, redirects, provider clients or Data API fallback.
async function readPublic(url, maxBytes, signal, request = fetch, redirectAllowed, finalAllowed) {
  const options = {redirect:'manual', signal:AbortSignal.any([signal, AbortSignal.timeout(4500)])};
  let response = await request(url, options);
  for (let hop = 0; hop < 4 && redirectAllowed && [301,302,303,307,308].includes(response.status); hop++) {
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) return '';
    const target = new URL(location,url);
    if (!redirectAllowed(target)) return '';
    url = target.href;
    response = await request(url,options);
  }
  if (!response.ok || !response.body || (finalAllowed && !finalAllowed(new URL(url)))) { await response.body?.cancel(); return ''; }
  const reader = response.body.getReader();
  let length = 0;
  const chunks = [];
  for (;;) {
    const {value, done} = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    length += value.length;
    if (length > maxBytes) { await reader.cancel(); return ''; }
    chunks.push(Buffer.from(value));
  }
}

function providerUrl(value) {
  try {
    const url = new URL(value);
    return url.origin === YOUTUBE && !url.username && !url.password ? url : null;
  } catch { return null; }
}

function channelInPath(value) {
  const url = providerUrl(value);
  return url && /^\/channel\/(UC[\w-]{22})\/?$/.exec(url.pathname)?.[1];
}

// Use only the requested video's explicitly listed, public metadata. Never execute page scripts.
function listedWatchPublisher(html, videoId) {
  if (!html.includes('isUnlisted') && !html.includes('itemprop="unlisted"')) return null;
  const dom = new (require('jsdom').JSDOM)(html);
  try {
    const doc = dom.window.document;
    if (doc.querySelector('link[rel="canonical"]')?.getAttribute('href') !== YOUTUBE + '/watch?v=' + videoId) return null;
    const item = [...doc.querySelectorAll('[itemscope][itemtype]')].find(node => /^https?:\/\/schema\.org\/VideoObject$/.test(node.getAttribute('itemtype')));
    const prop = key => item?.querySelector('meta[itemprop="' + key + '"]')?.getAttribute('content');
    if (prop('videoId') === videoId && prop('unlisted')?.toLowerCase() === 'false' && CHANNEL.test(prop('channelId') || '')) return prop('channelId');
    for (const script of doc.scripts) {
      // The public watch page sometimes puts its video microformat in one JSON assignment.
      const source = script.textContent.trim();
      if (!/^(?:var\s+)?ytInitialPlayerResponse\s*=/.test(source)) continue;
      const json = source.slice(source.indexOf('=') + 1).trim().replace(/;$/, '');
      let page;
      try { page = JSON.parse(json); } catch { continue; }
      const details = page.videoDetails, micro = page.microformat?.playerMicroformatRenderer;
      if (page.playabilityStatus?.status === 'OK' && details?.videoId === videoId && details.isPrivate === false &&
        micro?.isUnlisted === false && CHANNEL.test(details.channelId) && details.channelId === micro.externalChannelId) return details.channelId;
    }
    return null;
  } finally { dom.window.close(); }
}

function authorChannel(html) {
  if (!html.includes('/channel/') && !html.includes('channel_id=')) return null;
  const dom = new (require('jsdom').JSDOM)(html);
  try {
    const doc = dom.window.document, found = new Set();
    for (const tag of doc.head.querySelectorAll('link[rel="canonical"],meta[property="og:url"]')) {
      const id = channelInPath(tag.getAttribute('href') || tag.getAttribute('content'));
      if (id) found.add(id);
    }
    for (const tag of doc.head.querySelectorAll('link[rel="alternate"][type="application/rss+xml"]')) {
      const url = providerUrl(tag.getAttribute('href'));
      const id = url?.searchParams.get('channel_id');
      if (url?.pathname === '/feeds/videos.xml' && CHANNEL.test(id || '')) found.add(id);
    }
    return found.size === 1 ? [...found][0] : null;
  } finally { dom.window.close(); }
}

function feedEntries(xml) {
  const entries = new Map();
  if (!xml || /<!DOCTYPE|<!ENTITY/i.test(xml)) return entries;
  const parser = new SaxesParser({xmlns:true});
  let depth = 0, entry = null, field = null;
  parser.on('opentag', tag => {
    depth++;
    if (depth === 1 && (tag.uri !== ATOM || tag.local !== 'feed')) throw Error('Invalid public feed');
    if (depth === 2 && tag.uri === ATOM && tag.local === 'entry') entry = {};
    if (depth === 3 && entry && tag.uri === YT && ['videoId','channelId'].includes(tag.local)) {
      if (Object.hasOwn(entry, tag.local)) throw Error('Duplicate field');
      field = tag.local; entry[field] = '';
    }
  });
  parser.on('text', text => { if (field && depth === 3) entry[field] += text; });
  parser.on('closetag', () => {
    if (depth === 3) field = null;
    if (depth === 2 && entry) {
      const id = entry.videoId?.trim(), channel = entry.channelId?.trim();
      if (id && VIDEO.test(id) && channel && CHANNEL.test(channel)) {
        if (entries.has(id) && entries.get(id) !== channel) throw Error('Conflicting publisher');
        entries.set(id, channel);
      }
      entry = null;
    }
    depth--;
  });
  parser.write(xml).close();
  return entries;
}

// The standard Music album URL supplies a canonical auto-release playlist, even in lightweight HTML.
async function releaseForBrowse(hint, signal, request) {
  const albumPath = '/browse/' + hint;
  function isAlbum(url) {
    return url.origin === MUSIC && !url.username && !url.password &&
      (url.pathname === albumPath || (url.pathname === '/playlist' && RELEASE.test(url.searchParams.get('list') || '')));
  }
  function mayRedirect(url) {
    if (isAlbum(url)) return true;
    if (url.origin !== 'https://consent.youtube.com' || url.pathname !== '/m' || url.username || url.password) return false;
    try { return isAlbum(new URL(url.searchParams.get('continue'))); } catch { return false; }
  }
  // GET only. If a consent screen needs a choice, its HTML lacks the public release canonical.
  const html = await readPublic(MUSIC + albumPath, 2000000, signal, request, mayRedirect, isAlbum);
  if (!html.includes('OLAK5uy_')) return null;
  const dom = new (require('jsdom').JSDOM)(html);
  try {
    const doc = dom.window.document;
    const canonical = doc.head.querySelector('link[rel="canonical"]')?.getAttribute('href');
    if (!canonical) return null;
    const declared = doc.head.querySelector('meta[property="og:url"]')?.getAttribute('content');
    if (declared && declared !== canonical) return null;
    const url = new URL(canonical);
    const release = url.searchParams.get('list');
    return isAlbum(url) && url.pathname === '/playlist' && RELEASE.test(release || '') ? release : null;
  } finally { dom.window.close(); }
}

function publicSources(signal, request) {
  const memo = new Map();
  const once = (key, load) => {
    if (!memo.has(key)) memo.set(key, load().catch(() => null));
    return memo.get(key);
  };
  const page = (url, max) => readPublic(url, max, signal, request);
  const feed = param => once(param, async () => feedEntries(await page(YOUTUBE + '/feeds/videos.xml?' + param, 262144)));
  return async ({id, album}) => {
    // Official release playlist hints select a public feed; the provider supplies its entry IDs.
    const albumEntry = async () => {
      if (!album) return null;
      const release = BROWSE.test(album) ? await once(album, () => releaseForBrowse(album,signal,request)) : album;
      return release && (await feed('playlist_id=' + release))?.get(id);
    };
    const watch = YOUTUBE + '/watch?v=' + id;
    const [albumChannel,oembed] = await Promise.all([
      albumEntry(), page(YOUTUBE + '/oembed?' + new URLSearchParams({url:watch, format:'json'}), 16384),
    ]);
    if (!oembed) return null;
    const author = providerUrl(JSON.parse(oembed).author_url);
    let channel = author && channelInPath(author.href);
    if (!channel && author && /^\/@[^/?#]{1,256}\/?$/u.test(author.pathname) && !author.search && !author.hash) {
      channel = await once(author.href, async () => authorChannel(await page(YOUTUBE + author.pathname, 2000000)));
    }
    if (channel && albumChannel === channel) return channel;
    if (channel && (await feed('channel_id=' + channel))?.get(id) === channel) return channel;
    // oEmbed works for unlisted links too; on its own it is insufficient to register a new publisher.
    const fromWatch = listedWatchPublisher(await page(watch, 2000000), id);
    return fromWatch && (!channel || fromWatch === channel) ? fromWatch : null;
  };
}

function createQuickPublisherLookup(db, observe, request = fetch) {
  const pending = new Map();
  return async (songs, cancelled = () => false) => {
    const ids = songs.map(song => song.id);
    // Same precedence as _parent_content_publisher. Both relations are service-role read only.
    const [registry, history] = await Promise.all(['youtube_videos_registry','parent_content_publishers']
      .map(table => db.from(table).select('video_id,channel_id').in('video_id',ids)));
    if (registry.error || history.error) throw Error('Publisher catalog unavailable');
    const known = new Map();
    for (const row of [...history.data,...registry.data]) {
      if (ids.includes(row.video_id) && typeof row.channel_id === 'string' && CHANNEL.test(row.channel_id)) known.set(row.video_id, row.channel_id);
    }
    const missing = songs.filter(song => !known.has(song.id));
    const signal = AbortSignal.timeout(12000);
    const resolve = publicSources(signal, request);
    const discovered = [];
    let index = 0;
    async function worker() {
      while (index < missing.length && !cancelled() && !signal.aborted) {
        const song = missing[index++];
        const key = song.id + ':' + (song.album || '');
        if (!pending.has(key)) {
          if (pending.size >= 24) break;
          pending.set(key, resolve(song).catch(() => null).finally(() => pending.delete(key)));
        }
        const channelId = await pending.get(key);
        if (channelId) discovered.push({id:song.id, channelId});
      }
    }
    await Promise.all(Array.from({length:Math.min(4,missing.length)}, worker));
    if (cancelled()) return [];
    if (discovered.length) {
      let observed = false;
      try { observed = await observe(discovered); } catch { /* Cached rows are independently verified. */ }
      if (!observed && !known.size) throw Error('Publisher persistence unavailable');
      if (observed) for (const item of discovered) known.set(item.id, item.channelId);
    }
    return ids.filter(id => known.has(id)).map(id => ({id,channelId:known.get(id)}));
  };
}

module.exports = { createQuickPublisherLookup, validSongs, feedEntries, listedWatchPublisher };
