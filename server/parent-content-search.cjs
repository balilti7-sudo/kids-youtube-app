'use strict';
const { createHash } = require('node:crypto');
const { createQuickPublisherLookup, validSongs } = require('./quick-song-publishers.cjs');
const { cursors } = require('./youtube-local-search.cjs');

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ids = { video: /^[\w-]{11}$/, channel: /^UC[\w-]{22}$/, playlist: /^[\w-]{10,80}$/ };
function fail(status, code) { throw Object.assign(new Error(code), { status, code }); }
function item(type, id, snippet, channelId, channelTitle) {
  if (typeof id !== 'string' || !ids[type]?.test(id) || typeof channelId !== 'string' || !ids.channel.test(channelId)
    || (type === 'channel' && id !== channelId) || typeof snippet?.title !== 'string' || !snippet.title.trim()) return null;
  const thumbs = snippet.thumbnails || {};
  return { type, id, title: snippet.title, channelId, channelTitle: channelTitle || '',
    thumbnailUrl: thumbs.medium?.url || thumbs.default?.url || thumbs.high?.url || null };
}

function createParentSearchHandler({ catalog, canonicalRequest, authorize, observePublishers, secret, snapshot, directory, quickPublishers }) {
  const attempts = new Map();
  return async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (quickPublishers) res.set('X-SafeTube-Publisher-Version', '2');
    try {
      const { ownerId, deviceId, pin, q, playlistId, pageToken } = req.body || {};
      const auth = String(req.headers.authorization || '');
      const match = /^(Bearer|LocalParent) (\S{1,4096})$/.exec(auth);
      if (!match || !UUID.test(ownerId) || !UUID.test(deviceId) || typeof pin !== 'string' || !/^\d{4,6}$/.test(pin)) fail(403, 'unauthorized');
      const fields = quickPublishers ? ['ownerId', 'deviceId', 'pin', 'songs'] : ['ownerId', 'deviceId', 'pin', 'pageToken', snapshot ? 'playlistId' : 'q'];
      if (Object.keys(req.body).some(key => !fields.includes(key))) fail(400, 'invalid');
      const [, kind, token] = match;
      if (kind === 'LocalParent' && !UUID.test(token)) fail(403, 'unauthorized');
      const resource = snapshot ? playlistId : typeof q === 'string' && q.trim().replace(/\s+/g, ' ');
      if (quickPublishers ? !validSongs(req.body.songs) : typeof resource !== 'string' || (snapshot ? !ids.playlist.test(resource) : !resource || resource.length > 200)) fail(400, 'invalid');
      if (pageToken !== undefined && typeof pageToken !== 'string') fail(400, 'invalid');

      // Bound PIN guesses even if the supplied credential changes between attempts.
      const key = String(req.ip || req.socket?.remoteAddress || '');
      const now = Date.now();
      let window = attempts.get(key);
      if (!window || window.until <= now) {
        if (attempts.size >= 10000) {
          for (const [ip, entry] of attempts) if (entry.until <= now) attempts.delete(ip);
          if (attempts.size >= 10000) fail(429, 'unavailable');
        }
        window = { failures: 0, until: now + 60000 };
        attempts.set(key, window);
      }
      if (window.failures >= 10) fail(429, 'unavailable');
      window.failures++;
      const credentials = { kind, token, ownerId, deviceId, pin };
      const allowed = await authorize(credentials);
      if (!allowed) fail(403, 'unauthorized');
      window.failures--;
      if (req.aborted || res.destroyed) return;

      if (quickPublishers) {
        const cancelled = () => req.aborted || res.destroyed;
        const items = await quickPublishers(req.body.songs, cancelled);
        if (cancelled()) return;
        if (!await authorize(credentials)) fail(403, 'unauthorized');
        return res.json({items});
      }
      if (directory) {
        if (pageToken !== undefined) fail(400, 'invalid');
        const items = await directory(resource);
        if (!await authorize(credentials)) fail(403, 'unauthorized');
        return res.json({items, nextPageToken:null});
      }
      const cursor = cursors(secret, ['parent-content', snapshot, ownerId, deviceId, resource, kind === 'Bearer' ? kind : createHash('sha256').update(auth).digest('hex')]);
      let state;
      try { state = cursor.decode(pageToken); } catch { fail(400, 'invalid'); }
      const params = snapshot ? { part: 'snippet', playlistId: resource, maxResults: '50' }
        : { part: 'snippet', type: 'video,channel,playlist', q: resource, maxResults: '25' };
      if (state.after) params.pageToken = state.after;
      const request = canonicalRequest(snapshot ? 'playlistItems' : 'search', params);
      const result = await catalog.resolveDetailed({ ...request, skipDirectory: true });
      if (req.aborted || res.destroyed) return;
      if (result?.failure === 'quota') fail(429, 'quota');
      if (!result?.payload || result.stale) fail(503, 'unavailable');
      const page = result.payload;
      if (!Array.isArray(page.items)) fail(502, snapshot ? 'incomplete' : 'unavailable');
      const items = [];
      const seen = new Set();
      const offset = state.offset || 0;
      const total = page.pageInfo?.totalResults;
      if (snapshot && (!Number.isSafeInteger(total) || total < 0 || (offset && total !== state.total))) fail(409, 'incomplete');
      for (const entry of page.items) {
        const s = entry?.snippet;
        if (snapshot) {
          const video = item('video', s?.resourceId?.videoId, s, s?.videoOwnerChannelId, s?.videoOwnerChannelTitle);
          if (!video || s.playlistId !== resource || s.position !== offset + items.length || typeof entry.id !== 'string' || !entry.id.trim()
            || (s.resourceId.kind !== undefined && s.resourceId.kind !== 'youtube#video')) fail(409, 'incomplete');
          items.push({ ...video, playlistItemId: entry.id });
        } else {
          const type = entry?.id?.kind?.replace(/^youtube#/, '');
          if (!Object.hasOwn(ids, type)) fail(502, 'unavailable');
          const row = item(type, entry?.id?.[type + 'Id'], s, s?.channelId, s?.channelTitle);
          if (!row) fail(502, 'unavailable');
          const key = row.type + ':' + row.id;
          if (!seen.has(key)) items.push(row);
          seen.add(key);
        }
      }
      const after = page.nextPageToken;
      if (after !== undefined && (typeof after !== 'string' || !after || after.length > 600 || after === state.after)) fail(502, snapshot ? 'incomplete' : 'unavailable');
      const seenTokens = state.seen || [];
      if (after && !snapshot) {
        const digest = createHash('sha256').update(after).digest('base64url').slice(0, 16);
        if (seenTokens.includes(digest) || seenTokens.length >= 100) fail(502, 'unavailable');
        seenTokens.push(digest);
      }
      if (snapshot && (after ? !items.length || offset + items.length >= total : offset + items.length !== total)) fail(409, 'incomplete');
      const publishers = items.filter(row => row.type === 'video').map(({ id, channelId }) => ({ id, channelId }));
      if (publishers.length && !await observePublishers(publishers)) fail(503, 'unavailable');
      // Discovery may wait on another replica. Recheck before releasing its response.
      if (!await authorize(credentials)) fail(403, 'unauthorized');
      return res.json({ items, ...(snapshot ? { total } : {}), nextPageToken: after ? cursor.encode({ after, expires: state.expires, offset: offset + items.length, ...(snapshot ? { total } : { seen: seenTokens }) }) : null });
    } catch (err) {
      const status = err.status || 503;
      return res.status(status).json({ code: err.code && err.status ? err.code : 'unavailable' });
    }
  };
}

function createPublisherObserver(publisherDb) {
  return async items => {
    const { data, error } = await publisherDb.rpc('parent_content_observe_publishers', { p_items: items });
    return !error && data === true;
  };
}

// Match the existing per-profile management check only when its newer RPC is absent.
async function legacyQuickAccess(client, {kind,token,ownerId,deviceId,pin}) {
  if (kind === 'LocalParent') {
    const args = {p_access_token: token};
    const identity = await client.rpc('local_parent_bootstrap', {...args,p_pin:pin});
    if (identity.error || identity.data?.[0]?.device_id !== deviceId || identity.data[0].owner_user_id !== ownerId) return false;
    const state = await client.rpc('child_get_device_state', args);
    return !state.error && state.data?.[0]?.device_id === deviceId && state.data[0].is_blocked === false;
  }
  const user = await client.auth.getUser(token);
  if (user.error || user.data?.user?.id !== ownerId) return false;
  const {data:device,error} = await client.from('devices').select('id,user_id,is_blocked')
    .eq('id',deviceId).eq('user_id',ownerId).maybeSingle();
  if (error || device?.id !== deviceId || device.user_id !== ownerId || device.is_blocked !== false) return false;
  if (pin.length === 6) {
    const verified = await client.rpc('verify_parent_pin',{p_pin:pin});
    if (!verified.error) return verified.data?.ok === true;
    if (verified.error.code !== 'PGRST202') return false;
  }
  const checked = await client.rpc('_auth_parent_pin_matches',{p_pin:pin});
  return !checked.error && checked.data === true;
}

function createParentContentRoutes(options) {
  const { createClient, supabaseUrl, publisherDb, observePublishers = createPublisherObserver(publisherDb) } = options;
  // Authorization always uses a separate caller-scoped client below.
  const anon = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const authorize = async (credentials, allowLegacy = false) => {
    const {kind,token,ownerId,deviceId,pin} = credentials;
    if (!anon) fail(503, 'unavailable');
    const authenticated = kind === 'Bearer';
    const client = createClient(supabaseUrl, anon, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: authenticated ? { headers: { Authorization: 'Bearer ' + token } } : {},
    });
    const { data, error } = await client.rpc('parent_content_authorize', { p_user_id: ownerId, p_device_id: deviceId,
      p_pin: pin, p_access_token: authenticated ? null : token });
    if (allowLegacy && error?.code === 'PGRST202') return legacyQuickAccess(client, credentials);
    if (error && !['PGRST301', 'PGRST303', '42501'].includes(error.code)) fail(503, 'unavailable');
    return !error && data === true;
  };
  const routes = new Map();
  const quickPublishers = createQuickPublisherLookup(publisherDb, observePublishers, options.quickPublicFetch);
  routes.set('quick-song-publishers', createParentSearchHandler({...options, authorize: credentials => authorize(credentials, true), quickPublishers}));
  for (const snapshot of [false, true]) {
    routes.set(snapshot ? 'parent-playlist-page' : 'parent-content-search',
      createParentSearchHandler({ ...options, authorize, observePublishers, snapshot }));
  }
  // Only pages returned by public YouTube discovery are eligible. Do not index family data.
  async function directory(query) {
    const {data, error} = await publisherDb.from('youtube_catalog_cache').select('payload')
      .eq('payload->>kind','youtube#searchListResponse')
      .gt('refreshed_at',new Date(Date.now()-7*86400000).toISOString())
      .order('refreshed_at',{ascending:false}).limit(80);
    if (error) fail(503, 'unavailable');
    const words = query.toLocaleLowerCase().split(/\s+/);
    const found = new Map();
    for (const page of data || []) {
      for (const entry of page.payload?.items || []) {
        const type = entry.id?.kind?.replace(/^youtube#/, '');
        if (!Object.hasOwn(ids,type)) continue;
        const s = entry.snippet;
        const row = item(type,entry.id[type+'Id'],s,s?.channelId,s?.channelTitle);
        if (row && words.every(word => (row.title+' '+row.channelTitle).toLocaleLowerCase().includes(word)))
          found.set(row.type+':'+row.id,row);
        if (found.size === 50) return [...found.values()];
      }
    }
    return [...found.values()];
  }
  routes.set('parent-directory', createParentSearchHandler({...options, authorize, observePublishers, directory, snapshot:false}));
  return routes;
}
module.exports = { createParentContentRoutes, createPublisherObserver };
