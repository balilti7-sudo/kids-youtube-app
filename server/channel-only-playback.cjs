'use strict';
const UUID=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const VIDEO=/^[A-Za-z0-9_-]{11}$/;
const CHANNEL=/^UC[A-Za-z0-9_-]{22}$/;
const {durationSeconds}=require('./approved-video-metadata.cjs');
function sample(row) {
  const title=row?.snippet?.title, id=row?.id, ch=row?.snippet?.channelId;
  const seconds=durationSeconds(row?.contentDetails?.duration);
  if(!VIDEO.test(id||'')||!CHANNEL.test(ch||'')||typeof title!=='string'||title.length>500||
     seconds===null||row.status?.privacyStatus!=='public'||row.status?.embeddable!==true) return null;
  return {video_id:id,channel_id:ch,title,duration_seconds:seconds};
}
function createVerifiedPolicy(rpc) {
  return async (ctx,rows,playback=false)=>{
    const items=rows.map(sample).filter(Boolean);
    if (!items.length) return new Map();
    const out=await rpc('catalog_check_verified_channel_videos',{
      p_token:ctx.token??null,p_parent:ctx.parent??null,p_device:ctx.device??null,
      p_install:playback ? (ctx.install??null) : null,p_playback:playback,p_items:items,
    });
    if(!Array.isArray(out)||out.some(r=>!items.some(i=>i.video_id===r.video_id)||
      !['allowed','blocked','registration'].includes(r.decision)))throw Error('Missing playback policy');
    return new Map(out.map(r=>[r.video_id,r.decision]));
  };
}
function createPlaybackGrant({db,readFresh,verify,entitled}) {
  const limits=new Map();
  return async (req,res)=>{
    res.set('Cache-Control','private, no-store');
    const auth=/^(Child|Bearer) (\S+)$/.exec(String(req.headers.authorization||''));
    const body=req.body;
    if(!auth||auth[2].length>4096)return res.status(401).json({error:'Authentication required'});
    if(!body || typeof body!=='object' || Array.isArray(body) ||
       Object.keys(body).some(k=>!['video','device','install'].includes(k)) ||
       typeof body.video!=='string' || !VIDEO.test(body.video) || (body.install!=null && (typeof body.install!=='string'||!/^[a-f0-9]{64}$/.test(body.install))))
      return res.status(400).json({error:'Invalid playback request'});
    const child=auth[1]==='Child';
    if(child ? (!UUID.test(auth[2])||body.device!=null) : (typeof body.device!=='string'||!UUID.test(body.device)))
      return res.status(400).json({error:'Invalid playback scope'});
    try {
      let ctx={token:child?auth[2]:null,install:body.install??null};
      if(child){
        // Maintain existing preflight to avoid unbounded YouTube traffic on bad child tokens.
        const {data,error}=await db.rpc('child_get_device_state',{p_access_token:ctx.token});
        if(error)throw Error('Device unavailable');
        if(!Array.isArray(data)||data.length!==1||data[0].is_blocked!==false) return res.json({decision:'blocked'});
      } else {
        const {data,error}=await db.auth.getUser(auth[2]);
        if(error||!UUID.test(data?.user?.id||''))return res.status(401).json({error:'Authentication required'});
        ctx={...ctx,parent:data.user.id,device:body.device};
      }
      const key=child?'device:'+ctx.token:'parent:'+ctx.parent;
      const minute=Math.floor(Date.now()/60000);
      let cap=limits.get(key);
      if(!cap||cap.minute!==minute){
        if(limits.size>=4096&&!limits.has(key)) limits.delete(limits.keys().next().value);
        limits.set(key,cap={minute,count:0});
      }
      if(++cap.count>90)return res.status(429).json({error:'Please retry shortly'});
      if(!await entitled(ctx,auth[2]))return res.json({decision:'blocked'});
      const rows=await readFresh([body.video], {force:true});
      // Provider identity and current profile policy are rechecked together for every grant.
      const decisions=await verify(ctx,rows,true);
      return res.json({decision:decisions.get(body.video)||'blocked'});
    } catch {return res.status(503).json({error:'Playback grant unavailable'});}
  };
}
module.exports={createVerifiedPolicy,createPlaybackGrant};
