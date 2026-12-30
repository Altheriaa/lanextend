'use strict';

const os = require('os');

const VIRTUAL_ADAPTER_RE =
  /(vEthernet|WSL|Hyper-V|VirtualBox|VMware|VMnet|Docker|Loopback|Pseudo|Tailscale|ZeroTier|Hamachi|Radmin|OpenVPN|WireGuard|TAP-|TAP |TUN|VPN|NordLynx|Bluetooth|vboxnet|utun|npcap)/i;

function ipv4ToInt(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

function inRange(ip, base, maskBits) {
  const a = ipv4ToInt(ip);
  const b = ipv4ToInt(base);
  if (a === null || b === null) return false;
  const mask = maskBits === 0 ? 0 : (~0 << (32 - maskBits)) >>> 0;
  return (a & mask) >>> 0 === (b & mask) >>> 0;
}

function isPrivateIPv4(ip) {
  return inRange(ip, '10.0.0.0', 8) || inRange(ip, '172.16.0.0', 12) || inRange(ip, '192.168.0.0', 16);
}

/**
 * Daftar IPv4 non-internal, diurutkan: adapter fisik 192.168.x.x → 10.x.x.x → lainnya.
 * Adapter virtual (Docker/WSL/Hyper-V/VPN) dan 172.16–31.x.x ditandai `isVirtual`.
 */
function getLanAddresses() {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const e of entries || []) {
      const family = typeof e.family === 'string' ? e.family : e.family === 4 ? 'IPv4' : 'IPv6';
      if (family !== 'IPv4' || e.internal) continue;
      const linkLocal = inRange(e.address, '169.254.0.0', 16);
      const virtualByName = VIRTUAL_ADAPTER_RE.test(name);
      const dockerRange = inRange(e.address, '172.16.0.0', 12);
      const isVirtual = virtualByName || dockerRange;
      let score = 0;
      if (inRange(e.address, '192.168.0.0', 16)) score = 300;
      else if (inRange(e.address, '10.0.0.0', 8)) score = 200;
      else if (dockerRange) score = 100;
      if (isVirtual) score -= 250;
      if (linkLocal) score = -500;
      if (/^(Ethernet|Wi-?Fi|WLAN|eth|en|wlan)/i.test(name) && !virtualByName) score += 20;

      const tags = [];
      if (isVirtual) tags.push('Virtual');
      if (linkLocal) tags.push('Link-local');
      list.push({
        name,
        address: e.address,
        isVirtual: isVirtual || linkLocal,
        score,
        label: `${e.address} — ${name}${tags.length ? ` (${tags.join(', ')})` : ''}`,
      });
    }
  }
  list.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  if (list.length) list[0].recommended = !list[0].isVirtual;
  return list.map(({ score, ...rest }) => rest);
}

/** True jika alamat remote berasal dari jaringan lokal (LAN / loopback / link-local). */
function isLanAddress(remote) {
  if (!remote) return false;
  let addr = String(remote).trim();
  if (addr.startsWith('::ffff:')) addr = addr.slice(7);
  if (addr === '::1' || addr === '127.0.0.1' || inRange(addr, '127.0.0.0', 8)) return true;
  if (addr.includes(':')) {
    const lower = addr.toLowerCase();
    return lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd');
  }
  return isPrivateIPv4(addr) || inRange(addr, '169.254.0.0', 16);
}

module.exports = { getLanAddresses, isLanAddress, isPrivateIPv4 };
