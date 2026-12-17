'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');
const EventEmitter = require('node:events');

// https://github.com/cloudflare/cloudflared/releases/tag/2026.11.2
const SHA256 = '555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113';

class TunnelManager extends EventEmitter {
  constructor(appDataDir) {
    super();
    this.appDataDir = appDataDir;
    this.generation = 0;
    this.proc = null;
    this.status = 'idle';
    this.lastError = null;
    this._clearLink();
  }

  _clearLink() {
    this.publicUrl = this.wssUrl = this.slug = this.provider = null;
    this.verified = false;
  }

  _status(status, message) {
    this.status = status;
    const state = { status, verified:this.verified, publicUrl:this.publicUrl, wssUrl:this.wssUrl,
      slug:this.slug, provider:this.provider, message };
    this.emit('status', state);
    return state;
  }

  async ensureCloudflared() {
    // Use only the pinned helper, never a binary found on PATH or an unverified download.
    const packaged = process.resourcesPath && __dirname.includes('app.asar');
    const dir = packaged ? path.join(process.resourcesPath,'bin') : path.resolve(__dirname,'../native');
    const file = path.join(dir,'cloudflared.exe');
    const hash = crypto.createHash('sha256');
    for await (const part of fs.createReadStream(file)) hash.update(part);
    if (hash.digest('hex') !== SHA256) throw Error('Cloudflare helper integrity check failed');
    return file;
  }

  async _verifyRoom(host, signal) {
    if (!this.roomId) return false;
    const response = await fetch('https://'+host+'/health',{
      signal:AbortSignal.any([signal,AbortSignal.timeout(4000)]),redirect:'error',cache:'no-store'
    });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
      await response.body?.cancel();
      return false;
    }
    const room = await response.json();
    return room.app==='SoundSync' && room.ok===true && room.roomId===this.roomId;
  }

  async start(localPort, roomId, route='standard') {
    this.stop();
    this.route=route;
    this.roomId = roomId;
    if (!Number.isInteger(localPort) || localPort<1 || localPort>65535) throw Error('Invalid broadcast port');
    const generation = this.generation;
    const current = () => generation === this.generation;
    this._status('starting','Connecting Anywhere…');
    const alternate=route==='lhr';
    let helperVerified = false;
    if (!alternate) try {
      const file = await this.ensureCloudflared();
      if (!current()) return null;
      helperVerified = true;
      const env = {...process.env};
      // Keep a system-wide named tunnel's credentials and options out of Quick Tunnels.
      for (const key of Object.keys(env)) if (/^(TUNNEL_|CLOUDFLARED_)/i.test(key)) delete env[key];
      const args = ['tunnel','--config',path.join(path.dirname(file),'quick-tunnel.yml'),
        '--no-autoupdate','--protocol','http2','--url','http://127.0.0.1:'+localPort];
      return await this._connect('cloudflare',file,args,localPort,env);
    } catch {
      if (!current()) return null;
    }

    const ssh = path.join(process.env.SystemRoot || 'C:\\Windows','System32','OpenSSH','ssh.exe');
    if (fs.existsSync(ssh)) {
      this._status('starting',alternate?'Connecting via localhost.run…':'Trying the alternate Anywhere route…');
      try {
        fs.mkdirSync(this.appDataDir,{recursive:true});
        const knownHosts = path.join(this.appDataDir,'known_hosts').replace(/\\/g,'/');
        const args = ['-F','none','-T','-o','StrictHostKeyChecking=accept-new',
          '-o','UserKnownHostsFile="'+knownHosts+'"','-o','BatchMode=yes',
          '-o','IdentitiesOnly=yes','-o','IdentityAgent=none','-o','IdentityFile=none',
          '-o','ConnectTimeout=8','-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=20',
          '-o','ServerAliveCountMax=3','-R','80:127.0.0.1:'+localPort,alternate?'nokey@localhost.run':'iris@serveo.net'];
        return await this._connect(alternate?'lhr':'serveo',ssh,args,localPort,process.env);
      } catch {
        if (!current()) return null;
      }
    }
    this.lastError = alternate
      ? (fs.existsSync(ssh)?'localhost.run could not connect. Try the standard route or share locally.':'The alternate route requires Windows OpenSSH. Try the standard route.')
      : helperVerified
      ? 'Anywhere could not connect. Local sharing is still on. Check your internet connection or try another network.'
      : 'The bundled Anywhere helper is missing or damaged. Reopen a fresh copy of Iris. Local sharing is still on.';
    this._status('error',this.lastError);
    throw Error(this.lastError);
  }

  _connect(provider, file, args, port, env) {
    const generation = this.generation;
    const cloud = provider === 'cloudflare';
    return new Promise((resolve,reject) => {
      const proc = this.proc = spawn(file,args,{windowsHide:true,stdio:['ignore','pipe','pipe'],env});
      let connected = false, done = false, registered = !cloud, host = null, readyTimer, recheck;
      const controller = new AbortController();
      const buffers = {stdout:'',stderr:''};
      const timeout = setTimeout(()=>finish('timeout'),cloud ? 30000 : 12000);
      const finish = reason => {
        if (done) return;
        done = true;
        controller.abort();
        clearTimeout(timeout);
        clearTimeout(readyTimer);
        clearTimeout(recheck);
        if (this.proc===proc) {this.proc=null;this.cancel=null;}
        if (reason!=='exit') {try {proc.kill();}catch {}}
        if (generation!==this.generation) return resolve(null);
        if (!connected) return reject(Error(provider+' '+reason));
        this._clearLink();
        this.lastError = 'Anywhere disconnected. Retrying in 5 seconds…';
        this.retry = setTimeout(()=>{
          if (generation===this.generation) this.start(port,this.roomId,this.route).catch(()=>{});
        },5000);
        this._status('retrying',this.lastError);
      };
      this.cancel = ()=>finish('cancel');
      const read = (key,chunk) => {
        if (done || connected || generation!==this.generation) return;
        const log = buffers[key] = (buffers[key]+chunk.toString('utf8')).slice(-16384).replace(/\x1b\[[0-9;]*m/g,'');
        const match = cloud
          ? log.match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)(?=[\s/|]|$)/i)
          : provider==='lhr'
            ? log.match(/https:\/\/([a-z0-9-]+\.lhr\.life)(?=[\s/]|$)/i)
            : log.match(/https:\/\/([a-z0-9.-]+\.(?:serveousercontent\.com|serveo\.net))(?=[\s/]|$)/i);
        if (match) host=match[1].toLowerCase();
        if (cloud && /Registered tunnel connection/i.test(log)) registered=true;
        if (!host || !registered || readyTimer) return;
        // Allow brief DNS propagation, even if URL and registration arrived out of order.
        clearTimeout(timeout);
        this._status('starting','Checking the public link…');
        readyTimer = setTimeout(async()=>{
          if (done || generation!==this.generation) return;
          const checked = await this._verifyRoom(host,controller.signal).catch(()=>false);
          if (done || generation!==this.generation) return;
          this.verified = checked;
          connected=true;
          this.lastError=null;
          this.provider=provider;
          this.slug=cloud?host.split('.')[0]:host;
          this.publicUrl='https://'+host;
          this.wssUrl='wss://'+host;
          if (!checked && this.roomId) {
            recheck=setTimeout(async()=>{
              const ok=await this._verifyRoom(host,controller.signal).catch(()=>false);
              if (!done && generation===this.generation && ok) {
                this.verified=true;
                this._status('connected','Anywhere link verified.');
              }
            },15000);
          }
          resolve(this._status('connected',checked ? 'Anywhere link verified.' :
            'This network could not verify the link. Try it on another network or share locally.'));
        },cloud ? 4500 : 500);
      };
      proc.stdout.on('data',data=>read('stdout',data));
      proc.stderr.on('data',data=>read('stderr',data));
      proc.once('error',()=>finish('error'));
      proc.once('exit',()=>finish('exit'));
    });
  }

  stop() {
    ++this.generation;
    clearTimeout(this.retry);
    this.cancel?.();
    this.lastError=null;
    this._clearLink();
    this._status('idle');
  }
}

module.exports = { TunnelManager };
