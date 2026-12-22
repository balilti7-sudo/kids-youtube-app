const test=require('node:test'), assert=require('node:assert/strict')
const source=require('fs').readFileSync(__dirname+'/index.cjs','utf8')
const middleware=source.slice(source.indexOf('function buildCorsOptions()'),source.indexOf('app.use(express.json('))
test('Android prewarm, protected API and exact CORS allowlist',async t=>{
 const old=process.env.MEDIA_BRIDGE_API_SECRET
 process.env.MEDIA_BRIDGE_API_SECRET='fixture-194'
 t.after(()=>{if(old===undefined)delete process.env.MEDIA_BRIDGE_API_SECRET;else process.env.MEDIA_BRIDGE_API_SECRET=old})
 for(const raw of ['https://example.test','*','']){
 const app=require('express')()
 require('vm').runInNewContext(middleware,{app,cors:require('cors'),process:{env:{CORS_ORIGIN:raw}}})
 app.get('/health',(req,res)=>res.sendStatus(200))
 app.post('/api/diagnostics',require('./bridge-auth.cjs').requireBridgeApiSecret,(req,res)=>res.sendStatus(200))
 const srv=app.listen(0,'127.0.0.1')
 t.after(()=>srv.close())
 await require('events').once(srv,'listening')
 const call=(origin,method='GET',headers={})=>fetch('http://127.0.0.1:'+srv.address().port+(method==='GET'?'/health':'/api/diagnostics'),{method,headers:{origin,...headers}})
 const android='https://localhost'
 const health=await call(android)
 assert.equal(health.status,200)
 assert.equal(health.headers.get('access-control-allow-origin'),android)
 assert.equal((await call(android,'OPTIONS',{'access-control-request-method':'POST','access-control-request-headers':'authorization'})).status,204)
 assert.equal((await call(android,'POST')).status,401)
 assert.equal((await call(android,'POST',{authorization:'Bearer fixture-194'})).status,200)
 for(const bad of ['http://localhost','https://localhost:9000','https://localhost.evil','null'])assert.equal((await call(bad)).status,403)
 assert.equal((await call('https://example.test')).status,raw.startsWith('https:')?200:403)
 }
})
