'use strict';
const {CHANNEL,VIDEO}=require('./youtube-registry.cjs');
const {createVideoMetadataReader,ephemeralMap}=require('./approved-video-metadata.cjs');
const PLAYLIST=/^[\w-]{10,80}$/;
const FIELDS='kind,pageInfo(totalResults),nextPageToken,items(id,snippet(channelId,title,channelTitle,publishedAt,thumbnails(default,medium,high),liveBroadcastContent),status(privacyStatus,embeddable,madeForKids),contentDetails(duration),statistics(viewCount,likeCount))';
function deny(){throw Object.assign(Error('Approved content required'),{status:403});}
function list(rows,key){
  if(!Array.isArray(rows))throw Error('Missing policy');
  return new Set(rows.map(row=>row[key]));
}
function createApprovedBrowse({db,catalog,rpc,fetchOfficial,apiKey,store,verifyFresh}){
  const playlistOwners=ephemeralMap('until');
  async function readOfficial(ids){
      if(!await store.takeBudget('read'))throw Error('Read budget unavailable');
      const url=new URL('https://www.googleapis.com/youtube/v3/videos');
      url.search=new URLSearchParams({part:'snippet,status,contentDetails,statistics',id:ids.join(','),fields:FIELDS});
      const response=await fetchOfficial(url,{headers:{'X-Goog-Api-Key':apiKey},signal:AbortSignal.timeout(8000),redirect:'error'});
      const body=await response.json();
      if(!response.ok){
        if(body?.error?.errors?.some(e=>['quotaExceeded','dailyLimitExceeded'].includes(e.reason)))
          await store.finish('approved-video',require('node:crypto').randomUUID(),null,'read',true);
        throw Error('YouTube details unavailable');
      }
      return body;
  }
  const readFresh=createVideoMetadataReader({readOfficial,observe:async()=>{},unavailable:async()=>{}});
  const read=createVideoMetadataReader({readOfficial,
    observe:items=>rpc('catalog_observe_approved_metadata',{p_items:items}),
    unavailable:ids=>rpc('catalog_mark_metadata_unavailable',{p_ids:ids})
  });
  async function checkChannel(token,ids){
    if(!ids.length || ids.length>50 || ids.some(id=>!CHANNEL.test(id)))deny();
    const [active,block,allowed]=await Promise.all([
      rpc('child_get_device_state',{p_access_token:token}),
      rpc('child_channel_block_policy',{p_access_token:token}),
      db.rpc('child_get_allowed_channels',{p_access_token:token}).select('youtube_channel_id').in('youtube_channel_id',ids)
    ]);
    if(allowed.error || !Array.isArray(block?.channels))throw Error('Channel policy unavailable');
    const channels=list(allowed.data,'youtube_channel_id');
    if(active?.length!==1 || active[0].is_blocked!==false || ids.some(id=>!channels.has(id)||block.channels.includes(id)))deny();
  }
  async function eligible(token,ids,method){
    if(!ids.length)return new Set();
    return list(await rpc(method,{p_access_token:token,p_ids:ids}),'video_id');
  }
  function rememberPlaylist(id,owner){
    if(!PLAYLIST.test(id))return;
    if(playlistOwners.size>=1024)playlistOwners.delete(playlistOwners.keys().next().value);
    playlistOwners.set(id,{owner,until:Date.now()+300000});
  }
  async function browse(request,token){
    const {endpoint,params}=request;
    const ids=(params.get('id')||'').split(',').filter(Boolean);
    if(endpoint==='videos'){
      if(verifyFresh){
        const rows=(await readFresh(ids)).filter(Boolean);
        const policy=await verifyFresh({token},rows);
        return {stale:false,payload:{kind:'youtube#videoListResponse',items:rows.filter(r=>policy.get(r.id)==='allowed')}};
      }
      const [explicit,known]=await Promise.all(['catalog_child_candidate_ids','catalog_child_allowed_ids'].map(name=>eligible(token,ids,name)));
      const candidates=ids.filter(id=>explicit.has(id)||known.has(id));
      const rows=await read(candidates,{alreadyVerified:known});
      const current=await eligible(token,candidates,'catalog_child_allowed_ids');
      return {stale:false,payload:{kind:'youtube#videoListResponse',items:rows.filter(r=>r&&current.has(r.id))}};
    }
    const pid=params.get('playlistId')||'';
    const remembered=playlistOwners.get(pid);
    const uploads=/^UU(?:SH)?([\w-]{22})$/.exec(pid);
    const owner=remembered?.until>Date.now()?remembered.owner:uploads?'UC'+uploads[1]:null;
    const channels=endpoint==='channels'?ids:endpoint==='playlists'&&params.has('channelId')?[params.get('channelId')]:endpoint==='playlistItems'&&owner?[owner]:[];
    // YouTube filter combinations must not widen a selected channel.
    if(endpoint==='channels'&&(params.has('forHandle')||params.has('forUsername')) ||
       endpoint==='playlists'&&params.has('id'))deny();
    await checkChannel(token,channels);
    const result=await catalog.resolve(request);
    if(!result || result.stale || !Array.isArray(result.payload?.items))throw Error('Channel unavailable');
    let items=result.payload.items;
    if(endpoint==='channels')items=items.filter(row=>channels.includes(row.id));
    if(endpoint==='playlists'){
      items=items.filter(row=>row.snippet?.channelId===channels[0]);
      for(const row of items)rememberPlaylist(row.id,channels[0]);
    }
    if(endpoint==='playlistItems'){
      // An approved channel's playlist can contain other people's uploads.
      // Require provider owner evidence before expanding any track.
      items=items.filter(row=>row.snippet?.videoOwnerChannelId===owner && VIDEO.test(row.snippet?.resourceId?.videoId||''));
      const videoIds=[...new Set(items.map(row=>row.snippet.resourceId.videoId))];
      const transient=Boolean(verifyFresh && uploads);
      const verified=await (transient ? readFresh : read)(videoIds);
      const matching=new Set(verified.filter(row=>row?.snippet?.channelId===owner).map(row=>row.id));
      const allowed=transient ? new Set([...(await verifyFresh({token},verified.filter(Boolean)))].filter(([,d])=>d==='allowed').map(([id])=>id)) : await eligible(token,videoIds,'catalog_child_allowed_ids');
      items=items.filter(row=>matching.has(row.snippet.resourceId.videoId)&&allowed.has(row.snippet.resourceId.videoId));
    }
    await checkChannel(token,channels);
    return {stale:false,payload:{...result.payload,items}};
  }
  return {browse,readVideos:read,readFresh};
}
module.exports={createApprovedBrowse};
