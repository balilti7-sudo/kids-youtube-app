'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {legacyPlayback} = require('./legacy-playback.cjs')
const {createPlaybackGrant} = require('./channel-only-playback.cjs')
const source = require('node:fs').readFileSync(require.resolve('./index.cjs'),'utf8')

test('all legacy video routes verify before handler; opaque client URL forwarding disabled',()=>{
  for (const route of ['/api/stream/:videoId','/api/stream/:videoId/status','/api/media/:videoId','/api/youtube/resolve/:videoId']) {
    assert.ok(source.includes("app.get('"+route+"', requirePlayback, "))
  }
  assert.ok(source.includes("app.post('/api/stream/:videoId/client-ready', requirePlayback, (_req, res) => res.sendStatus(403))"))
  assert.ok(source.includes("app.post('/api/youtube/innertube-proxy', requireBridgeApiSecret, (_req, res) => res.sendStatus(403))"))
  for (const route of ['/api/stream/config','/api/youtube/search']) assert.ok(!source.includes("app.get('"+route+"', requirePlayback"))
  assert.ok(!source.includes("setHeader('Access-Control-Allow-Origin', '*')"))
})
test('real grant required for every cache hit, including child, expiry, registration and outage',async()=>{
  const uid='11111111-1111-1111-1111-111111111111',videoId='z'.repeat(11)
  let calls=0,hits=0,policy='allowed',error=false
  const db={
    auth:{getUser:async token=>({data:{user:token==='good'?{id:uid}:null}})},
    rpc:async(name,args)=>({data:[{is_blocked:args.p_access_token!==uid}]})
  }
  const check=legacyPlayback(createPlaybackGrant({db,entitled:async()=>true,
    readFresh:async(ids,options)=>{
      assert.deepEqual(ids,[videoId]);assert.equal(options.force,true);calls++
      if(error)throw Error('offline')
      return [{id:videoId}]
    },
    verify:async(ctx,rows,playback)=>{
      assert.equal(playback,true)
      assert.ok(ctx.token===uid||ctx.device===uid&&ctx.parent===uid)
      return new Map([[rows[0].id,policy]])
    }
  }))
  const parent={authorization:'Bearer good','x-safetube-device':uid}
  const child={authorization:'Child '+uid}
  async function run(headers,fn=check){
    const req={params:{videoId},headers,query:{allowed:true,device:uid},body:{decision:'allowed'}}
    const res={set(k,v){assert.equal(v,'private, no-store')},sendStatus:s=>s}
    return fn(req,res,()=>{hits++;return 200})
  }
  assert.equal(await run({}),401)
  assert.equal(await run(parent,legacyPlayback()),503)
  assert.equal(await run({...parent,authorization:'Bearer bad'}),401)
  assert.equal(await run({authorization:'Bearer good'}),400)
  assert.equal(calls,0)
  assert.equal(await run(parent),200)
  assert.equal(await run(child),200)
  policy='blocked'
  assert.equal(await run(parent),403)
  policy='registration'
  assert.equal(await run(child),403)
  error=true
  assert.equal(await run(parent),503)
  assert.equal(calls,5)
  assert.equal(hits,2)
})
