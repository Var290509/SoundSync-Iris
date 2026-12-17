'use strict';

const os = require('os');
const { execFile } = require('child_process');

function scoreInterface(name, address) {
  const lower = (name || '').toLowerCase();
  if (lower.includes('wsl') || lower.includes('hyper-v') || lower.includes('vethernet') ||
      lower.includes('vmware') || lower.includes('virtualbox') || lower.includes('vbox') ||
      lower.includes('docker')) {
    return 10;
  }
  if (lower.includes('wi-fi') || lower.includes('wifi') || lower.includes('wlan')) {
    return 100;
  }
  if (lower.includes('local area connection*')) {
    return 95;
  }
  if (lower.includes('ethernet')) {
    return 90;
  }
  if (address.startsWith('192.168.')) return 80;
  if (address.startsWith('10.')) return 70;
  if (address.startsWith('172.')) return 50;
  return 40;
}

function getLocalNetworkInterfaces() {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue;
      list.push({
        name,
        address: entry.address,
        netmask: entry.netmask,
        broadcast: computeBroadcast(entry.address, entry.netmask),
        score: scoreInterface(name, entry.address)
      });
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

function computeBroadcast(ip, netmask) {
  try {
    const ipParts = ip.split('.').map(Number);
    const maskParts = netmask.split('.').map(Number);
    if (ipParts.length !== 4 || maskParts.length !== 4) return '255.255.255.255';
    return ipParts.map((p, i) => (p | (~maskParts[i] & 255))).join('.');
  } catch {
    return '255.255.255.255';
  }
}

function checkFirewallRuleExists() {
  return new Promise((resolve) => {
    execFile('netsh', ['advfirewall', 'firewall', 'show', 'rule', 'name=SoundSync TCP 48102'], {
      timeout: 5000,
      windowsHide: true
    }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(Boolean(stdout && stdout.includes('SoundSync TCP 48102')));
    });
  });
}

function allowFirewallPorts(wsPort, udpAudioPort, udpDiscoveryPort, appExePath) {
  return new Promise((resolve) => {
    const cmds = [
      `netsh advfirewall firewall delete rule name="SoundSync TCP ${wsPort}"`,
      `netsh advfirewall firewall add rule name="SoundSync TCP ${wsPort}" dir=in action=allow protocol=TCP localport=${wsPort} profile=private`,
      `netsh advfirewall firewall delete rule name="SoundSync UDP Audio"`,
      `netsh advfirewall firewall add rule name="SoundSync UDP Audio" dir=in action=allow protocol=UDP localport=${udpAudioPort},${udpDiscoveryPort} profile=private`
    ];
    const joined = cmds.join(' & ');
    execFile('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Start-Process cmd.exe -ArgumentList '/c ${joined.replace(/'/g, "''")}' -Verb RunAs -Wait`
    ], { timeout: 45000 }, async (err) => {
      if (err) {
        resolve({ ok: false, error: err.message });
      } else {
        const exists = await checkFirewallRuleExists();
        resolve({ ok: exists });
      }
    });
  });
}

module.exports = {
  getLocalNetworkInterfaces,
  checkFirewallRuleExists,
  allowFirewallPorts
};
