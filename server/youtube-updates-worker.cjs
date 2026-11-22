'use strict';
// Dedicated process: never run this worker on the playback request path.
const {randomUUID,randomBytes}=require('node:crypto');
const {TOPIC,secretFor}=require('./youtube-websub.cjs');
const {check}=require('./youtube-registry.cjs');
const {recordMetric}=require('./youtube-quota-metrics.cjs');
const {backfillOnce}=require('./youtube-catalog-backfill.cjs');
async function runOnce({db,apiKey,callbackOrigin,master,fetchImpl=fetch,metric=()=>{}}) {
  const owner=randomUUID();
  const rpc=async(name,args)=>check(await db.rpc(name,args));
  const subscriptions=await rpc('catalog_claim_subscription',{p_owner:owner});
  for(const sub of subscriptions) {
    const token=randomBytes(32).toString('hex');
    check(await db.from('youtube_websub_subscriptions').update({verify_token:token,verify_until:new Date(Date.now()+600_000).toISOString()})
      .eq('channel_id',sub.channel_id).eq('lease_owner',owner));
    let accepted=false;
    try {
      const body=new URLSearchParams({'hub.mode':'subscribe','hub.topic':TOPIC+sub.channel_id,
        'hub.callback':callbackOrigin+'/api/youtube/websub/'+sub.channel_id,'hub.verify':'async',
        'hub.verify_token':token,'hub.secret':secretFor(master,sub.channel_id)});
      const response=await fetchImpl('https://pubsubhubbub.appspot.com/subscribe',{
        method:'POST',body,signal:AbortSignal.timeout(10_000),redirect:'error'});
      accepted=response.ok;
    } catch {
      // A hub outage must not starve already queued video updates.
      accepted=false;
    } finally {
      check(await db.from('youtube_websub_subscriptions').update({lease_owner:null,lease_until:null,
        retry_after:new Date(Date.now()+(accepted?3600_000:300_000)).toISOString()})
        .eq('channel_id',sub.channel_id).eq('lease_owner',owner));
    }
  }
  const jobs=await rpc('catalog_claim_updates',{p_owner:owner});
  if(!jobs.length)return {subscriptions:subscriptions.length,videos:0};
  let success=false;
  try {
    if(!await rpc('catalog_take_budget',{p_bucket:'read'})){metric('budget_blocked');return {subscriptions:subscriptions.length,videos:0,budgetBlocked:true};}
    const url=new URL('https://www.googleapis.com/youtube/v3/videos');
    url.search=new URLSearchParams({part:'snippet,contentDetails,statistics,liveStreamingDetails,status',id:jobs.map(j=>j.video_id).join(','),key:apiKey}).toString();
    const response=await fetchImpl(url,{signal:AbortSignal.timeout(10_000)});
    const payload=await response.json();
    if(!response.ok) {
      const reasons=payload?.error?.errors?.map(e=>e.reason)||[];
      console.info('[youtube-api-error]',JSON.stringify({endpoint:'videos',bucket:'read',status:response.status,reasons}));
      if(reasons.some(r=>['quotaExceeded','dailyLimitExceeded'].includes(r))) {
        // This RPC also opens the shared circuit; no matching refresh lease is required.
        await rpc('catalog_finish',{p_key:'worker',p_owner:owner,p_payload:null,p_bucket:'read',p_quota_error:true});
      }
      return {subscriptions:subscriptions.length,videos:0,upstreamFailed:true};
    }
    if(!Array.isArray(payload.items))throw new Error('Invalid video response');
    let completed=0;
    for(const job of jobs) {
      const item=payload.items.find(item=>item.id===job.video_id);
      if(item&&!item.status?.privacyStatus)throw new Error('Missing video privacy status');
      const published=await rpc('catalog_finish_video_update',{p_owner:owner,p_generation:job.generation,
        p_video:job.video_id,p_item:item?.status?.privacyStatus==='public'?item:null});
      if(published)completed++;
    }
    success=true;
    return {subscriptions:subscriptions.length,videos:completed};
  } finally {
    check(await db.from('youtube_video_updates').update({lease_owner:null,lease_until:null,
      retry_after:new Date(Date.now()+(success?0:300_000)).toISOString()}).eq('lease_owner',owner));
  }
}
async function main() {
  require('dotenv').config({path:require('node:path').join(__dirname,'.env')});
  if(process.env.YOUTUBE_REGISTRY_ENABLED!=='1')throw new Error('Registry worker must be explicitly enabled');
  const websub=process.env.YOUTUBE_WEBSUB_ENABLED==='1';
  const callback=websub?new URL(process.env.YOUTUBE_WEBSUB_CALLBACK_ORIGIN||''):null;
  if(callback&&(callback.protocol!=='https:'||callback.username||callback.password||callback.pathname!=='/'||callback.search||callback.hash))throw new Error('Public HTTPS callback origin required');
  const master=process.env.YOUTUBE_WEBSUB_SECRET,apiKey=process.env.YOUTUBE_CATALOG_API_KEY;
  if((websub&&(!master||master.length<32))||!apiKey||!process.env.SUPABASE_SERVICE_ROLE_KEY||!process.env.SUPABASE_URL)throw new Error('Worker configuration missing');
  const db=require('@supabase/supabase-js').createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
  let stopping=false;process.once('SIGTERM',()=>{stopping=true;});process.once('SIGINT',()=>{stopping=true;});
  do {
    try {
      const updates=websub?await runOnce({db,apiKey,callbackOrigin:callback.origin,master,metric:recordMetric}):null;
      const backfill=await backfillOnce({db,apiKey,metric:recordMetric});
      console.info('[catalog-worker]',JSON.stringify({updates,backfill}));
    }
    catch {console.error('[catalog-worker] cycle failed; leased work will retry');if(!process.argv.includes('--loop'))process.exitCode=1;}
    if(!process.argv.includes('--loop')||stopping)break;
    await new Promise(resolve=>setTimeout(resolve,5000));
  }while(!stopping);
}
if(require.main===module)main().catch(()=>{console.error('Catalog worker configuration/startup failed');process.exitCode=1;});
module.exports={runOnce};
