'use strict';
const {randomUUID}=require('node:crypto');
const {VIDEO,check}=require('./youtube-registry.cjs');


async function backfillOnce({db,apiKey,fetchImpl=fetch,metric=()=>{}}){
  if (process.env.YOUTUBE_CHANNEL_ONLY_TESTER === '1') return {pages:0};
  const owner=randomUUID();
  const rpc=async(name,args)=>check(await db.rpc(name,args));
  const [job]=await rpc('catalog_claim_backfill',{p_owner:owner});
  if(!job)return {pages:0};
  const channel=job.channel_id;
  async function read(endpoint,params){
    if(!await rpc('catalog_take_budget',{p_bucket:'read'})){
      metric('budget_blocked');
      throw new Error('Read budget unavailable');
    }
    const url=new URL('https://www.googleapis.com/youtube/v3/'+endpoint);
    url.search=new URLSearchParams({...params,key:apiKey}).toString();
    const response=await fetchImpl(url,{signal:AbortSignal.timeout(10000),redirect:'error'});
    const data=await response.json();
    if(!response.ok){
      const reasons=(data?.error?.errors||[]).map(e=>e.reason);
      if(reasons.some(r=>['quotaExceeded','dailyLimitExceeded'].includes(r)))
        await rpc('catalog_finish',{p_key:'worker',p_owner:owner,p_payload:null,p_bucket:'read',p_quota_error:true});
      throw Object.assign(new Error('Upstream unavailable'),{reset:endpoint==='playlistItems'&&!!job.cursor_token&&reasons.includes('invalidPageToken')});
    }
    if(!Array.isArray(data.items)||data.items.length>50)throw new Error('Malformed page');
    return data;
  }
  let mode='retry',next=null,ids=[],items=[],details=null;
  try {
    if(job.needs_channel){
      const data=await read('channels',{part:'snippet,contentDetails,statistics',id:channel});
      details=data.items.find(item=>item.id===channel);
      if(!details?.snippet?.title)throw new Error('Channel unavailable');
    }
    const params={part:'contentDetails',playlistId:'UU'+channel.slice(2),maxResults:'50'};
    if(job.cursor_token)params.pageToken=job.cursor_token;
    const page=await read('playlistItems',params);
    next=page.nextPageToken??null;
    if(next!==null&&(typeof next!=='string'||!next||next.length>600))throw new Error('Invalid continuation');
    ids=[...new Set(page.items.map(item=>item.contentDetails?.videoId))];
    if(ids.some(id=>typeof id!=='string'||!VIDEO.test(id)))throw new Error('Invalid uploads page');
    if(ids.length){
      const videos=await read('videos',{part:'snippet,status,statistics,contentDetails',id:ids.join(',')});
      if(videos.items.some(item=>!ids.includes(item.id)||!item.status?.privacyStatus||
        (item.status.privacyStatus==='public'&&item.snippet?.channelId!==channel)))throw new Error('Invalid video details');
      items=videos.items.filter(item=>item.status.privacyStatus==='public');
    }
    mode='page';
  } catch(error){if(error.reset)mode='reset';}
  const committed=await rpc('catalog_finish_backfill',{p_owner:owner,p_channel:channel,p_mode:mode,p_next:next,p_ids:ids,p_items:items,p_details:details});
  return {pages:committed&&mode==='page'?1:0,outcome:committed?mode:'lease_expired'};
}
// Per worker process. Only pace historical imports, never interactive catalog reads.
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
