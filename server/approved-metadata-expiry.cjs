'use strict';
const {VIDEO}=require('./youtube-registry.cjs');

// The claim is restricted by SQL to current explicit approval references. The
// scheduler never returns the claimed rows to a device or changes an approval.
async function maintainApprovedMetadata(rpc, readVideos) {
  const count=await rpc('catalog_expire_approved_metadata',{});
  if(!Number.isInteger(count)||count<0||count>500)throw Error('Invalid metadata expiry count');
  const due=await rpc('catalog_claim_due_approved_metadata',{});
  if(!Array.isArray(due)||due.length>50||due.some(row=>!VIDEO.test(row?.video_id||'')))throw Error('Invalid maintenance claim');
  if(due.length)await readVideos(due.map(row=>row.video_id),{force:true});
  console.info('[approved-metadata-maintenance]',JSON.stringify({expired:count,fullPage:count===500,checked:due.length}));
  return {expired:count,checked:due.length};
}
function scheduleApprovedMaintenance(rpc,readVideos) {
  let running=false,last=0;
  function tick(){
    if(running || Date.now()-last<3600000)return;
    running=true;last=Date.now();
    maintainApprovedMetadata(rpc,readVideos).catch(()=>console.warn('[approved-metadata-maintenance] failed'))
      .finally(()=>{running=false;});
  }
  const timer=setInterval(tick,3600000);
  timer.unref();
  return tick;
}
if(require.main===module) {
  const {createClient}=require('@supabase/supabase-js');
  const apiKey=process.env.YOUTUBE_CATALOG_API_KEY;
  if(!apiKey)throw Error('YouTube key required');
  const db=createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
  const rpc=async(name,args)=>{
    const {data,error}=await db.rpc(name,args);
    if(error)throw Error('Metadata RPC failed');
    return data;
  };
  const store=require('./youtube-on-demand.cjs').onDemandStore(rpc);
  const {readVideos}=require('./approved-channel-browse.cjs').createApprovedBrowse({db,rpc,store,apiKey,fetchOfficial:fetch});
  maintainApprovedMetadata(rpc,readVideos).catch(()=>{console.error('[approved-metadata-maintenance] failed');process.exitCode=1;});
}
module.exports={maintainApprovedMetadata,scheduleApprovedMaintenance};
