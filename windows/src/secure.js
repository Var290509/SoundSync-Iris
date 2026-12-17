'use strict';
// Fresh P-256 keypair on each connection. First encrypted record proves the room secret.
const crypto = require('node:crypto');
class Session {
  constructor() {
    this.local=crypto.createECDH('prime256v1');
    this.pub=this.local.generateKeys('base64');
    this.count=0; this.seen=new Set(); this.high=0;
  }
  pair(peer, pin, server=false){
    if(!pin || typeof peer!=='string'||peer.length!==88) throw Error('Pairing failed');
    const secret=this.local.computeSecret(Buffer.from(peer,'base64'));
    const transcript=['Iris/2',server?this.pub:peer,server?peer:this.pub].join('|');
    const root=crypto.createHmac('sha256',Buffer.from(pin.trim())).update(secret).update(transcript).digest();
    const derive=name=>crypto.createHmac('sha256',root).update(name).digest();
    this.out=derive(server?'host':'listener');this.in=derive(server?'listener':'host');
    this.local=null;
  }
  seal(input){
    const nonce=Buffer.alloc(12);nonce.writeUInt32BE(++this.count,8);
    const c=crypto.createCipheriv('aes-256-gcm',this.out,nonce);
    return Buffer.concat([nonce,c.update(input),c.final(),c.getAuthTag()]);
  }
  open(bytes){
    if(bytes.length<29||bytes.length>65536||!this.in)throw Error('Invalid record');
    const seq=bytes.readUInt32BE(8);
    if(!seq||seq<=this.high-1024||this.seen.has(seq))throw Error('Stale record');
    const d=crypto.createDecipheriv('aes-256-gcm',this.in,bytes.subarray(0,12));
    d.setAuthTag(bytes.subarray(-16));
    const payload=Buffer.concat([d.update(bytes.subarray(12,-16)),d.final()]);
    this.high=Math.max(seq,this.high);this.seen.add(seq);
    if(this.seen.size>1280)for(const n of this.seen)if(n<=this.high-1024)this.seen.delete(n);
    return payload;
  }
}
module.exports={Session};
