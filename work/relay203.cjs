const assert=require('node:assert/strict'),cp=require('node:child_process'),EventEmitter=require('node:events'),fs=require('node:fs'),path=require('node:path')
let mode='ok',attempts=[],calls=[]
const target='https://test-route.trycloudflare.com/health'
global.fetch=async url=>{
  calls.push(url)
  if(![target,'https://test.lhr.life/health'].includes(url))throw Error('Unexpected network call')
  return Response.json({ok:true,app:'SoundSync',roomId:mode==='wrong'?'other':'r1'})
}
cp.spawn=(file,args)=>{
  attempts.push(file)
  const p=new EventEmitter()
  p.stderr=new EventEmitter();p.stdout=new EventEmitter()
  p.kill=()=>{p.killed=true}
  process.nextTick(()=>{
    if(mode==='offline')p.emit('exit',1)
    else if(file.endsWith('ssh.exe')){
      assert(args.includes('nokey@localhost.run'))
      p.stdout.emit('data',Buffer.from('https://test.lhr.life\r\n'))
    }else{
      p.stderr.emit('data',Buffer.from('Registered tunnel con'))
      p.stderr.emit('data',Buffer.from('nection\nhttps://test-route.tryclou'))
      p.stderr.emit('data',Buffer.from('dflare.com |'))
    }
  })
  return p
}
const realTimeout=global.setTimeout
global.setTimeout=(fn,ms,...a)=>realTimeout(fn,ms===4500||ms===500?10:ms,...a)
const {TunnelManager}=require('../windows/src/tunnel')
const t=new TunnelManager(path.resolve('work/tunnel-test'))
async function main(){
 assert.equal((await t.start(48102,'r1')).verified,true)
 assert.deepEqual(calls,[target]);assert.match(attempts[0],/native[\\/]cloudflared\.exe$/)
 console.log('PASS local helper, no release lookup, split logs, confirmed room')
 mode='wrong'
 assert.equal((await t.start(48102,'r1')).verified,false)
 const p=t.proc;t.stop();assert(p.killed);assert.equal(t.publicUrl,null)
 console.log('PASS wrong room unverified, cancellation clears links')
 const pending=t.start(48102,'r1');t.stop();assert.equal(await pending,null);assert.equal(t.status,'idle')
 mode='ok'
 if(fs.existsSync(path.join(process.env.SystemRoot,'System32/OpenSSH/ssh.exe'))){
   const alt=await t.start(48102,'r1','lhr')
   assert.equal(alt.publicUrl,'https://test.lhr.life');assert.equal(alt.verified,true)
   console.log('PASS alternative route (simulated)')
 }
 mode='offline';await assert.rejects(t.start(48102,'r1'),/Local sharing/)
 assert.equal(t.status,'error');assert.equal(t.publicUrl,null)
 console.log('PASS unavailable providers leave local sharing accessible')
}
main().finally(()=>t.stop()).catch(e=>{console.error(e);process.exitCode=1})
