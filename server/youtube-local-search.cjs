'use strict';
const {createHash,createHmac,timingSafeEqual}=require('node:crypto');
const {CHANNEL}=require('./youtube-registry.cjs');
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const routes=new Set(['local-videos','local-channels','external-channels']);
function reject(status,message){throw Object.assign(new Error(message),{status});}
function validate(route,body){
  const video=route==='local-videos';
  const fields=video?['q','pageToken','channelId','deviceId']:['q','pageToken'];
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!fields.includes(k)||typeof body[k]!=='string'))
    reject(400,'Invalid search parameters');
  const q=body.q?.trim().replace(/\s+/g,' ');
  if(!q||q.length>200||('deviceId' in body&&!UUID.test(body.deviceId))||('channelId' in body&&!CHANNEL.test(body.channelId)))
    reject(400,'Invalid search parameters');
  return {...body,q};
}
function cursors(secret,scope){
  const sign=body=>createHmac('sha256',secret).update(JSON.stringify(scope)).update('.').update(body).digest('base64url');
  return {
    encode(state){const body=Buffer.from(JSON.stringify(state)).toString('base64url');return body+'.'+sign(body);},
    decode(token){
      if(token===undefined)return {after:'',seen:[],expires:Date.now()+3600000};
      if(token.length>8192||!/^[-\w]+\.[-\w]{43}$/.test(token))reject(400,'Invalid page token');
      const [body,mac]=token.split('.');
      if(!timingSafeEqual(Buffer.from(mac),Buffer.from(sign(body))))reject(400,'Invalid page token');
      const state=JSON.parse(Buffer.from(body,'base64url'));
      if(state.expires<Date.now())reject(400,'Expired page token');
      return state;
    }
  };
}
async function search({route,body,identity,credential,db,catalog,canonicalRequest,secret,metric=()=>{}}){
  const {q,channelId,deviceId,pageToken}=validate(route,body);
  const child=credential.startsWith('Child ');
  if(child&&route!=='local-videos')reject(403,'Parent authentication required');
  const token=child?credential.slice(6):null;
  if(child&&!UUID.test(token))reject(401,'Invalid child credential');
  const rpc=async(name,args)=>{
    const r=await db.rpc(name,args);
    if(r.error)throw new Error('Catalog storage unavailable');
    return r.data;
  };
  let device=null;
  if(route==='local-videos'){
    device=await rpc('catalog_search_device',{p_parent:identity.userId||null,p_token:token,p_device:deviceId||null});
    if(!device)reject(403,'Active profile required');
  }
  const cursor=cursors(secret,[route,q,channelId||null,device,createHash('sha256').update(credential).digest('hex')]);
  const state=cursor.decode(pageToken);
  if(route==='external-channels'){
    const args={part:'snippet',type:'channel',q,maxResults:'15'};
    if(state.after)args.pageToken=state.after;
    const request=canonicalRequest('search',args);
    const result=await catalog.resolve({...request,skipDirectory:true});
    if(!result)reject(503,'Channel search unavailable');
    const {nextPageToken,...payload}=result.payload;
    if(typeof nextPageToken==='string'&&nextPageToken.length<=600&&nextPageToken&&state.seen.length<100){
      const digest=createHash('sha256').update(nextPageToken).digest('base64url').slice(0,16);
      if(!state.seen.includes(digest))payload.nextPageToken=cursor.encode({...state,after:nextPageToken,seen:[...state.seen,digest]});
    }
    return payload;
  }
  metric('local_search');
  const rows=route==='local-videos'?await rpc('catalog_local_videos',{p_parent:identity.userId||null,p_token:token,p_device:device,p_channel:channelId||null,p_q:q,p_after:state.after}):
    await rpc('catalog_local_channels',{p_q:q,p_after:state.after});
  if(!rows)reject(403,'Profile or channel unavailable');
  const items=rows.slice(0,25);
  const payload={kind:'youtube#searchListResponse',partial:true,items};
  if(rows.length>25){
    const id=items.at(-1).id;
    payload.nextPageToken=cursor.encode({...state,after:id.videoId||id.channelId});
  }
  return payload;
}
module.exports={search,routes,cursors,validate};
