'use strict';

const crypto = require('crypto');

const STUN_SERVERS = [
  { host: 'stun.l.google.com', port: 19302 },
  { host: 'stun.cloudflare.com', port: 3478 }
];

function buildStunBindingRequest(txId) {
  const req = Buffer.alloc(20);
  req.writeUInt16BE(0x0001, 0);
  req.writeUInt16BE(0x0000, 2);
  req.writeUInt32BE(0x2112A442, 4);
  txId.copy(req, 8);
  return req;
}

function parseStunBindingResponse(msg) {
  if (!msg || msg.length < 20) return null;
  if (msg.readUInt16BE(0) !== 0x0101) return null;
  let off = 20;
  while (off + 4 <= msg.length) {
    const type = msg.readUInt16BE(off);
    const len = msg.readUInt16BE(off + 2);
    if (off + 4 + len > msg.length) break;
    if (type === 0x0020 && len >= 8 && msg[off + 5] === 0x01) {
      const port = msg.readUInt16BE(off + 6) ^ 0x2112;
      const ip = [
        msg[off + 8] ^ 0x21,
        msg[off + 9] ^ 0x12,
        msg[off + 10] ^ 0xA4,
        msg[off + 11] ^ 0x42
      ].join('.');
      return { ip, port };
    }
    if (type === 0x0001 && len >= 8 && msg[off + 5] === 0x01) {
      const port = msg.readUInt16BE(off + 6);
      const ip = [msg[off + 8], msg[off + 9], msg[off + 10], msg[off + 11]].join('.');
      return { ip, port };
    }
    off += 4 + ((len + 3) & ~3);
  }
  return null;
}

/**
 * Discover external mapped IP:port on an existing bound dgram UDP socket.
 */
function queryStunOnSocket(udpSocket, timeoutMs = 1800) {
  return new Promise((resolve) => {
    if (!udpSocket) return resolve(null);
    const txId = crypto.randomBytes(12);
    const req = buildStunBindingRequest(txId);
    let done = false;

    const cleanup = () => {
      udpSocket.removeListener('message', onMsg);
      clearTimeout(timer);
    };

    const onMsg = (msg) => {
      if(!msg.subarray(8,20).equals(txId))return;
      const parsed = parseStunBindingResponse(msg);
      if (parsed && !done) {
        done = true;
        cleanup();
        resolve(parsed);
      }
    };

    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        cleanup();
        resolve(null);
      }
    }, timeoutMs);

    udpSocket.on('message', onMsg);
    for (const srv of STUN_SERVERS) {
      try { udpSocket.send(req, srv.port, srv.host); } catch {}
    }
  });
}

module.exports = { queryStunOnSocket, parseStunBindingResponse };
