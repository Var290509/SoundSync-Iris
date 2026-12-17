'use strict';

const {Session}=require('./secure');
const dgram = require('dgram');
const { spawn } = require('child_process');
const EventEmitter = require('events');
const { WebSocket } = require('ws');
const os = require('os');

const {
  CODEC_ADPCM,
  FLAG_CLIENT_AUDIO,
  encodeImaAdpcm,
  buildAudioPacket,
  parseAudioPacket,
  computeMeterAndSpectrum,
  clamp16
} = require('./codec');
const { getLocalNetworkInterfaces } = require('./network-utils');
const { queryStunOnSocket } = require('./stun');

const DISCOVERY_PORT = 48100;

function normalizeTargetUrl(rawInput) {
  let s = String(rawInput || '').trim();
  if (!s) return null;

  // Allow typing bare Cloudflare quick-tunnel slug like "unified-spirituality-aim-apnic"
  if (/^[a-z0-9-]+-[a-z0-9-]+$/i.test(s) && !s.includes('.')) {
    return { wsUrl: `wss://${s.toLowerCase()}.trycloudflare.com`, isInternet: true, host: `${s.toLowerCase()}.trycloudflare.com`, port: 443 };
  }

  if (s.startsWith('https://')) s = 'wss://' + s.slice(8);
  else if (s.startsWith('http://')) s = 'ws://' + s.slice(7);
  else if (!s.startsWith('ws://') && !s.startsWith('wss://')) {
    if (s.includes('trycloudflare.com') || s.includes('serveo') || s.includes('lhr.life') || s.includes('.')) {
      const isIp = /^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(s);
      if (isIp) {
        const hasPort = s.includes(':');
        s = `ws://${s}${hasPort ? '' : ':48102'}`;
      } else if (s.includes(':')) {
        s = `ws://${s}`;
      } else if (s.endsWith('.trycloudflare.com') || s.endsWith('.serveousercontent.com') || s.endsWith('.serveo.net') || s.endsWith('.lhr.life')) {
        s = `wss://${s}`;
      } else {
        s = `ws://${s}:48102`;
      }
    } else {
      s = `ws://${s}:48102`;
    }
  }

  const u = new URL(s);
  const isInternet = u.protocol === 'wss:' ||
    u.hostname.endsWith('.trycloudflare.com') ||
    u.hostname.endsWith('.serveousercontent.com') ||
    u.hostname.endsWith('.serveo.net') ||
    u.hostname.endsWith('.lhr.life');
  return {
    wsUrl: u.toString(),
    isInternet,
    host: u.hostname,
    port: u.port ? Number(u.port) : (u.protocol === 'wss:' ? 443 : 80)
  };
}

class AudioClient extends EventEmitter {
  constructor({ enginePath }) {
    super();
    this.enginePath = enginePath;this.generation=0;this.extra=this.calibration=0;

    this.discoveredHosts = new Map(); // key -> hostInfo
    this.scanSocket = null;
    this.scanTimer = null;

    this.connected = false;
    this.connecting = false;
    this.targetUrl = '';
    this.roomName = '';
    this.clientId = '';
    this.transport = 'ws';
    this.preset = null;

    this.ws = null;
    this.udpSocket = null;
    this.udpLocalPort = 0;
    this.hostUdpPort = 0;
    this.hostIp = '';

    this.playProc = null;
    this.micProc = null;

    this.deviceName = os.hostname();
    this.playbackDeviceId = 'default';
    this.captureDeviceId = 'default';
    this.volume = 1.0;
    this.hostGain = 1.0;
    this.muted = false;
    this.hostMuted = false;
    this.micSending = false;

    this.targetBufferMs = 10;
    this.syncOffsetMs = 0;

    this.jitterQueue = new Map(); // seq -> { pcm48Stereo, frameCount }
    this.expectedSeq = null;
    this.bufferedSamples = 0;
    this.buffering = true;

    this.playTimer = null;
    this.pingTimer = null;
    this.udpFallbackTimer = null;
    this.gotUdpAudio = false;

    this.rttMs = 0;
    this.clockOffsetMs = 0;
    this.packetsReceived = 0;
    this.packetsLost = 0;
    this.lastRecvSeq = null;
    this.meterCounter = 0;

    this.micAccum = [];
    this.micAdpcmStates = [{ predictor: 0, stepIndex: 0 }];
    this.micSeq = 0;
    this.micStartMs = Date.now();
  }

  startScanning() {
    if (this.scanSocket) return;
    // Bind ephemeral UDP port 0 so Host keeps exclusive ownership of UDP 48100
    // (avoiding Winsock SO_REUSEADDR stealing SOUNDSYNC_DISCOVER packets from Host).
    try {
      const sock = dgram.createSocket('udp4');
      sock.on('error', () => {});
      sock.on('message', (msg, rinfo) => {
        try {
          const data = JSON.parse(msg.toString('utf8'));
          if (data && data.type === 'SOUNDSYNC_HOST') {
            const ip = rinfo.address;
            const key = `${ip}:${data.wsPort || 48102}`;
            this.discoveredHosts.set(key, {
              ...data,
              ip,
              key,
              lastSeen: Date.now()
            });
            this._emitDiscovery();
          }
        } catch {}
      });
      sock.bind(0, '0.0.0.0', () => {
        try { sock.setBroadcast(true); } catch {}
        this.scanSocket = sock;
        this._probeLan();
        this.scanTimer = setInterval(() => {
          const now = Date.now();
          for (const [k, v] of this.discoveredHosts.entries()) {
            if (now - v.lastSeen > 8000) this.discoveredHosts.delete(k);
          }
          this._probeLan();
          this._emitDiscovery();
        }, 2500);
      });
    } catch {}
  }

  stopScanning() {
    if (this.scanTimer) {
      clearInterval(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.scanSocket) {
      try { this.scanSocket.close(); } catch {}
      this.scanSocket = null;
    }
  }

  _probeLan() {
    if (!this.scanSocket) return;
    const probe = Buffer.from('SOUNDSYNC_DISCOVER');
    const ifaces = getLocalNetworkInterfaces();
    for (const iface of ifaces) {
      if (iface.score < 30) continue;
      try {
        this.scanSocket.send(probe, DISCOVERY_PORT, iface.broadcast || '255.255.255.255');
      } catch {}
    }
  }

  _emitDiscovery() {
    this.emit('discovered', Array.from(this.discoveredHosts.values()));
  }

  async connect(options, retry=false) {
    if(!retry){await this.disconnect();this.options={...options};this.attempt=0;this.lastRoom=null}
    const {pin,deviceName,playbackDeviceId,captureDeviceId,targetBufferMs}=options;
    if(!pin||pin.trim().length<8)throw Error('Enter the room PIN (8+ characters)');
    const parsed=normalizeTargetUrl(options.url);
    if(!parsed)throw Error('Enter a room address');
    const gen=++this.generation;
    this.targetUrl=parsed.wsUrl; this.connecting=true;this.deviceName=deviceName||'Windows';
    this.playbackDeviceId=playbackDeviceId||this.playbackDeviceId;this.captureDeviceId=captureDeviceId||this.captureDeviceId;
    if(targetBufferMs)this.targetBufferMs=targetBufferMs;
    this.adaptive=options.adaptive!==false;this.extra=0;this.calibration=0;this.packetsLost=0;this.packetsReceived=0;this.clockOffsetMs=null;
    this._emitState();
    const session=new Session();this.session=session;
    const socket=this.udpSocket=dgram.createSocket('udp4');
    socket.on('message',buf=>{if(gen!==this.generation||buf[0]!==0)return;try{this._onAudioPacket(session.open(buf),true)}catch{}});
    socket.on('error',()=>{if(this.connected&&gen===this.generation)this.fallback()});
    socket.bind(0);
    const ws=this.ws=new WebSocket(parsed.wsUrl,{maxPayload:65536,handshakeTimeout:8000});
    let deadline=Date.now()+12000;
    const drop=(reason,permanent=false)=>{
      if(gen!==this.generation)return;
      const retrying=!permanent&&!!this.options;
      this.disconnect(retrying);
      if(retrying){
        this.connecting=true;this._emitState();
        const wait=Math.min(12000,750*2**Math.min(4,this.attempt++));
        this.retry=setTimeout(()=>{
          if(!this.options)return;
          const h=[...this.discoveredHosts.values()].find(h=>h.roomId&&h.roomId===this.lastRoom);
          if(h&&!parsed.isInternet)this.options.url=h.key;
          this.connect(this.options,true).catch(e=>this.emit('error',e.message))
        },wait);
      }
      this.emit('error',reason+(retrying?' · Reconnecting…':''));
    };
    const reg=(ip,port,p2p=false)=>{
      if(gen!==this.generation||!this.connected||!Number.isInteger(port)||port<=0||port>65535)return;
      const obj={type:'UDP_REGISTER',clientId:this.clientId,p2p};
      const proof=session.seal(JSON.stringify(obj)).toString('base64');
      try{socket.send(Buffer.from(JSON.stringify({clientId:this.clientId,proof})),port,ip)}catch{}
    };
    const ping=()=>this._sendJson({type:'PING',t0:Date.now(),lastRttMs:this.rttMs});
    this.pingTimer=setInterval(()=>{
      if(gen!==this.generation)return;
      if(!this.connected){if(Date.now()>deadline)drop('Connection timed out');return}
      ping();
      if(Date.now()-this.lastPong>9500)return drop('Host unreachable');
      if(!this.hostMuted&&Date.now()-this.receivedAt>1450&&this.transport!=='ws')this.fallback();
      if(!this.hostMuted&&Date.now()-this.receivedAt>9000)drop('Audio stalled');
    },1200);
    ws.on('message',(data,binary)=>{
      if(gen!==this.generation)return;
      try{
        if(!binary){
          const hello=JSON.parse(data);
          if(hello.type!=='CHALLENGE'||session.out)throw Error();
          session.pair(hello.pub,pin);
          ws.send(JSON.stringify({pub:session.pub}));
          const port=parsed.isInternet?0:socket.address().port;
          this._sendJson({type:'HELLO',name:this.deviceName,identity:options.identity,platform:'windows',udpPort:port,preferTransport:port?'udp':'ws'});
          return;
        }
        const plain=session.open(data);
        if(plain[0]!==123){this._onAudioPacket(plain,false);return}
        const msg=JSON.parse(plain);
        switch(msg.type){
          case 'WAIT':deadline=Date.now()+60000;this.emit('error','Waiting for host approval');break;
          case 'WELCOME':{
            if(this.connected)return;
            this.lastRoom=msg.roomId;this.clientId=msg.clientId;this.roomName=msg.roomName;
            this.transport=msg.transport;this.preset=msg.preset;this.hostGain=msg.gain??1;this.hostMuted=!!msg.muted;
            this.connected=true;this.connecting=false;this.attempt=0;
            this.receivedAt=this.lastPong=Date.now();this._startPlaybackLoop();ping();
            if(msg.transport==='udp')reg(parsed.host,msg.udpAudioPort);
            if(parsed.isInternet&&options.direct===true&&msg.direct===true){
              const local=getLocalNetworkInterfaces();
              const ip=(msg.lanIps||[]).find(ip=>require('net').isIPv4(ip)&&local.some(i=>ip.split('.').slice(0,3).join('.')===i.address.split('.').slice(0,3).join('.')));
              if(ip)reg(ip,msg.udpAudioPort,true);
              setTimeout(async()=>{
                if(gen!==this.generation||this.transport!=='ws')return;
                const info=await queryStunOnSocket(socket,1800);
                if(info&&gen===this.generation)this._sendJson({type:'P2P_UDP_OFFER',publicIp:info.ip,publicPort:info.port});
              },500);
            }
            break;
          }
          case 'P2P_UDP_ANSWER':
            if(parsed.isInternet&&options.direct===true&&msg.publicPort>=1024&&require('net').isIPv4(msg.publicIp))for(let i=0;i<5;i++)setTimeout(()=>reg(msg.publicIp,msg.publicPort,true),80*i);
            break;
          case 'PONG':{
            this.lastPong=Date.now();const r=Math.max(0,this.lastPong-msg.t0);
            this.rttMs=Math.round(this.rttMs?this.rttMs*.75+r*.25:r);
            const sample=msg.t1+r/2-this.lastPong;
            if(this.clockOffsetMs==null||Math.abs(this.clockOffsetMs-sample)>1000)this.clockOffsetMs=sample;
            else if(r<=this.rttMs*1.4+3)this.clockOffsetMs+=.15*(sample-this.clockOffsetMs);
            break;
          }
          case 'CALIBRATE':this.calibration=msg.ms;break;
          case 'SET_GAIN':this.hostGain=msg.gain??1;this.hostMuted=!!msg.muted;this.receivedAt=Date.now();this.resetQueue();break;
          case 'FORMAT':this.preset=msg.preset;this.resetQueue();break;
          case 'KICKED':return drop('Disconnected by host',true);
        }
        this._emitState();
      }catch{drop('Unable to verify host. Check PIN and app version.',true)}
    });
    ws.on('error',e=>drop(e.message));
    ws.on('close',code=>drop(code===4001?'PIN rejected or retry limit reached':'Host disconnected',code===4001));
    return this.getState()
  }
  fallback(){
    this.transport='ws';this._sendJson({type:'PREFER_TRANSPORT',transport:'ws'});this.resetQueue();this._emitState();
  }
  resetQueue(){
    this.jitterQueue.clear();this.expectedSeq=null;this.lastSlice=null;this.lastDeadline=0;this.buffering=true;
  }
  async disconnect(keep=false){
    ++this.generation;clearTimeout(this.retry);clearInterval(this.pingTimer);clearInterval(this.playTimer);
    if(!keep)this.options=null;
    this.connected=this.connecting=false;this.stopMicSend();
    try{this.ws?.close()}catch{}
    try{this.udpSocket?.close()}catch{}
    this.ws=this.udpSocket=null;
    this.playProc?.kill();this.playProc=null;this.opus?.delete();this.opus=null;this.resetQueue();this._emitState()
  }

  setPlaybackOptions({ adaptive,volume, muted, targetBufferMs, syncOffsetMs, playbackDeviceId }) {
    if(adaptive!==undefined)this.adaptive=adaptive;
    if (typeof volume === 'number') this.volume = Math.max(0, Math.min(1.5, volume));
    if (typeof muted === 'boolean') this.muted = muted;
    if (typeof targetBufferMs === 'number') this.targetBufferMs = Math.max(5, Math.min(300, targetBufferMs));
    if (typeof syncOffsetMs === 'number') this.syncOffsetMs = Math.max(-300, Math.min(300, syncOffsetMs));
    if (playbackDeviceId && playbackDeviceId !== this.playbackDeviceId) {
      this.playbackDeviceId = playbackDeviceId;
      if (this.connected) {
        if (this.playProc) {
          try { this.playProc.kill('SIGTERM'); } catch {}
          this.playProc = null;
        }
        this._spawnPlay();
      }
    }
    this._emitState();
  }

  startMicSend(captureDeviceId) {
    if (!this.connected) return;
    if (captureDeviceId) this.captureDeviceId = captureDeviceId;
    this.stopMicSend();

    this.micSending = true;
    this.micAccum = [];
    this.micAdpcmStates = [{ predictor: 0, stepIndex: 0 }];
    this.micSeq = 0;
    this.micStartMs = Date.now();
    this._sendJson({ type: 'MIC_STATUS', active: true });

    const args = [
      '--capture',
      '--mode', 'mic',
      '--device', this.captureDeviceId || 'default',
      '--rate', '48000',
      '--channels', '1'
    ];
    const proc = spawn(this.enginePath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    this.micProc = proc;proc.on('error',e=>this.emit('error',e.message));proc.on('exit',()=>{if(this.micProc===proc)this.stopMicSend()});

    const chunkBytes = 240 * 2; // 5ms 48kHz mono Int16 = 480 bytes
    let rem = Buffer.alloc(0);

    proc.stdout.on('data', (chunk) => {
      if (!this.micSending || !this.connected) return;
      const combined = rem.length > 0 ? Buffer.concat([rem, chunk]) : chunk;
      let off = 0;
      while (off + chunkBytes <= combined.length) {
        const slice = Buffer.from(combined.subarray(off, off + chunkBytes));
        this.micAccum.push(new Int16Array(slice.buffer, slice.byteOffset, chunkBytes / 2));
        off += chunkBytes;
        if (this.micAccum.length >= 4) {
          // 20ms mono 48kHz -> ADPCM
          const full = new Int16Array(960);
          for (let i = 0; i < 4; i++) full.set(this.micAccum[i], i * 240);
          this.micAccum = [];
          const payload = encodeImaAdpcm(full, 1, this.micAdpcmStates);
          const pkt = buildAudioPacket({
            codec: CODEC_ADPCM,
            channels: 1,
            sampleRate: 48000,
            frameCount: 960,
            seq: this.micSeq++,
            timestampMs: (Date.now() - this.micStartMs) >>> 0,
            flags: FLAG_CLIENT_AUDIO,
            payload
          });
          if (this.ws && this.ws.readyState === WebSocket.OPEN && this.ws.bufferedAmount < 32768) {
            this.ws.send(this.session.seal(pkt), { binary: true });
          }
        }
      }
      rem = off < combined.length ? Buffer.from(combined.subarray(off)) : Buffer.alloc(0);
    });

    this._emitState();
  }

  stopMicSend() {
    const wasSending = this.micSending;
    this.micSending = false;
    if (this.micProc) {
      try { this.micProc.kill('SIGTERM'); } catch {}
      this.micProc = null;
    }
    this.micAccum = [];
    if (wasSending && this.connected) {
      this._sendJson({ type: 'MIC_STATUS', active: false });
    }
    this._emitState();
  }

  target(){
    return Math.min(800,Math.max(5,(this.targetBufferMs||10)+(this.syncOffsetMs||0)+(this.calibration||0)+(this.adaptive?this.extra||0:0)))
  }
  _onAudioPacket(buf,udp){
    if(!this.connected||buf[0]!==83)return;
    if(buf[3]===3&&!this.opus){const Opus=require('opusscript');this.opus=new Opus(48000,2,Opus.Application.AUDIO)}
    const p=parseAudioPacket(buf,this.opus);if(!p)return;
    const now=Date.now(),tr=udp?(this.options?.url?.includes('://')&&this.targetUrl.startsWith('wss')?'p2p-udp':'udp'):'ws';
    if(this.transport!==tr){this.transport=tr;this.resetQueue();this._emitState()}
    this.receivedAt=now;this.packetsReceived++;
    const size=p.pcm48Stereo.length/96;
    if(this.adaptive&&this.lastArrival){
      const variation=Math.abs(now-this.lastArrival-size);
      this.extra=Math.min(130,Math.max(0,(this.extra||0)*.975+Math.min(100,variation)*.05));
    }
    this.lastArrival=now;
    if(this.expectedSeq!=null&&Math.abs(p.seq-this.expectedSeq)>200)this.resetQueue();
    if(this.expectedSeq!=null&&p.seq<this.expectedSeq)return;
    if(this.expectedSeq==null)this.expectedSeq=p.seq;
    this.jitterQueue.set(p.seq,p);
    if(this.jitterQueue.size>185){this.jitterQueue.delete(this.expectedSeq++);this.packetsLost++}
  }

  _spawnPlay() {
    if (this.playProc) return;
    this.playProc = spawn(this.enginePath, [
      '--play',
      '--device', this.playbackDeviceId || 'default',
      '--rate', '48000',
      '--channels', '2'
    ], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore']
    });
    const proc=this.playProc;
    proc.stdin.on('error',()=>{});
    proc.on('error',e=>this.emit('error',e.message));
    proc.on('exit',()=>{if(this.playProc===proc){this.playProc=null;setTimeout(()=>{if(this.connected)this._spawnPlay()},900)}});
  }
  _startPlaybackLoop(){
    this._spawnPlay();
    this.playTimer=setInterval(()=>{
      if(!this.connected||!this.playProc||this.playProc.stdin.writableNeedDrain||this.clockOffsetMs==null)return;
      const now=Date.now()+this.clockOffsetMs, target=this.target();
      for(let pass=0;pass<4&&this.jitterQueue.size;pass++){
        const p=this.jitterQueue.get(this.expectedSeq);
        if(!p){
          const min=Math.min(...this.jitterQueue.keys());
          if(this.jitterQueue.get(min).timestampMs+target>now+3)return;
          this.packetsLost+=Math.max(0,min-this.expectedSeq);
          if(this.lastSlice){
            const fade=Int16Array.from(this.lastSlice,(v,i)=>v*(1-i/480));
            this.playProc.stdin.write(Buffer.from(fade.buffer));this.lastSlice=null;
          }
          this.expectedSeq=min;continue;
        }
        const late=now-p.timestampMs-target;
        if(late<0)return;
        this.jitterQueue.delete(this.expectedSeq++);
        if(late>Math.max(32,this.rttMs*.8)&&this.jitterQueue.size>1)continue;
        const pcm=p.pcm48Stereo,gain=this.muted||this.hostMuted?0:this.volume*this.hostGain;
        if(gain!==1)for(let i=0;i<pcm.length;i++)pcm[i]=clamp16(pcm[i]*gain);
        this.lastSlice=pcm.subarray(-480);
        if(++this.meterCounter%5===0)this.emit('meter',computeMeterAndSpectrum(pcm,2));
        this.playProc.stdin.write(Buffer.from(pcm.buffer,pcm.byteOffset,pcm.byteLength));
        if(this.playProc.stdin.writableNeedDrain)break
      }
    },3);
  }
  _sendJson(obj){
    if(this.ws?.readyState===WebSocket.OPEN&&this.session?.out)this.ws.send(this.session.seal(JSON.stringify(obj)))
  }

  getState() {
    return {
      connected: this.connected,
      connecting: this.connecting,
      targetUrl: this.targetUrl,
      roomName: this.roomName,
      clientId: this.clientId,
      transport: this.transport,
      preset: this.preset,
      volume: this.volume,
      hostGain: this.hostGain,
      muted: this.muted,
      hostMuted: this.hostMuted,
      micSending: this.micSending,
      adaptive:this.adaptive,effectiveMs:Math.round(this.target()), targetBufferMs:this.targetBufferMs,
      syncOffsetMs: this.syncOffsetMs,
      rttMs: this.rttMs,
      packetsReceived: this.packetsReceived,
      packetsLost: this.packetsLost
    };
  }

  _emitState() {
    this.emit('state', this.getState());
  }
}

module.exports = { AudioClient, normalizeTargetUrl };
