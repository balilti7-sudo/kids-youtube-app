'use strict';
const { createHash, randomUUID } = require('node:crypto');
const { createSearchQueue } = require('./search-queue.cjs');
const localSearch = require('./youtube-local-search.cjs');
const {recordMetric}=require('./youtube-quota-metrics.cjs');
const ENDPOINTS = new Set(['channels', 'videos', 'playlistItems', 'playlists', 'search']);
const FIELDS = {
  channels: new Set(['part','id','forHandle','forUsername','maxResults','pageToken']),
  videos: new Set(['part','id','maxResults']),
  playlistItems: new Set(['part','playlistId','pageToken','maxResults']),
  playlists: new Set(['part','id','channelId','pageToken','maxResults']),
  search: new Set(['part','channelId','pageToken','maxResults','q','type','order','videoDuration']),
};
function canonicalRequest(endpoint, input) {
  if (!ENDPOINTS.has(endpoint) || !input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid request');
  const params = new URLSearchParams();
  for (const name of Object.keys(input).sort()) {
    if (!FIELDS[endpoint].has(name) || typeof input[name] !== 'string' || input[name].length > 600) throw new Error('Invalid parameter');
    let value = input[name].trim();
    if (name === 'id' || name === 'part') value = [...new Set(value.split(',').map(v=>v.trim()).filter(Boolean))].sort().join(',');
    if (name === 'q') value = value.replace(/\s+/g, ' ');
    params.set(name, value);
  }
  if (!params.has('part') || [...params.get('part').split(',')].some(p=>!['snippet','statistics','contentDetails','id'].includes(p))) throw new Error('Invalid part');
  if (params.has('maxResults') && !/^(?:[1-9]|[1-4][0-9]|50)$/.test(params.get('maxResults'))) throw new Error('Invalid size');
  if (endpoint === 'videos' && !/^[\w-]{11}(,[\w-]{11}){0,49}$/.test(params.get('id') || '')) throw new Error('Invalid videos');
  if (endpoint === 'playlistItems' && !/^[\w-]{10,80}$/.test(params.get('playlistId') || '')) throw new Error('Invalid playlist');
  if (endpoint === 'search' && !(params.get('q') || params.get('channelId'))) throw new Error('Missing query');
  const canonical = endpoint + '?' + params;
  return { endpoint, params, key: createHash('sha256').update(canonical).digest('hex'), bucket: endpoint === 'search' ? 'search' : 'read' };
}
function createCatalog({ store, fetchUpstream, registry, metric = ()=>{}, now = Date.now }) {
  const memory = new Map();
  const pending = new Map();
  const schedule = createSearchQueue({ concurrency: 32 });
  const metrics = { requests:0, memoryHits:0, sharedHits:0, upstream:0, stale:0, unavailable:0, finishErrors:0 };
  async function resolve(request) {
    metrics.requests++;
    const memoryKey=request.skipDirectory?'external:'+request.key:request.key;
    const cached = memory.get(memoryKey);
    if (cached && cached.expires > now()) {metrics.memoryHits++;if(cached.value)metric('cache_hit');return cached.value;}
    if (pending.has(memoryKey)) return pending.get(memoryKey);
    const work = schedule(async () => {
      if (registry && !request.skipDirectory) {
        try {
          const local = await registry.lookup(request);
          if (local) {
            metric(request.endpoint==='search'?'local_search':'cache_hit');
            const value={payload:local,stale:false};
            if(memory.size>=500)memory.delete(memory.keys().next().value);
            memory.set(memoryKey,{value,expires:now()+60_000});
            return value;
          }
        } catch { /* The normal catalog can still serve an existing response. */ }
      }
      const owner = randomUUID();
      const freshSeconds = request.bucket === 'search' ? 3600 : 1800;
      let row = await store.claim(request.key, owner, freshSeconds);
      // Another replica may be filling a cold cache. One poller per key, bounded
      // independently of the injected cache clock and without spending API quota.
      for (let attempt = 0; !row.acquired && !row.payload && attempt < 9; attempt++) {
        await new Promise(resolve => setTimeout(resolve, attempt < 2 ? 250 : 1000));
        row = await store.claim(request.key, owner, freshSeconds);
      }
      const fallback = row.payload ? {payload:row.payload, stale:true} : null;
      let value;
      let fetchedPayload = null;
      let videoTicket;
      if (!row.acquired) {
        metrics.sharedHits++;if(row.payload)metric('cache_hit');
        const age = now() - Date.parse(row.refreshedAt || '');
        value = row.payload ? {payload:row.payload, stale:Boolean(row.invalidated) || age > (request.bucket === 'search' ? 3600 : 1800)*1000} : null;
      } else {
        let payload = null; let quotaError = false;
        try {
          if (await store.takeBudget(request.bucket)) {
            metrics.upstream++;
            if(request.endpoint==='search'){metric('search_list');if(request.params.has('pageToken'))metric('search_page');}
            if(request.endpoint==='videos'&&registry?.beginVideoRead)videoTicket=await registry.beginVideoRead();
            const response = await fetchUpstream(request);
            quotaError = response.quotaError === true;
            if (response.ok && response.payload && Array.isArray(response.payload.items)) payload = response.payload;
          } else metric('budget_blocked');
        } catch { /* Serve previous public metadata on temporary upstream failure. */ }
        finally {
          try { await store.finish(request.key,owner,payload,request.bucket,quotaError); }
          catch {
            // The database lease expires after 30 seconds even if this write
            // fails. Do not retry upstream or discard already available data.
            metrics.finishErrors++;
          }
        }
        fetchedPayload = payload;
        value = payload ? {payload, stale:false} : fallback;
      }
      // Only an actual upstream response renews registry freshness. Reading the
      // shared cache must not make old metadata look newly verified indefinitely.
      if (registry && fetchedPayload) {
        try { await registry.remember(request,fetchedPayload,videoTicket); } catch { metrics.registryErrors=(metrics.registryErrors||0)+1; }
      }
      if (value?.stale) metrics.stale++;
      if (!value) metrics.unavailable++;
      // Bounded memory in each replica, durable cache and refresh leases in Postgres.
      if (memory.size >= 500) memory.delete(memory.keys().next().value);
      memory.set(memoryKey,{value,expires:now()+(value ? 60_000 : 2000)});
      return value;
    }).catch(error => {
      if (error.code !== 'SEARCH_BUSY') throw error;
      metrics.unavailable++;
      return null;
    });
    pending.set(memoryKey,work);
    try {return await work;} finally {pending.delete(memoryKey);}
  }
  return {resolve, metrics};
}
// A free Render web instance resumes its durable queue each time it wakes.
function startRenderBackfill(db, apiKey) {
  const {backfillOnce} = require('./youtube-catalog-backfill.cjs');
  async function runPage() {
    let delay = 5000;
    try {
      const result = await backfillOnce({db, apiKey, metric:recordMetric});
      if (!result.outcome) delay = 60000;
      else if (result.outcome !== 'page') delay = 15000;
    } catch {
      console.error('[catalog-worker] Backfill unavailable; retrying in one minute');
      delay = 60000;
    }
    setTimeout(runPage, delay).unref();
  }
  setTimeout(runPage, 1000).unref();
}

function createPublisherObserver(publisherDb) {
  return async items => {
    const { data, error } = await publisherDb.rpc('parent_content_observe_publishers', { p_items: items });
    return !error && data === true;
  };
}

// The Android picker looks up selected IDs directly, bypassing parent-content-search.
// Persist proof from this vetted provider response before a parent receives the metadata.
async function resolveCatalogMetadata(catalog, request, parent, observePublishers) {
  const result = await catalog.resolve(request);
  if (!result || result.stale || !parent || request.endpoint !== 'videos' ||
      !request.params.get('part').split(',').includes('snippet')) return result;

  const requested = new Set(request.params.get('id').split(','));
  const { VIDEO, CHANNEL } = require('./youtube-registry.cjs');
  const rows = result.payload?.items;
  if (!Array.isArray(rows) || rows.length > requested.size) throw new Error('Invalid video metadata page');
  const seen = new Set();
  const publishers = rows.map(row => {
    const id = row?.id;
    const channelId = row?.snippet?.channelId;
    if (!requested.has(id) || !VIDEO.test(id) || typeof channelId !== 'string' || !CHANNEL.test(channelId) ||
        seen.has(id) || row.status?.privacyStatus !== 'public') throw new Error('Unverified video metadata');
    seen.add(id);
    return { id, channelId };
  });
  if (publishers.length && !await observePublishers(publishers)) throw new Error('Publisher verification unavailable');
  return result;
}

function registerYoutubeCatalog(app) {
  if (process.env.YOUTUBE_CATALOG_ENABLED !== '1') return;
  const apiKey = process.env.YOUTUBE_CATALOG_API_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const supabaseUrl = process.env.SUPABASE_URL;
  if (!apiKey || !serviceKey || !supabaseUrl) throw new Error('YouTube catalog server configuration missing');
  const {createClient} = require('@supabase/supabase-js');
  const db = createClient(supabaseUrl,serviceKey,{auth:{persistSession:false,autoRefreshToken:false}});
  // Retire the legacy catalog-wide cleanup timer. Keep the existing catalog readable.
  const observePublishers = createPublisherObserver(db);
  const rpc = async (name,args) => {const result=await db.rpc(name,args);if(result.error)throw new Error('Catalog storage unavailable');return result.data;};
  const store = {
    claim:(key,owner,fresh)=>rpc('catalog_claim',{p_key:key,p_owner:owner,p_fresh_seconds:fresh}),
    takeBudget:bucket=>rpc('catalog_take_budget',{p_bucket:bucket}),
    finish:(key,owner,payload,bucket,quota)=>rpc('catalog_finish',{p_key:key,p_owner:owner,p_payload:payload,p_bucket:bucket,p_quota_error:quota}),
  };
  // Migrations 083/084 are required for the shared catalog. Accumulate public
  // metadata automatically; an explicit zero remains an operational rollback.
  const registry = process.env.YOUTUBE_REGISTRY_ENABLED !== '0' ? require('./youtube-registry.cjs').createRegistry(db) : null;
  if (registry && process.env.RENDER === 'true' && process.env.YOUTUBE_INLINE_BACKFILL !== '0') {
    startRenderBackfill(db, apiKey);
  }
  const catalog = createCatalog({store,registry,metric:recordMetric,fetchUpstream:async request=>{
    const url=new URL('https://www.googleapis.com/youtube/v3/'+request.endpoint);
    url.search=request.params.toString();url.searchParams.set('key',apiKey);
    if(request.endpoint==='videos')url.searchParams.set('part',request.params.get('part')+',status');
    const response=await fetch(url,{signal:AbortSignal.timeout(8000)});
    const payload=await response.json();
    if(response.ok&&request.endpoint==='videos'&&Array.isArray(payload.items)){
      payload.items=payload.items.filter(item=>item.status?.privacyStatus==='public');
    }
    const reasons=payload?.error?.errors?.map(e=>e.reason)||[];
    if (!response.ok) console.info('[youtube-api-error]', JSON.stringify({endpoint:request.endpoint,bucket:request.bucket,status:response.status,reasons}));
    return {ok:response.ok,payload,quotaError:reasons.some(r=>['quotaExceeded','dailyLimitExceeded'].includes(r))};
  }});
  const {createParentContentRoutes} = require('./parent-content-search.cjs');
  const parentRoutes = createParentContentRoutes({createClient, supabaseUrl, publisherDb:db, observePublishers});
  app.post('/api/youtube/catalog/quick-song-publishers', parentRoutes.get('quick-song-publishers'));
  // Validation is cached briefly per credential, never shared through public CDN caches.
  const authCache = new Map();
  app.post('/api/youtube/catalog/:endpoint', async (req,res)=>{
    res.set('Cache-Control','private, no-store');
    let request;
    const route=req.params.endpoint;
    const isSearch=localSearch.routes.has(route);
    try {if(!isSearch)request=canonicalRequest(req.params.endpoint,req.body);}catch{return res.status(400).json({error:{message:'Invalid catalog request'}});}
    const authorization=String(req.headers.authorization||'');
    if(authorization.length>4096||! /^(Bearer|Child) \S+$/.test(authorization))return res.status(401).json({error:{message:'Authentication required'}});
    // Discovery across families is a parent operation, never child authorization.
    if (authorization.startsWith('Child ') && ((isSearch && route!=='local-videos') || request?.endpoint==='search')) {
      return res.status(403).json({error:{message:route==='search'?'Use scoped local video search':'Parent authentication required'}});
    }
    const authKey=createHash('sha256').update(authorization).digest('hex');
    let identity=authCache.get(authKey);
    try {
      if(!identity || identity.expires<Date.now()) {
        const [kind,token]=authorization.split(' ');
        let valid=false,userId=null;
        if(kind==='Bearer'){const r=await db.auth.getUser(token);valid=Boolean(!r.error&&r.data.user);userId=r.data?.user?.id;}
        else {const r=await rpc('child_get_device_state',{p_access_token:token});valid=Array.isArray(r)&&r.length>0&&!r[0].is_blocked;}
        if(!valid)return res.status(401).json({error:{message:'Authentication required'}});
        if(authCache.size>=10_000)authCache.delete(authCache.keys().next().value);
        identity={userId,expires:Date.now()+30_000,count:0};authCache.set(authKey,identity);
      }
      if(++identity.count>120)return res.status(429).set('Retry-After','30').json({error:{message:'Please retry shortly'}});
      if(isSearch)return res.json(await localSearch.search({route,body:req.body,identity,credential:authorization,db,catalog,canonicalRequest,secret:serviceKey,metric:recordMetric}));
      const result=await resolveCatalogMetadata(catalog,request,Boolean(identity.userId),observePublishers);
      if(!result)return res.status(503).set('Retry-After','2').json({error:{message:'הרשימה מתעדכנת. נסו שוב בעוד זמן קצר.'}});
      res.set('X-SafeTube-Catalog-Stale',result.stale?'1':'0');
      return res.json(result.payload);
    }catch(error){if(isSearch&&[400,401,403,503].includes(error.status))return res.status(error.status).json({error:{message:error.message}});return res.status(503).set('Retry-After','10').json({error:{message:'עדכון הרשימה אינו זמין כרגע. נסו שוב.'}});}
  });
  // Operational counters contain no keys, tokens, users, or search text.
  const timer=setInterval(()=>console.log('[catalog-metrics]',JSON.stringify(catalog.metrics)),60_000);timer.unref();
}
module.exports={canonicalRequest,createCatalog,registerYoutubeCatalog,resolveCatalogMetadata,createPublisherObserver};
