'use strict'
const assert = require('node:assert/strict')
const { createCatalog, canonicalRequest, resolveCatalogMetadata } = require('../server/youtube-catalog.cjs')
const { createPublisherObserver } = require('../server/youtube-catalog.cjs')

async function main() {
  const id = 'a'.repeat(11), second = 'b'.repeat(11), channelId = 'UC'+'a'.repeat(22)
  const request = canonicalRequest('videos',{id:id+','+second,part:'snippet,contentDetails'})
  const video = id => ({id,snippet:{channelId,title:'Song'},status:{privacyStatus:'public'}})
  const payload = {items:[video(second),video(id)]}
  let fetched = 0, claims = 0, upstream = true
  const store = {
    claim:async()=>{claims++;return upstream ? {acquired:true} : {acquired:false,payload,refreshedAt:new Date().toISOString()}},
    takeBudget:async()=>true, finish:async()=>{},
  }
  const makeCatalog = () => createCatalog({store,registry:{
    lookup:async()=>null,remember:async()=>{throw Error('registry write failed')},
  },fetchUpstream:async()=>{fetched++;return {ok:true,payload}}})
  let succeed = false
  const calls = []
  const observe = createPublisherObserver({rpc:async(name,args)=>{
    assert.equal(name,'parent_content_observe_publishers')
    calls.push(args.p_items)
    return {data:succeed,error:null}
  }})
  const read = catalog => resolveCatalogMetadata(catalog,request,true,observe)
  const catalog=makeCatalog()
  await assert.rejects(read(catalog),/Publisher verification/)
  succeed=true
  assert.deepEqual((await read(catalog)).payload,payload)
  assert.equal(claims,1);assert.equal(fetched,1)
  upstream=false
  assert.deepEqual((await read(makeCatalog())).payload,payload)
  assert.equal(claims,2);assert.equal(fetched,1)
  assert.deepEqual(calls,Array.from({length:3},()=>[{id:second,channelId},{id,channelId}]))
  const resolved=(items,stale=false)=>({resolve:async()=>({payload:{items},stale})})
  for (const invalid of [[video('c'.repeat(11))],[video(id),video(id)],
    [{...video(id),status:{privacyStatus:'private'}}],[{...video(id),status:undefined}],
    [{...video(id),snippet:{channelId:'invalid'}}], [{...video(id),snippet:{channelId:[channelId]}}]]) {
    await assert.rejects(read(resolved(invalid)),/metadata/)
  }
  await read(resolved(payload.items,true));await read(resolved([]))
  await resolveCatalogMetadata(resolved(payload.items),request,false,observe)
  await resolveCatalogMetadata(resolved(payload.items),canonicalRequest('videos',{id,part:'statistics'}),true,observe)
  assert.equal(calls.length,3)
  // Omitted IDs are not evidence. Return only provider-confirmed rows.
  await read(resolved([video(id)]));assert.deepEqual(calls.at(-1),[{id,channelId}])
  console.log('PASS provider metadata, memory/shared cache proof + retry after failure; no stale/private/unrequested/duplicate/omitted-ID proof')
}
main().catch(error=>{console.error(error);process.exitCode=1})
