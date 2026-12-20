'use strict';
const {createSearchQueue} = require('./search-queue.cjs');
const {VIDEO, CHANNEL} = require('./youtube-registry.cjs');

// Drop expired provider data even when a warm process receives no more requests.
function ephemeralMap(expiryField,now=Date.now) {
  const values=new Map();
  let cleanup;
  return {
    get size(){return values.size;},
    keys:()=>values.keys(),
    get:key=>values.get(key),
    delete:key=>values.delete(key),
    set(key,item){
      values.set(key,item);
      if(!cleanup) {
        cleanup=setInterval(()=>{
          for(const [id,value] of values)if(value[expiryField]<=now())values.delete(id);
          if(!values.size){clearInterval(cleanup);cleanup=null;}
        },60000);
        cleanup.unref();
      }
    },
  };
}

// Only callers which have already established scope may enqueue. An observation
// is metadata; each caller rechecks its own profile before returning any result.
function createVideoMetadataReader({readOfficial, observe, unavailable, now=Date.now}) {
  const pending = new Map(), cached = ephemeralMap('until',now), waiting = new Map();
  const schedule = createSearchQueue({concurrency:4,maxQueued:12,waitMs:5000});
  let timer;
  function flush() {
    timer = null;
    const entries = Array.from(waiting);
    waiting.clear();
    for(let i=0;i<entries.length;i+=50){
      const batch = entries.slice(i,i+50);
      schedule(async()=>{
        const ids=batch.map(([id])=>id);
        const page=await readOfficial(ids);
        if(page?.kind!=='youtube#videoListResponse' || !Array.isArray(page.items) ||
           page.nextPageToken || page.pageInfo?.totalResults!==page.items.length)
          throw Error('Incomplete video metadata response');
        const found=new Map(), samples=[];
        for(const row of page.items){
          if(!ids.includes(row.id)||found.has(row.id)||!row.status?.privacyStatus)
            throw Error('Invalid video metadata response');
          let usable=false;
          if(row.status.privacyStatus==='public' && row.status.embeddable===true){
            const duration=durationSeconds(row.contentDetails?.duration);
            if(!CHANNEL.test(row.snippet?.channelId||'') || typeof row.snippet?.title!=='string' || duration===null)
              throw Error('Incomplete public metadata');
            samples.push({video_id:row.id,channel_id:row.snippet.channelId,title:row.snippet.title,duration_seconds:duration});
            usable=true;
          } else if(row.status.privacyStatus==='public' && row.status.embeddable!==false){
            throw Error('Missing embeddable status');
          }
          found.set(row.id,usable?row:null);
        }
        const missing=ids.filter(id=>!found.get(id));
        if(missing.length) await unavailable(missing);
        if(samples.length) await observe(samples);
        for(const [id,p] of batch){
          const value=found.get(id)||null;
          if(cached.size>=1000)cached.delete(cached.keys().next().value);
          cached.set(id,{value,until:now()+30000});
          p.resolve(value);
        }
      }).catch(e=>{ for(const [,p] of batch)p.reject(e); })
        .finally(()=>{for(const [id] of batch)pending.delete(id)});
    }
  }
  function one(id){
    if(!VIDEO.test(id))throw Error('Invalid video ID');
    const hit=cached.get(id);
    if(hit?.until>now())return hit.value;
    if(pending.has(id))return pending.get(id);
    const promise=new Promise((resolve,reject)=>waiting.set(id,{resolve,reject}));
    pending.set(id,promise);
    if(!timer)timer=setTimeout(flush,4);
    return promise;
  }
  return async (ids,{force=false,alreadyVerified}={})=>{
    if(ids.some(id=>!VIDEO.test(id)))throw Error('Invalid video ID');
    if(force)for(const id of ids)cached.delete(id);
    const fresh=new Set(ids.filter(id=>!pending.has(id) && !(cached.get(id)?.until>now())));
    if(fresh.size+pending.size>800)throw Error('Metadata busy');
    // A current scoped grant already requires fresh metadata in PostgreSQL.
    // Only skip duplicate observations on cache hits, never on a new API read.
    const recent=[...new Set(ids)].filter(id=>!alreadyVerified?.has(id))
      .map(id=>cached.get(id)).filter(hit=>hit?.until>now() && hit.value).map(hit=>hit.value);
    const rows=await Promise.all(ids.map(one));
    // An approval may have been granted since a parent viewed this candidate.
    for(let i=0;i<recent.length;i+=50){
      await observe(recent.slice(i,i+50).map(row=>({video_id:row.id,channel_id:row.snippet.channelId,
        title:row.snippet.title,duration_seconds:durationSeconds(row.contentDetails.duration)})));
    }
    return rows;
  };
}
function durationSeconds(value){
  const m=/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value||'');
  if(!m || !m.slice(1).some(Boolean))return null;
  const n=Math.floor(Number(m[1]||0)*86400+Number(m[2]||0)*3600+Number(m[3]||0)*60+Number(m[4]||0));
  return Number.isSafeInteger(n) && n<=2147483647 ? n:null;
}
module.exports={createVideoMetadataReader,ephemeralMap,durationSeconds};
