'use strict'
// In-memory transport: exercise real CORS + registered handlers without binding a port.
const assert=require('node:assert/strict')
const fs=require('node:fs')
const filename=require.resolve('../../server/youtube-catalog.cjs')
const real=require('node:module').createRequire(filename)
const env={CORS_ORIGIN:'https://test.invalid',SUPABASE_URL:'https://test.invalid',SUPABASE_SERVICE_ROLE_KEY:'dummy',YOUTUBE_CATALOG_API_KEY:'dummy'}
const video='A'.repeat(11),channel='UC'+'a'.repeat(22),device='11111111-1111-1111-1111-111111111111',child='22222222-2222-2222-2222-222222222222'
let reads=0,checks=0,outage=false
const db={auth:{getUser:async token=>({data:token==='valid'?{user:{id:device}}:null})},rpc:async(name,args)=>{
 if(name==='catalog_take_budget')return {data:true}
 if(name==='child_get_device_state')return {data:args.p_access_token===child?[{is_blocked:false}]:[]}
 assert.equal(name,'catalog_check_verified_channel_videos')
 assert.equal(args.p_playback,true)
 assert.equal(args.p_items[0].channel_id,channel)
 assert.ok(args.p_token===child||args.p_parent===device&&args.p_device===device)
 checks++
 return outage?{error:true}:{data:[{video_id:video,decision:'allowed'}]}
}}
async function provider(url){
 assert.equal(url.hostname,'www.googleapis.com')
 reads++
 return {ok:true,json:async()=>({kind:"youtube#videoListResponse",pageInfo:{totalResults:1},items:[{id:video,snippet:{title:'sample',channelId:channel},contentDetails:{duration:'PT3M'},status:{privacyStatus:'public',embeddable:true}}]})}
}
let subscription='active'
const originalRpc=db.rpc
db.rpc=(name,args)=>name==='trial_access'?{abortSignal:async()=>subscription==='missing'?{error:true}:{data:{state:subscription,expires:'2026-01-08Z',server_now:'2026-01-01Z'}}}:originalRpc(name,args)
const mod={exports:{}}
new Function('module','require','process','fetch',fs.readFileSync(filename,'utf8'))(mod,n=>n==='@supabase/supabase-js'?{createClient:()=>db}:real(n),{env},provider)
const path='/api/youtube/playback-grant',origin='https://localhost'
const routes=new Map()
let middleware
const app={post:(p,f)=>routes.set(p,f),use:f=>{middleware=f},options:()=>{}}
const index=fs.readFileSync(real.resolve('./index.cjs'),'utf8')
const start=index.indexOf('function buildCorsOptions()'),end=index.indexOf("app.options('*'",start)
assert.ok(start>0&&end>start)
new Function('app','cors','process',index.slice(start,end))(app,real('cors'),{env})
mod.exports.registerYoutubeCatalog(app)
assert.ok(!routes.has(path))
env.YOUTUBE_CATALOG_ENABLED='1'
mod.exports.registerYoutubeCatalog(app)
assert.ok(routes.has(path))
function call(authorization,from=origin,method='POST'){
 return new Promise((resolve,reject)=>{
  const headers={origin:from,authorization,'access-control-request-method':'POST','access-control-request-headers':'authorization,content-type'}
  const req={method,path,headers,get:k=>headers[k.toLowerCase()],body:{video,device:authorization?.startsWith('Child ')?null:device}}
  const out={}
  const res={statusCode:200,setHeader(k,v){out[k.toLowerCase()]=v},getHeader(k){return out[k.toLowerCase()]},set(k,v){this.setHeader(k,v);return this},status(s){this.statusCode=s;return this},end(){resolve({status:this.statusCode,out})},sendStatus(s){this.status(s).end()},json(body){resolve({status:this.statusCode,out,body})}}
  middleware(req,res,err=>err?reject(err):routes.get(path)(req,res).catch(reject))
 })
}
;(async()=>{
 const pre=await call(null,origin,'OPTIONS')
 assert.equal(pre.status,204)
 assert.equal(pre.out['access-control-allow-origin'],origin)
 assert.match(pre.out['access-control-allow-headers'],/authorization/i)
 assert.equal((await call('Bearer valid','https://localhost.invalid')).status,403)
 for(const token of [null,'Bearer bad'])assert.equal((await call(token)).status,401)
 assert.equal((await call('Child '+device)).body.decision,'blocked')
 assert.equal(reads,0)
 for(const token of ['Bearer valid','Child '+child]){
  const r=await call(token)
  assert.equal(r.status,200)
  assert.equal(r.out['access-control-allow-origin'],origin)
  assert.equal(r.body.decision,'allowed')
 }
 subscription='expired'
 assert.equal((await call('Bearer valid')).body.decision,'blocked')
 subscription='missing'
 assert.equal((await call('Child '+child)).status,503)
 subscription='active'
 outage=true
 assert.equal((await call('Bearer valid')).status,503)
 assert.equal(checks,3)
 assert.equal(reads,3)
 console.log('PASS Render 194 enabled/disabled registration, Android preflight, rejected origin, auth, parent/child, fail closed on RPC outage')
})().catch(err=>{console.error(err);process.exitCode=1})
