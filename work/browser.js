import {p256} from '@noble/curves/nist.js'
import {gcm} from '@noble/ciphers/aes.js'
import {hmac} from '@noble/hashes/hmac.js'
import {sha256} from '@noble/hashes/sha2.js'
import {concatBytes,utf8ToBytes as utf} from '@noble/hashes/utils.js'
let micSending=false,micProc,micStream,micSeq,micStart,micState
let audioCtx,ws,seal,gain,next=0,offset=0,seq=-1,cal=0,settings={},timer,retry,attempt=0
let state={},hostGain=1,hostMute=false
const notify=()=>window.irisUpdate({client:{...state,micSending}})
const send=m=>{if(ws?.readyState===1&&seal)ws.send(seal(utf(JSON.stringify(m))))}
function setGain(){if(gain)gain.gain.setTargetAtTime(state.muted||hostMute?0:settings.volume*hostGain,audioCtx.currentTime,.012)}
function pair(peer){
 const sk=p256.utils.randomPrivateKey(),pub=btoa(String.fromCharCode(...p256.getPublicKey(sk,false)))
 const secret=p256.getSharedSecret(sk,Uint8Array.from(atob(peer),c=>c.charCodeAt(0))).slice(1)
 const key=hmac(sha256,utf(settings.pin.trim()),concatBytes(secret,utf(['Iris/2',peer,pub].join('|'))))
 const tx=hmac(sha256,key,utf('listener')),rx=hmac(sha256,key,utf('host'))
 let count=0,high=0
 seal=plain=>{
  const iv=new Uint8Array(12);new DataView(iv.buffer).setUint32(8,++count)
  return concatBytes(iv,gcm(tx,iv).encrypt(plain))
 }
 ws.send(JSON.stringify({pub}))
 send({type:'HELLO',identity:settings.identity,platform:'web',name:settings.deviceName||'Browser',preferTransport:'ws'})
 return data=>{
  const id=new DataView(data).getUint32(8)
  if(id<=high)throw Error('Stale frame')
  const bytes=new Uint8Array(data)
  const out=gcm(rx,bytes.slice(0,12)).decrypt(bytes.slice(12))
  high=id;return out
 }
}
function play(bytes){
 const view=new DataView(bytes.buffer,bytes.byteOffset)
 const p=decodePacket(bytes.buffer);if(!p||!state.connected)return
 const id=view.getUint32(8,true)
 if(seq>=0&&id>seq+1&&!hostMute)state.packetsLost+=id-seq-1
 seq=id;state.packetsReceived++;state.codecLabel=(p.codec===1?'PCM':'ADPCM')+' '+p.sampleRate/1000+' kHz'
 const b=audioCtx.createBuffer(p.channels,p.frameCount,p.sampleRate)
 let peak=0
 for(let c=0;c<p.channels;c++){
  const ch=b.getChannelData(c)
  for(let i=0;i<p.frameCount;i++){ch[i]=p.pcm[i*p.channels+c]/32768;peak=Math.max(peak,Math.abs(ch[i]))}
 }
 const now=audioCtx.currentTime
 const target=state.effectiveMs=Math.max(5,settings.targetBufferMs+settings.syncOffsetMs+cal+(settings.adaptive?Math.min(100,state.rttMs/2):0))
 const desired=now+Math.max(.006,Math.min(.8,(view.getUint32(12,true)+target-Date.now()-offset)/1000))
 if(next<now+.002||Math.abs(next-desired)>.045)next=desired
 const n=audioCtx.createBufferSource();n.buffer=b;n.connect(gain)
 n.playbackRate.value=1+Math.max(-.004,Math.min(.004,(next-desired)*.25))
 n.start(next);next+=b.duration/n.playbackRate.value
 if(state.packetsReceived%5===0)window.irisUpdate({meter:{peak}})
}
function stop(){
 clearTimeout(retry);clearInterval(timer);stopMic();seal=null
 const old=ws;ws=null;old?.close();gain?.disconnect();next=0;seq=-1;cal=0
 state={};notify()
}
function connect(){
 stop()
 state={connecting:true,packetsLost:0,packetsReceived:0,rttMs:0,transport:'WebSocket'}
 gain=audioCtx.createGain();gain.connect(audioCtx.destination);hostGain=1;hostMute=false;setGain()
 const addr=location.port==='48103'?location.hostname+':48102':location.host
 const socket=ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+addr)
 socket.binaryType='arraybuffer';let open,deadline=Date.now()+12000
 notify()
 socket.onmessage=e=>{
  if(ws!==socket)return
  try{
   if(!open){open=pair(JSON.parse(e.data).pub);return}
   const plain=open(e.data)
   if(plain[0]!==123){play(plain);return}
   const m=JSON.parse(new TextDecoder().decode(plain))
   if(m.type==='WELCOME'){
     state.connected=true;attempt=0;state.connecting=false;state.roomName=m.roomName;state.errorMessage=null
     offset=m.hostClockMs-Date.now();send({type:'PING',t0:Date.now()})
   }
   if(m.type==='WAIT'){state.errorMessage='Waiting for host approval';deadline=Date.now()+60000}
   if(m.type==='PONG'){state.rttMs=Date.now()-m.t0;offset=m.t1+state.rttMs/2-Date.now();deadline=Date.now()+10000}
   if(m.type==='SET_GAIN'){hostMute=m.muted;hostGain=m.gain;setGain();seq=-1}
   if(m.type==='CALIBRATE')cal=m.ms
   if(m.type==='KICKED'){stop();window.irisUpdate({error:'Disconnected by host'});return}
   notify()
  }catch{stop();window.irisUpdate({error:'Check room PIN and host version'})}
 }
 timer=setInterval(()=>{if(state.connected)send({type:'PING',t0:Date.now(),lastRttMs:state.rttMs});if(Date.now()>deadline)socket.close()},1500)
 socket.onclose=e=>{
   if(socket!==ws)return
   stop()
   if(e.code===4001){window.irisUpdate({error:'PIN rejected or retry limit reached'});return}
   state={connecting:true,errorMessage:'Reconnecting…'};notify()
   retry=setTimeout(connect,Math.min(15000,1000*2**attempt++))
 }
}
window.browserAudio=async(action,data)=>{
 if(action==='join'){settings=data;audioCtx??=new(window.AudioContext||window.webkitAudioContext)();await audioCtx.resume();connect()}
 if(action==='client'){Object.assign(settings,data);if('muted'in data)state.muted=data.muted;setGain();notify()}
 if(action==='disconnect'){stop();await audioCtx?.suspend()}
 if(action==='mic')await mic()
}
const IMA_INDEX = new Int8Array([-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8]);
    const IMA_STEP = new Int32Array([
      7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,
      130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,
      1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,
      5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,
      27086,29794,32767
    ]);

    function decodeAdpcm(view, offset, channels, frames) {
      const nibBytes = Math.ceil(frames / 2);
      const blockSize = 4 + nibBytes;
      const out = new Int16Array(frames * channels);
      for (let ch = 0; ch < channels; ch++) {
        const base = offset + ch * blockSize;
        let pred = view.getInt16(base, true);
        let idx = Math.max(0, Math.min(88, view.getUint8(base + 2)));
        for (let i = 0; i < frames; i++) {
          const b = view.getUint8(base + 4 + (i >> 1));
          const nib = (i & 1) === 0 ? (b & 0x0f) : ((b >> 4) & 0x0f);
          const step = IMA_STEP[idx];
          let delta = step >> 3;
          if (nib & 4) delta += step;
          if (nib & 2) delta += step >> 1;
          if (nib & 1) delta += step >> 2;
          if (nib & 8) pred -= delta; else pred += delta;
          if (pred > 32767) pred = 32767;
          if (pred < -32768) pred = -32768;
          idx = Math.max(0, Math.min(88, idx + IMA_INDEX[nib]));
          out[i * channels + ch] = pred;
        }
      }
      return out;
    }

    function decodePacket(buf) {
      if (buf.byteLength < 16) return null;
      const view = new DataView(buf);
      if (view.getUint8(0) !== 0x53 || view.getUint8(1) !== 0x53) return null;
      const flags = view.getUint8(2) & 0x0f;
      const codec = view.getUint8(3);
      const channels = view.getUint8(4);
      const rateCode = view.getUint8(5);
      const sampleRate = rateCode === 2 ? 24000 : (rateCode === 3 ? 44100 : 48000);
      const frameCount = view.getUint16(6, true);
      let pcm = null;
      if (flags & 2) {
        pcm = new Int16Array(frameCount * channels);
      } else if (codec === 1) {
        pcm = new Int16Array(frameCount * channels);
        for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(16 + i * 2, true);
      } else if (codec === 2) {
        pcm = decodeAdpcm(view, 16, channels, frameCount);
      } else return null;
      return { codec, channels, sampleRate, frameCount, pcm };
    }

    function sendMicAdpcm(pcm) {
      const frames = pcm.length;
      const out = new Uint8Array(16 + 4 + Math.ceil(frames / 2));
      const dv = new DataView(out.buffer);
      dv.setUint8(0, 0x53); dv.setUint8(1, 0x53);
      dv.setUint8(2, 0x11); dv.setUint8(3, 2);
      dv.setUint8(4, 1); dv.setUint8(5, 1);
      dv.setUint16(6, frames, true);
      dv.setUint32(8, micSeq++, true);
      dv.setUint32(12, (Date.now() - micStart) >>> 0, true);
      dv.setInt16(16, micState.predictor, true);
      dv.setUint8(18, micState.stepIndex);
      dv.setUint8(19, 0);
      let pred = micState.predictor;
      let idx = micState.stepIndex;
      for (let i = 0; i < frames; i++) {
        let step = IMA_STEP[idx];
        let diff = pcm[i] - pred;
        let nib = 0;
        if (diff < 0) { nib = 8; diff = -diff; }
        let delta = step >> 3;
        if (diff >= step) { nib |= 4; diff -= step; delta += step; }
        step >>= 1;
        if (diff >= step) { nib |= 2; diff -= step; delta += step; }
        step >>= 1;
        if (diff >= step) { nib |= 1; delta += step; }
        if (nib & 8) pred -= delta; else pred += delta;
        pred = Math.max(-32768, Math.min(32767, pred));
        idx = Math.max(0, Math.min(88, idx + IMA_INDEX[nib]));
        const bp = 20 + (i >> 1);
        if ((i & 1) === 0) out[bp] = nib & 0x0f; else out[bp] |= (nib & 0x0f) << 4;
      }
      micState.predictor = pred;
      micState.stepIndex = idx;
      if (ws && ws.readyState === 1) ws.send(seal(out));
    }

    function stopMic() {
      micSending = false;
      if (micProc) { try { micProc.disconnect(); } catch {} micProc = null; }
      if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
      if (ws && ws.readyState === 1) send({type:'MIC_STATUS',active:false});


    }

async function mic(){
 if(micSending){stopMic();notify();return}
 if(!navigator.mediaDevices?.getUserMedia)throw Error("Browser microphone requires HTTPS")
 const current=ws
 micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        if(current!==ws||!state.connected){stopMic();return}
        micSending = true;send({type:'MIC_STATUS',active:true});notify();
        micSeq = 0;
        micStart = Date.now();
        micState = { predictor: 0, stepIndex: 0 };




        const src = audioCtx.createMediaStreamSource(micStream);
        micProc = audioCtx.createScriptProcessor(1024, 1, 1);
        const zeroGain = audioCtx.createGain();
        zeroGain.gain.value = 0;
        let accum = [];
        micProc.onaudioprocess = (e) => {
          if (!micSending || !ws || ws.readyState !== 1) return;
          const inp = e.inputBuffer.getChannelData(0);
          // Resample from audioCtx.sampleRate to 48000 if needed
          const ratio = audioCtx.sampleRate / 48000;
          const outLen = Math.floor(inp.length / ratio);
          for (let i = 0; i < outLen; i++) {
            const idx = Math.min(inp.length - 1, Math.floor(i * ratio));
            const s = Math.max(-32768, Math.min(32767, Math.round(inp[idx] * 32767)));
            accum.push(s);
            if (accum.length >= 960) {
              const frame = new Int16Array(accum.splice(0, 960));
              sendMicAdpcm(frame);
            }
          }
        };
        src.connect(micProc);
        micProc.connect(zeroGain);
        zeroGain.connect(audioCtx.destination);

}
