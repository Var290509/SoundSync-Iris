const assert=require('node:assert/strict'),crypto=require('crypto')
const {AudioHost}=require('../windows/src/audio-host'),{AudioClient}=require('../windows/src/audio-client'),{Session}=require('../windows/src/secure')
const sleep=n=>new Promise(r=>setTimeout(r,n))
async function wait(test,name,n=2000){for(let i=0;i<n/25;i++){if(test()){console.log('PASS',name);return}await sleep(25)}throw Error(name)}
async function main(){
 const a=new Session(),b=new Session(),pin=crypto.randomBytes(12).toString('hex')
 a.pair(b.pub,pin);b.pair(a.pub,pin,true)
 const record=a.seal('Iris'),broken=Buffer.from(record);broken[16]^=7
 assert.throws(()=>b.open(broken));assert.equal(b.open(record).toString(),'Iris');assert.throws(()=>b.open(record));console.log('PASS authentication, tamper and replay rejection')
 const h=new AudioHost({enginePath:'none',webPlayerPath:'windows/web-player/index.html'}),c=new AudioClient({enginePath:'none'})
 const http=require('http'),dgram=require('dgram')
 const listen=http.Server.prototype.listen,bind=dgram.Socket.prototype.bind
 http.Server.prototype.listen=function(port,host,...args){return listen.call(this,port,'127.0.0.1',...args)}
 dgram.Socket.prototype.bind=function(port,host,...args){return bind.call(this,port,'127.0.0.1',...args)}
 h.wsPort=49852;h.udpAudioPort=49851;h._startDiscovery=h._startCapture=()=>{}
 let count=0,errors=[]
 c._spawnPlay=()=>c.playProc={stdin:{write:b=>{if(b.some(x=>x))count++}},kill(){}}
 c.on('error',e=>{errors.push(e);console.log('event',e)})
 await h.start({roomPin:pin,approval:true})
 const opts={url:'127.0.0.1:49852',pin,deviceName:'Test',identity:'test-device'}
 await c.connect({...opts,pin:'wrong-key'})
 await wait(()=>errors.length&&!c.connecting,'incorrect PIN')
 await c.connect(opts)
 await wait(()=>h.getState().clients.some(x=>x.pending),'approval required')
 const id=h.getState().clients[0].id
 h.manage(id,'trust')
 await wait(()=>c.connected,'join')
 const audio=Int16Array.from({length:480},(_,i)=>Math.round(Math.cos(i/10)*2048))
 const timer=setInterval(()=>h._process5msChunk(audio,null),5)
 await wait(()=>count>10&&c.transport==='udp','encrypted UDP streaming')
 c.setPlaybackOptions({targetBufferMs:200,syncOffsetMs:-50,adaptive:false})
 assert.equal(c.target(),150);h.manage(id,'delay',15)
 await wait(()=>c.target()===165,'buffer and signed offsets')
 for(const qualityId of ['adpcm_48k_stereo','adpcm_24k_mono','opus','pcm_48k_stereo']){
  h.updateSettings({qualityId});const from=count;await wait(()=>count>from+8,qualityId)
 }
 h.udpSocket.send=()=>{}
 await wait(()=>c.transport==='ws','UDP loss → WebSocket fallback',4800)
 const old=count;await wait(()=>count>old+8,'WebSocket audio')
 h.clients.get(id).ws.terminate()
 await wait(()=>c.connected&&c.clientId!==id,'reconnect and trusted listener',4400)
 h.updateSettings({roomPin:'new-test-only'})
 await wait(()=>!c.connected&&!c.connecting,'immediate PIN rotation')
 clearInterval(timer);await c.disconnect();await h.stop()
}
main().then(()=>process.exit(0)).catch(e=>{console.error(e);process.exit(1)})
