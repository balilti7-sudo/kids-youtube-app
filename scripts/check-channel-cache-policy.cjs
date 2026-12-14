'use strict';
const assert=require('node:assert/strict');
const {canonicalRequest,createCatalog}=require('../server/youtube-catalog.cjs');
const {createApprovedBrowse}=require('../server/approved-channel-browse.cjs');
async function run(){
  let time=0,calls=0,blocked=false;
  const id='UC'+'a'.repeat(22), store={claim:async()=>({acquired:true}),takeBudget:async()=>true,finish:async()=>{}};
  const catalog=createCatalog({store,now:()=>time,fetchUpstream:async()=>{
    calls++;
    return {ok:true,status:200,payload:{items:[{id}]}};
  }});
  const db={rpc:()=>({select:()=>({in:()=>({data:[{youtube_channel_id:id}]})})})};
  const rpc=async name=>name==='child_get_device_state'?[{is_blocked:false}]:{channels:blocked?[id]:[]};
  const {browse,readVideos}=createApprovedBrowse({db,rpc,store,catalog,apiKey:'fixture',fetchOfficial:async(url,opts)=>{
    assert(!url.searchParams.has('key'));
    assert.equal(opts.headers['X-Goog-Api-Key'],'fixture');
    assert.equal(opts.redirect,'error');
    return {ok:false,json:async()=>({})};
  }});
  const req=canonicalRequest('channels',{part:'snippet',id});
  for(time=0;time<300000;time+=60000)assert.equal((await browse(req,'test')).payload.items[0].id,id);
  console.log('five reads:',calls,'provider requests');
  assert.equal(calls,1);
  time=280000;blocked=true;
  await assert.rejects(browse(req,'test'),e=>e.status===403);
  blocked=false;time=300000;
  await browse(req,'test');assert.equal(calls,2);
  await assert.rejects(readVideos(['abcdefghijk']),/YouTube details unavailable/);
  console.log('PASS expiry, block, header, provider failure');
}
run().catch(e=>{console.error(e.message);process.exitCode=1});
