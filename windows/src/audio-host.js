'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const dgram = require('dgram');
const crypto = require('crypto');
const { spawn } = require('child_process');
const EventEmitter = require('events');
const { WebSocketServer, WebSocket } = require('ws');
const os = require('os');

const {
  CODEC_PCM,
  CODEC_ADPCM,
  FLAG_CLIENT_AUDIO,
  FLAG_SILENCE,
  convertPcmFormat,
  encodeImaAdpcm,
  buildAudioPacket,
  parseAudioPacket,
  computeMeterAndSpectrum,
  clamp16
} = require('./codec');
const { getLocalNetworkInterfaces } = require('./network-utils');
const { queryStunOnSocket } = require('./stun');

const DISCOVERY_PORT = 48100;
const UDP_AUDIO_PORT = 48101;
const DEFAULT_WS_PORT = 48102;

const {Session}=require('./secure');
const QUALITY_PRESETS = {
  opus: {id:'opus',label:'Opus · 48 kHz',codec:3,channels:2,sampleRate:48000,frameMs:20,kbps:112},
  auto: {id:'auto',label:'Automatic',codec:1,channels:2,sampleRate:48000,frameMs:5,kbps:1536},
  pcm_48k_stereo: {
    id: 'pcm_48k_stereo',
    label: 'Studio Lossless PCM 48kHz (LAN · Zero Noise, 5ms)',
    codec: CODEC_PCM,
    sampleRate: 48000,
    channels: 2,
    frameMs: 5,
    kbps: 1536
  },
  adpcm_48k_stereo: {
    id: 'adpcm_48k_stereo',
    label: 'HD ADPCM 48kHz (Wi-Fi & Internet · 10ms)',
    codec: CODEC_ADPCM,
    sampleRate: 48000,
    channels: 2,
    frameMs: 10,
    kbps: 403
  },
  adpcm_24k_stereo: {
    id: 'adpcm_24k_stereo',
    label: 'Bandwidth Saver 24kHz Stereo (10ms)',
    codec: CODEC_ADPCM,
    sampleRate: 24000,
    channels: 2,
    frameMs: 10,
    kbps: 208
  },
  adpcm_24k_mono: {
    id: 'adpcm_24k_mono',
    label: 'Ultra-Saver 24kHz Mono (Max Devices)',
    codec: CODEC_ADPCM,
    sampleRate: 24000,
    channels: 1,
    frameMs: 20,
    kbps: 104
  }
};

class AudioHost extends EventEmitter {
  constructor({ enginePath, webPlayerPath }) {
    super();
    this.enginePath = enginePath;
    this.webPlayerPath = webPlayerPath;

    this.running = false;
    this.roomName = "Studio PC";
    this.roomPin = '';this.blocks=new Set();this.trusted=new Set();this.failures=new Map();
    this.wsPort = DEFAULT_WS_PORT;
    this.udpAudioPort = UDP_AUDIO_PORT;

    this.sourceMode = 'loopback'; // 'loopback' | 'mic' | 'both'
    this.renderDeviceId = 'default';
    this.captureDeviceId = 'default';
    this.playbackDeviceId = 'default';
    this.qualityId = 'pcm_48k_stereo';
    this.systemGain = 1.0;
    this.micGain = 1.0;
    this.masterMute = false;
    this.playClientAudioOnPc = true;
    this.relayClientAudioToRoom = false;

    this.httpServer = null;
    this.wss = null;
    this.udpSocket = null;
    this.discoverySocket = null;

    this.loopbackProc = null;
    this.micProc = null;
    this.playProc = null;

    this.loopbackQueue = [];
    this.micQueue = [];
    this.clientMixQueue = []; // Int16Array chunks from clients if relay enabled

    this.accumPcm = []; // collects 5ms Int16 stereo chunks up to preset frameMs
    this.adpcmStates = [{ predictor: 0, stepIndex: 0 }, { predictor: 0, stepIndex: 0 }];
    this.seq = 0;
    this.tunnelAccumPcm = [];
    this.tunnelAdpcmStates = [{ predictor: 0, stepIndex: 0 }, { predictor: 0, stepIndex: 0 }];
    this.tunnelSeq = 0;
    this.startMonoMs = Date.now();
    this.silentStreak = 0;

    this.clients = new Map(); // id -> clientInfo
    this.beaconTimer = null;
    this.statsTimer = null;
    this.meterCounter = 0;

    this.bytesPerSecOut = 0;
    this._bytesWindow = 0;
  }

  getPreset() {
    if(this.qualityId==='opus'&&[...this.clients.values()].some(c=>c.platform==='web'))return QUALITY_PRESETS.adpcm_48k_stereo;
    if(this.qualityId==='auto') return [...this.clients.values()].some(c=>c.isTunneled||c.rttMs>35||c.ws.bufferedAmount>16000)?QUALITY_PRESETS.adpcm_24k_stereo:QUALITY_PRESETS.pcm_48k_stereo;
    return QUALITY_PRESETS[this.qualityId] || QUALITY_PRESETS.adpcm_48k_stereo;
  }

  getStreamClockMs() {
    return (Date.now() - this.startMonoMs) >>> 0;
  }

  async start(opts = {}) {
    if (this.running) await this.stop();

    if (opts.roomName) this.roomName = String(opts.roomName).trim() || os.hostname();
    if (opts.roomPin !== undefined) this.roomPin = String(opts.roomPin).trim();
    if (opts.sourceMode) this.sourceMode = opts.sourceMode;
    if (opts.renderDeviceId) this.renderDeviceId = opts.renderDeviceId;
    if (opts.captureDeviceId) this.captureDeviceId = opts.captureDeviceId;
    if (opts.playbackDeviceId) this.playbackDeviceId = opts.playbackDeviceId;
    if (opts.qualityId && QUALITY_PRESETS[opts.qualityId]) this.qualityId = opts.qualityId;
    if (typeof opts.systemGain === 'number') this.systemGain = opts.systemGain;
    if (typeof opts.micGain === 'number') this.micGain = opts.micGain;
    if (typeof opts.playClientAudioOnPc === 'boolean') this.playClientAudioOnPc = opts.playClientAudioOnPc;
    if (typeof opts.relayClientAudioToRoom === 'boolean') this.relayClientAudioToRoom = opts.relayClientAudioToRoom;

    if(this.roomPin.length<8) throw Error('Use a room PIN of at least 8 characters.');
    this.approval=!!opts.approval;
    this.direct=opts.direct===true;
    this.roomId=crypto.randomUUID();
    this.seq = 0;
    this.captureFailures = {};
    this.startMonoMs = Date.now();
    this.accumPcm = [];
    this.adpcmStates = [{ predictor: 0, stepIndex: 0 }, { predictor: 0, stepIndex: 0 }];
    this.tunnelAccumPcm = [];
    this.tunnelAdpcmStates = [{ predictor: 0, stepIndex: 0 }, { predictor: 0, stepIndex: 0 }];
    this.tunnelSeq = 0;
    this.silentStreak = 0;

    try {await this._startServers()} catch(err){await this.stop(); throw err}
    this._startCapture();
    this._startDiscovery();

    this.running = true;
    this.statsTimer = setInterval(() => {
      for (const c of this.clients.values()) if (Date.now()-c.lastSeen>(c.pending?60000:15000)) c.ws.terminate();
      this.bytesPerSecOut = this._bytesWindow;
      this._bytesWindow = 0;
      this._emitState();
    }, 1000);

    this._emitState();
    return this.getState();
  }

  async stop() {
    this.opus?.delete();this.opus=null;
    this.running = false;

    if (this.beaconTimer) {
      clearInterval(this.beaconTimer);
      this.beaconTimer = null;
    }
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }

    this._stopCapture();
    this._stopPlayback();

    for (const c of this.clients.values()) {
      try { c.ws.close(1000, 'Host stopped'); } catch {}
    }
    this.clients.clear();

    if (this.wss) {
      try { this.wss.close(); } catch {}
      this.wss = null;
    }
    if (this.httpServer) {
      try { this.httpServer.close(); } catch {}
      this.httpServer = null;
    }
    if (this.udpSocket) {
      try { this.udpSocket.close(); } catch {}
      this.udpSocket = null;
    }
    if (this.discoverySocket) {
      try { this.discoverySocket.close(); } catch {}
      this.discoverySocket = null;
    }

    this._emitState();
  }

  updateSettings(opts = {}) {
    let restartCap = false;
    if(opts.approval!==undefined)this.approval=!!opts.approval;
    if(opts.roomPin!==undefined&&opts.roomPin.trim()!==this.roomPin){
      if(opts.roomPin.trim().length<8)throw Error('Use at least 8 characters');
      for(const id of this.clients.keys()) this.kickClient(id);
      this.trusted.clear();
    }
    if (opts.roomName !== undefined) this.roomName = String(opts.roomName).trim() || os.hostname();
    if (opts.roomPin !== undefined) this.roomPin = String(opts.roomPin).trim();
    if (opts.systemGain !== undefined) this.systemGain = Number(opts.systemGain);
    if (opts.micGain !== undefined) this.micGain = Number(opts.micGain);
    if (opts.masterMute !== undefined) this.masterMute = Boolean(opts.masterMute);
    if (opts.playClientAudioOnPc !== undefined) this.playClientAudioOnPc = Boolean(opts.playClientAudioOnPc);
    if (opts.relayClientAudioToRoom !== undefined) this.relayClientAudioToRoom = Boolean(opts.relayClientAudioToRoom);

    if (opts.qualityId && QUALITY_PRESETS[opts.qualityId] && opts.qualityId !== this.qualityId) {
      this.qualityId = opts.qualityId;
      this.accumPcm = [];
      this.adpcmStates = [{ predictor: 0, stepIndex: 0 }, { predictor: 0, stepIndex: 0 }];
      this._broadcastJson({
        type: 'FORMAT',
        preset: this.getPreset()
      });
    }

    if (opts.sourceMode && opts.sourceMode !== this.sourceMode) {
      this.sourceMode = opts.sourceMode;
      restartCap = true;
    }
    if (opts.renderDeviceId && opts.renderDeviceId !== this.renderDeviceId) {
      this.renderDeviceId = opts.renderDeviceId;
      if (this.sourceMode !== 'mic') restartCap = true;
    }
    if (opts.captureDeviceId && opts.captureDeviceId !== this.captureDeviceId) {
      this.captureDeviceId = opts.captureDeviceId;
      if (this.sourceMode !== 'loopback') restartCap = true;
    }
    if (opts.playbackDeviceId && opts.playbackDeviceId !== this.playbackDeviceId) {
      this.playbackDeviceId = opts.playbackDeviceId;
      this._stopPlayback();
    }

    if (restartCap && this.running) {
      this._stopCapture();
      this._startCapture();
    }
    this._emitState();
  }

  setClientControl(clientId, { volume, muted }) {
    const client = this.clients.get(clientId);
    if (!client) return;
    if (typeof volume === 'number') client.volume = Math.max(0, Math.min(1.5, volume));
    if (typeof muted === 'boolean') client.muted = muted;
    this._sendJson(client.ws, {
      type: 'SET_GAIN',
      gain: client.volume,
      muted: client.muted
    });
    this._emitState();
  }

  manage(id,action,delay=0){
    if(action==='clear'){this.blocks.clear();this.trusted.clear();return;}
    if(action==='all'){for(const k of this.clients.keys())this.kickClient(k);return;}
    const c=this.clients.get(id);if(!c)return;
    if(action==='approve'||action==='trust'){
      if(!c.pending)return;
      if(action==='trust')this.trusted.add(c.identity);
      this._handleClientJson(c,c.pending,true);
    }else if(action==='delay'){c.delay=Math.max(-300,Math.min(300,Number(delay)||0));this._sendJson(c.ws,{type:'CALIBRATE',ms:c.delay});this._emitState()}
    else if(action==='block'){this.blocks.add(c.identity);this.trusted.delete(c.identity);this.kickClient(id)}
  }

  kickClient(clientId) {
    const client = this.clients.get(clientId);
    if (!client) return;
    try {
      this._sendJson(client.ws, { type: 'KICKED', reason: 'Disconnected by host' });
      client.ws.close(1000, 'Kicked by host');
    } catch {}
    this.clients.delete(clientId);
    this._emitState();
  }

  _startServers() {
    return new Promise((resolve, reject) => {
      const httpServer = http.createServer((req, res) => {
        const reqUrl = (req.url || '/').split('?')[0];
        if (reqUrl === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ ok: true, app: 'SoundSync', roomId:this.roomId }));
          return;
        }
        if (reqUrl === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({
            app: 'SoundSync',
            roomName: 'Sound Sync',
            pinRequired: Boolean(this.roomPin),
            preset: this.getPreset(),
            clientsCount: this.clients.size,
            udpAudioPort: this.udpAudioPort
          }));
          return;
        }
        // Serve built-in zero-install Web Player for any browser (iOS, Mac, Linux, TV, Android)
        fs.readFile(this.webPlayerPath, 'utf8', (err, html) => {
          if (err) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('Web player missing');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
        });
      });

      httpServer.on('error', (err) => reject(err));

      httpServer.listen(this.wsPort, '0.0.0.0', () => {
        this.httpServer = httpServer;
        this.wss = new WebSocketServer({ server: httpServer,maxPayload:65536 });
        this.wss.on('connection', (ws, req) => this._handleWsConnection(ws, req));

        this.udpSocket = dgram.createSocket('udp4');
        this.udpSocket.on('error', (err) => {
          if(!this.running)reject(err);
          this.emit('log', `UDP Audio error: ${err.message}`);
        });
        this.udpSocket.on('message', (msg, rinfo) => this._handleUdpAudio(msg, rinfo));
        this.udpSocket.bind(this.udpAudioPort, '0.0.0.0', () => {
          resolve();
        });
      });
    });
  }

  _startDiscovery() {
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', (err) => {
        this.emit('log', `Discovery socket warning: ${err.message}`);
      });
      sock.on('message', (msg, rinfo) => {
        const txt = msg.toString('utf8').trim();
        if (txt.startsWith('SOUNDSYNC_DISCOVER')) {
          this._sendDiscoveryReply(rinfo.address, rinfo.port);
        }
      });
      sock.bind(DISCOVERY_PORT, '0.0.0.0', () => {
        try { sock.setBroadcast(true); } catch {}
        this.discoverySocket = sock;
        this._broadcastBeacon();
        this.beaconTimer = setInterval(() => this._broadcastBeacon(), 2000);
      });
    } catch (err) {
      this.emit('log', `Discovery setup skipped: ${err.message}`);
    }
  }

  _buildBeaconPayload(ipAddress) {
    return Buffer.from(JSON.stringify({
      type: 'SOUNDSYNC_HOST',
      app: 'SoundSync',
      platform: 'windows',
      roomName:this.roomName, roomId:this.roomId,
      ip: ipAddress,
      wsPort: this.wsPort,
      udpPort: this.udpAudioPort,
      pinRequired: Boolean(this.roomPin),
      protocol:2
    }));
  }

  _sendDiscoveryReply(targetIp, targetPort) {
    if (!this.discoverySocket) return;
    const ifaces = getLocalNetworkInterfaces();
    const primaryIp = ifaces[0] ? ifaces[0].address : '127.0.0.1';
    // Match best interface in same /24 or /16 subnet if possible
    let bestIp = primaryIp;
    const targetPrefix = targetIp.split('.').slice(0, 2).join('.');
    const match = ifaces.find((i) => i.address.startsWith(targetPrefix + '.'));
    if (match) bestIp = match.address;

    const payload = this._buildBeaconPayload(bestIp);
    try {
      this.discoverySocket.send(payload, targetPort, targetIp);
    } catch {}
  }

  _broadcastBeacon() {
    if (!this.discoverySocket || !this.running) return;
    const ifaces = getLocalNetworkInterfaces();
    const sent = new Set();
    for (const iface of ifaces) {
      if (iface.score < 30) continue; // skip virtual adapters like WSL/VMware
      const bcast = iface.broadcast || '255.255.255.255';
      const key = `${iface.address}->${bcast}`;
      if (sent.has(key)) continue;
      sent.add(key);
      const payload = this._buildBeaconPayload(iface.address);
      try {
        this.discoverySocket.send(payload, DISCOVERY_PORT, bcast);
      } catch {}
    }
  }

  _handleWsConnection(ws, req) {
    const id=crypto.randomUUID(), peer=req.socket.remoteAddress;
    const isTunneled=/^(::ffff:)?127\./.test(peer)&&!!(req.headers['x-forwarded-for']||req.headers['cf-ray']);
    const remoteIp=isTunneled?String(req.headers['x-forwarded-for']||peer).split(',')[0].trim():peer;
    if(!this.running||(this.failures.get(remoteIp)||[]).filter(t=>Date.now()-t<60000).length>=6)return ws.close(4001,'Try again later');
    const client={id,ws,ip:remoteIp,remoteIp,isTunneled,volume:1,muted:false,rttMs:0,delay:0,transport:'ws',udpPort:0,
      authenticated:false,joinedAt:Date.now(),lastSeen:Date.now()};
    this.clients.set(id,client);
    const session=new Session();
    ws.send(JSON.stringify({type:'CHALLENGE',pub:session.pub}));
    ws.on('message',(data,binary)=>{
      if(!this.clients.has(id))return;
      try{
        if(!ws.session){
          if(binary)throw Error();
          session.pair(JSON.parse(data).pub,this.roomPin,true);ws.session=session;return;
        }
        const plain=session.open(data);
        client.lastSeen=Date.now();
        if(plain[0]===123)this._handleClientJson(client,JSON.parse(plain));
        else if(client.authenticated&&client.micActive)this._handleIncomingClientAudio(client,plain);
      } catch {
        if(!client.authenticated)this.failures.set(remoteIp,[...(this.failures.get(remoteIp)||[]).filter(t=>Date.now()-t<60000),Date.now()]);
        ws.close(4001,'Check room PIN or app version');
      }
    });
    ws.on('close', () => {
      this.clients.delete(id);
      if (!this._hasMicClients()) {
        this._stopPlayback();
      }
      this._emitState();
    });

    ws.on('error', () => {
      this.clients.delete(id);
      this._emitState();
    });
  }

  _handleClientJson(client,msg,approved=false) {
    if (!msg?.type) return;
    if (msg.type==='HELLO'){
      if(client.authenticated||client.pending&&!approved)return;
      client.identity=String(msg.identity||client.ip).slice(0,96);
      client.name=String(msg.name||'Listener').slice(0,40);
      if(this.blocks.has(client.identity))return this.kickClient(client.id);
      if(this.approval&&!approved&&!this.trusted.has(client.identity)){
        client.pending=msg;this._sendJson(client.ws,{type:'WAIT'});this._emitState();return;
      }
      client.pending=null;
      client.authenticated = true;
      client.name = String(msg.name || 'Device').slice(0, 40);
      client.platform = String(msg.platform || 'unknown').slice(0, 16);
      if (!client.isTunneled && Number.isInteger(msg.udpPort) && msg.udpPort<=65535 && msg.udpPort>0 && msg.preferTransport !== 'ws') {
        client.udpPort = Number(msg.udpPort);
        client.transport = 'udp';
      } else {
        client.transport = 'ws';
        client.udpPort = 0;
      }

      const lanIps = getLocalNetworkInterfaces()
        .filter((i) => i.score >= 30)
        .map((i) => i.address);

      this._sendJson(client.ws, {
        type:'WELCOME',roomId:this.roomId,
        clientId: client.id,
        roomName: this.roomName,
        preset: this.getPreset(),
        hostClockMs: this.getStreamClockMs(),
        udpAudioPort: this.udpAudioPort,
        wsPort: this.wsPort,
        lanIps:this.direct ? lanIps : [],direct:this.direct,
        transport: client.transport,
        gain: client.volume,
        muted: client.muted
      });
      this._emitState();
      return;
    }

    if (!client.authenticated) return;

    if (msg.type === 'P2P_UDP_OFFER' && this.direct && client.isTunneled && client.remoteIp===msg.publicIp &&
        require('net').isIPv4(msg.publicIp) && !/^(0|10|127|169\.254|172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(msg.publicIp) &&
        Number.isInteger(msg.publicPort) && msg.publicPort>=1024 && msg.publicPort<=65535 && this.udpSocket && !client.iceAttempt) {
      client.iceAttempt=true;
      queryStunOnSocket(this.udpSocket, 1800).then((hostStun) => {
        if (!hostStun || !this.running || !this.clients.has(client.id)) return;
        this._sendJson(client.ws, {
          type: 'P2P_UDP_ANSWER',
          publicIp: hostStun.ip,
          publicPort: hostStun.port
        });
        // Punch 6 tiny UDP packets toward client's external STUN port to open host NAT pinhole
        const punch = Buffer.from(JSON.stringify({ type: 'P2P_PUNCH', clientId: client.id }));
        for (let i = 0; i < 6; i++) {
          setTimeout(() => {
            if (this.udpSocket && this.running) {
              try { this.udpSocket.send(punch, Number(msg.publicPort), String(msg.publicIp)); } catch {}
            }
          }, i * 60);
        }
      });
      return;
    }

    if (msg.type === 'PING') {
      this._sendJson(client.ws, {
        type: 'PONG',
        t0: msg.t0,
        t1: this.getStreamClockMs()
      });
      if (typeof msg.lastRttMs === 'number') {
        client.rttMs = Math.round(msg.lastRttMs);
      }
      return;
    }

    if (msg.type === 'PREFER_TRANSPORT') {
      if (msg.transport === 'ws' || client.isTunneled) {
        client.transport = 'ws';
        client.udpPort = 0;
      } else if (msg.transport === 'udp' && Number.isInteger(msg.udpPort) && msg.udpPort>=1024 && msg.udpPort<=65535) {
        client.udpPort = Number(msg.udpPort);
        client.transport = 'udp';
      }
      this._emitState();
      return;
    }

    if (msg.type === 'MIC_STATUS') {
      client.micActive = Boolean(msg.active);
      if (!this._hasMicClients()) {
        this._stopPlayback();
      }
      this._emitState();
    }
  }

  _hasMicClients() {
    for (const c of this.clients.values()) {
      if (c.micActive) return true;
    }
    return false;
  }

  _handleUdpAudio(buf, rinfo) {
    if (buf.length >= 20 && buf[0] === 0x01 && buf[1] === 0x01) return; // STUN response handled by stun.js
    if (buf.length < 16) return;
    try{
      const reg=JSON.parse(buf);
      const c=this.clients.get(reg.clientId);
      if(!c?.authenticated||!reg.proof)return;
      const msg=JSON.parse(c.ws.session.open(Buffer.from(reg.proof,'base64')));
      if(msg.type!=='UDP_REGISTER'||msg.clientId!==c.id)return;
        if((c.isTunneled||msg.p2p)&&!this.direct)return;
      c.ip=rinfo.address;c.udpPort=rinfo.port;c.transport=msg.p2p?'p2p-udp':'udp';this._emitState();
    }catch{}
  }

  _handleIncomingClientAudio(client, buf) {
    const parsed = parseAudioPacket(buf);
    if (!parsed) return;
    this._handleDecodedClientAudio(client, parsed);
  }

  _handleDecodedClientAudio(client, parsed) {
    if (!client.micActive) {
      client.micActive = true;
      this._emitState();
    }
    const pcm = parsed.pcm48Stereo;
    if (this.playClientAudioOnPc) {
      this._ensurePlayback();
      if (this.playProc && this.playProc.stdin && !this.playProc.stdin.destroyed) {
        const buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        this.playProc.stdin.write(buf);
      }
    }
    if (this.relayClientAudioToRoom) {
      // Slice into 5ms chunks (480 samples = 240 stereo frames) for mixing
      const samplesPer5ms = 480;
      for (let off = 0; off + samplesPer5ms <= pcm.length; off += samplesPer5ms) {
        this.clientMixQueue.push({
          fromClientId: client.id,
          samples: pcm.subarray(off, off + samplesPer5ms)
        });
      }
      while (this.clientMixQueue.length > 40) {
        this.clientMixQueue.shift();
      }
    }
  }

  _ensurePlayback() {
    if (this.playProc) return;
    const args = [
      '--play',
      '--device', this.playbackDeviceId || 'default',
      '--rate', '48000',
      '--channels', '2'
    ];
    this.playProc = spawn(this.enginePath, args, {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe']
    });
    this.playProc.stdin.on('error',()=>{});this.playProc.on('error',err=>this.emit('log',err.message));
    this.playProc.on('exit', () => {
      this.playProc = null;
    });
    this.playProc.stderr.on('data', (d) => {
      this.emit('log', `[Play] ${d.toString('utf8').trim()}`);
    });
  }

  _stopPlayback() {
    if (this.playProc) {
      try {
        this.playProc.stdin.end();
        this.playProc.kill('SIGTERM');
      } catch {}
      this.playProc = null;
    }
  }

  _startCapture() {
    this.loopbackQueue = [];
    this.micQueue = [];

    if (this.sourceMode === 'loopback' || this.sourceMode === 'both') {
      this.loopbackProc = this._spawnCapture('loopback', this.renderDeviceId, this.loopbackQueue);
    }
    if (this.sourceMode === 'mic' || this.sourceMode === 'both') {
      this.micProc = this._spawnCapture('mic', this.captureDeviceId, this.micQueue);
    }
  }

  _spawnCapture(mode, deviceId, queue) {
    const args = [
      '--capture',
      '--mode', mode,
      '--device', deviceId || 'default',
      '--rate', '48000',
      '--channels', '2'
    ];
    const proc = spawn(this.enginePath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const chunkBytes = 240 * 2 * 2; // 5ms 48kHz stereo Int16 = 960 bytes
    let remainder = Buffer.alloc(0);

    proc.stdout.on('data', (chunk) => {
      if (!this.running || this[mode+"Proc"]!==proc) return;
      this.captureFailures[mode]=0;
      const combined = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
      let offset = 0;
      while (offset + chunkBytes <= combined.length) {
        const slice = combined.subarray(offset, offset + chunkBytes);
        const copy = Buffer.allocUnsafe(chunkBytes);
        slice.copy(copy);
        queue.push(new Int16Array(copy.buffer, copy.byteOffset, chunkBytes / 2));
        offset += chunkBytes;
      }
      remainder = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);

      // Keep capture queue ultra-tight (max 30ms)
      while (queue.length > 6) queue.shift();
      this._drainCaptureQueues();
    });

    const retry = () => {
      if (!this.running || this[mode+'Proc']!==proc || proc.retrying) return;
      proc.retrying = true;
      if ((this.captureFailures[mode]=(this.captureFailures[mode]||0)+1)>3) {
        this.emit('log','Capture failed. Check your audio device and restart the broadcast.');
        this.stop();
        return;
      }
      this.emit('log',`Capture (${mode}) interrupted, retrying...`);
      setTimeout(() => {
        if (this.running && this[mode+'Proc']===proc) {
          this._stopCapture();
          this._startCapture();
        }
      }, 700);
    };
    proc.stderr.on('data', d => {
      const msg=d.toString('utf8').trim();
      if (msg.includes('DEVICE_INVALIDATED')) retry();
      else this.emit('log', `[Capture:${mode}] ${msg}`);
    });
    proc.on('error',retry);
    proc.on('exit',retry);

    return proc;
  }

  _stopCapture() {
    if (this.loopbackProc) {
      try { this.loopbackProc.kill('SIGTERM'); } catch {}
      this.loopbackProc = null;
    }
    if (this.micProc) {
      try { this.micProc.kill('SIGTERM'); } catch {}
      this.micProc = null;
    }
    this.loopbackQueue = [];
    this.micQueue = [];
  }

  _drainCaptureQueues() {
    if (this.sourceMode === 'loopback') {
      while (this.loopbackQueue.length > 0) {
        const chunk = this.loopbackQueue.shift();
        this._process5msChunk(chunk, null);
      }
    } else if (this.sourceMode === 'mic') {
      while (this.micQueue.length > 0) {
        const chunk = this.micQueue.shift();
        this._process5msChunk(null, chunk);
      }
    } else {
      // 'both': wait until both have a chunk, or drain if one falls far behind
      while (this.loopbackQueue.length > 0 && (this.micQueue.length > 0 || this.loopbackQueue.length > 6)) {
        const lb = this.loopbackQueue.shift();
        const mc = this.micQueue.length > 0 ? this.micQueue.shift() : null;
        this._process5msChunk(lb, mc);
      }
    }
  }

  _process5msChunk(lbSamples, mcSamples) {
    const sampleCount = 480; // 240 stereo frames * 2
    const mixed = new Int16Array(sampleCount);
    const clientMix = this.clientMixQueue.length > 0 ? this.clientMixQueue.shift() : null;

    let maxAbs = 0;
    if (!this.masterMute) {
      for (let i = 0; i < sampleCount; i++) {
        let v = 0;
        if (lbSamples) v += lbSamples[i] * this.systemGain;
        if (mcSamples) v += mcSamples[i] * this.micGain;
        if (clientMix) v += clientMix.samples[i];
        const abs=Math.abs(v);
        const iv=abs<30000?Math.round(v):Math.sign(v)*Math.round(30000+2767*Math.tanh((abs-30000)/2767));
        mixed[i] = iv;
        const a = iv < 0 ? -iv : iv;
        if (a > maxAbs) maxAbs = a;
      }
    }

    // Meter UI update ~25fps (every 8th 5ms chunk = 40ms)
    this.meterCounter++;
    if ((this.meterCounter % 8) === 0) {
      const meter = computeMeterAndSpectrum(mixed, 2);
      this.emit('meter', meter);
    }

    if (maxAbs <= 2) {
      this.silentStreak++;
    } else {
      this.silentStreak = 0;
    }

    const preset=this.getPreset();
    if(this.framePreset!==preset.id){this.accumPcm=[];this.framePreset=preset.id}
    const chunksNeeded = Math.max(1, (preset.frameMs / 5) | 0);
    this.accumPcm.push(mixed);

    if (this.accumPcm.length < chunksNeeded) return;

    // Concatenate chunks into one frame
    const total48Stereo = new Int16Array(chunksNeeded * sampleCount);
    for (let c = 0; c < chunksNeeded; c++) {
      total48Stereo.set(this.accumPcm[c], c * sampleCount);
    }
    this.accumPcm = [];

    if (this.clients.size === 0) {
      this.seq = (this.seq + 1) >>> 0;
      return;
    }

    const pcmTarget = convertPcmFormat(total48Stereo, 2, 48000, preset.channels, preset.sampleRate);
    const frameCount = (pcmTarget.length / preset.channels) | 0;

    let flags = 0;
    let payload;
    // After 300ms of pure digital silence (60 x 5ms), emit lightweight 16B silence packets
    if (this.silentStreak >= 60) {
      flags |= FLAG_SILENCE;
      payload = Buffer.alloc(0);
      this.adpcmStates = [{ predictor: 0, stepIndex: 0 }, { predictor: 0, stepIndex: 0 }];
    } else if(preset.codec===3){
      if(!this.opus){const Opus=require('opusscript');this.opus=new Opus(48000,2,Opus.Application.AUDIO);this.opus.setBitrate(112000)}
      payload=this.opus.encode(Buffer.from(pcmTarget.buffer,pcmTarget.byteOffset,pcmTarget.byteLength),frameCount);
    } else if (preset.codec === CODEC_PCM) {
      payload = Buffer.from(pcmTarget.buffer, pcmTarget.byteOffset, pcmTarget.byteLength);
    } else {
      payload = encodeImaAdpcm(pcmTarget, preset.channels, this.adpcmStates);
    }

    const pkt = buildAudioPacket({
      codec: preset.codec,
      channels: preset.channels,
      sampleRate: preset.sampleRate,
      frameCount,
      seq: this.seq,
      timestampMs: this.getStreamClockMs(),
      flags,
      payload
    });
    this.seq = (this.seq + 1) >>> 0;

    for(const client of this.clients.values()){
      if(!client.authenticated||client.muted||client.ws.readyState!==WebSocket.OPEN)continue;
      if(client.transport==='ws'&&client.ws.bufferedAmount>24576)continue;
      const encrypted=client.ws.session.seal(pkt);
      if(client.udpPort&&client.transport!=='ws'&&this.udpSocket){
        this.udpSocket.send(encrypted,client.udpPort,client.ip,err=>{if(err)client.transport='ws'});
      }else client.ws.send(encrypted);
      this._bytesWindow+=encrypted.length;
    }
  }

  _sendJson(ws,obj){
    if(ws?.session&&ws.readyState===WebSocket.OPEN)ws.send(ws.session.seal(JSON.stringify(obj)));
  }
  _broadcastJson(obj){for(const c of this.clients.values())if(c.authenticated)this._sendJson(c.ws,obj)}

  getState() {
    const interfaces = getLocalNetworkInterfaces();
    const clients = [];
    for (const c of this.clients.values()) {
      if(!c.authenticated&&!c.pending)continue;
      clients.push({pending:!!c.pending,delay:c.delay,
        id: c.id,
        name: c.name,
        platform: c.platform,
        ip: c.ip,
        transport: c.transport === 'p2p-udp' ? 'p2p-udp' : (c.isTunneled ? 'wss-internet' : c.transport),
        volume: c.volume,
        muted: c.muted,
        rttMs: c.rttMs,
        micActive: c.micActive,
        joinedAt: c.joinedAt
      });
    }

    return {
      running: this.running,
      roomName: this.roomName,
      roomPin:this.roomPin,approval:this.approval,
      wsPort: this.wsPort,
      udpAudioPort: this.udpAudioPort,
      sourceMode: this.sourceMode,
      renderDeviceId: this.renderDeviceId,
      captureDeviceId: this.captureDeviceId,
      playbackDeviceId: this.playbackDeviceId,
      qualityId: this.qualityId,
      preset: this.getPreset(),
      presets: Object.values(QUALITY_PRESETS),
      systemGain: this.systemGain,
      micGain: this.micGain,
      masterMute: this.masterMute,
      playClientAudioOnPc: this.playClientAudioOnPc,
      relayClientAudioToRoom: this.relayClientAudioToRoom,
      interfaces,
      primaryIp: interfaces[0] ? interfaces[0].address : '127.0.0.1',
      clients,
      bytesPerSecOut: this.bytesPerSecOut
    };
  }

  _emitState() {
    this.emit('state', this.getState());
  }
}

module.exports = { AudioHost, QUALITY_PRESETS, DISCOVERY_PORT, UDP_AUDIO_PORT, DEFAULT_WS_PORT };
