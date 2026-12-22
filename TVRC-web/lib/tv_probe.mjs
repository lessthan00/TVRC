import dgram from 'node:dgram';
import { execFile } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const COMMON_ADB_PORTS = [5555, 5556, 5557, 4444, 5858, 6666, 7575];
const HINT_PORTS = [
  { port: 8008, label: 'Google Cast', isMedia: true },
  { port: 8009, label: 'Cast TLS', isMedia: true },
  { port: 6095, label: '小米电视', isMedia: true },
  { port: 7000, label: 'AirPlay', isMedia: true },
  { port: 8060, label: 'Roku', isMedia: true },
  { port: 9100, label: '打印机', isMedia: false },
  { port: 554, label: '摄像头', isMedia: false },
  { port: 445, label: 'SMB/共享', isMedia: false },
  { port: 22, label: 'SSH', isMedia: false },
  { port: 3389, label: '远程桌面', isMedia: false },
  { port: 80, label: 'Web', isMedia: false },
  { port: 443, label: 'HTTPS', isMedia: false },
];

const TV_VENDOR_RE = /xiaomi|beijing xiaomi|sony|tcl|hisense|skyworth|changhong|konka|haier|dangbei|xgimi|jmgo|samsung|lg electronics|philips|sharp|panasonic|roku|amazon|google|apple|amlogic|mstar|realtek/i;

const OUI_PATHS = ['/usr/share/ieee-data/oui.txt', '/usr/share/misc/oui.txt'];
let cachedOuiMap = null;

function loadOuiMap() {
  if (cachedOuiMap) return cachedOuiMap;
  const map = new Map();
  for (const p of OUI_PATHS) {
    try {
      if (!fs.existsSync(p)) continue;
      const content = fs.readFileSync(p, 'utf8');
      for (const line of content.split(/\r?\n/)) {
        const m = line.match(/^([0-9A-Fa-f]{6})\s+\(base 16\)\s+(.+)$/);
        if (m) {
          map.set(m[1].toUpperCase(), m[2].trim());
        }
      }
      if (map.size > 0) break;
    } catch {
      // ignore missing/unreadable file
    }
  }
  cachedOuiMap = map;
  return map;
}

export function isRandomizedMac(mac = '') {
  const clean = String(mac || '').replace(/[^0-9A-Fa-f]/g, '');
  if (clean.length < 2) return false;
  const firstByte = parseInt(clean.slice(0, 2), 16);
  return Number.isFinite(firstByte) && (firstByte & 0x02) !== 0;
}

export function lookupMacVendor(mac = '') {
  if (!mac) return '';
  if (isRandomizedMac(mac)) return '';
  const clean = String(mac).replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  if (clean.length < 6) return '';
  return loadOuiMap().get(clean.slice(0, 6)) || '';
}

function shortenVendor(raw = '') {
  if (!raw) return '';
  return raw
    .replace(/\b(Co\.,?\s*Ltd\.?|Inc\.?|Corp\.?|Corporation|Electronics|Technology|Technologies|Communications|Holdings|Limited|Group|International|S\.?A\.?|GmbH)\b/gi, '')
    .replace(/[.,]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
}

const STATE_NAMES = {
  0: '无',
  1: '已停止',
  2: '暂停',
  3: '播放中',
  4: '快进',
  5: '快退',
  6: '缓冲中',
  7: '出错',
  8: '连接中',
};

const MEDIA_EXT_RE = /\.(mp4|mkv|webm|mov|avi|ts|m4v|m2ts|mpg|mpeg|rmvb|flv)$/i;
const TV_LOCAL_SCHEME = 'tv-local:';
const LOCAL_FOLDERS = ['/sdcard/Movies/', '/sdcard/Download/', '/sdcard/DCIM/'];
const REMOVABLE_ROOT_RE = /^\/(?:storage|mnt\/media_rw|mnt\/mnt_usb|mnt\/usb_storage)\/(?!(?:emulated|self|enc_emulated)\/)[^/]+\//;
const VENDOR_ROOT_RE = /^\/(?:mnt|storage)\/(?:(?:usb|udisk)[A-Za-z0-9_-]*|sd[a-z][0-9]+)\//i;

/**
 * Port of TvLocalMedia.allowed(path)
 */
export function isAllowedLocalPath(filePath = '') {
  const p = String(filePath || '');
  if (!p.startsWith('/') || !MEDIA_EXT_RE.test(p)) return false;
  if (p.split('/').some((seg) => seg === '.' || seg === '..')) return false;
  return (
    LOCAL_FOLDERS.some((f) => p.startsWith(f)) ||
    REMOVABLE_ROOT_RE.test(p) ||
    VENDOR_ROOT_RE.test(p)
  );
}

export function buildTvLocalUri(tvHost, tvPort, filePath) {
  const encodedPath = String(filePath)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${TV_LOCAL_SCHEME}//${tvHost}:${tvPort}${encodedPath}`;
}

/**
 * Validates tv-local:// URI belongs to current TV address and allowed storage path,
 * returning safe file:// URI for mpv.
 */
export function resolveTvLocalPlaybackUrl(source, tvHost, tvPort) {
  let uri;
  try {
    uri = new URL(String(source || ''));
  } catch {
    return null;
  }
  if (uri.protocol !== TV_LOCAL_SCHEME) return null;
  const decodedPath = decodeURIComponent(uri.pathname || '');
  if (uri.hostname !== tvHost || Number(uri.port || 5555) !== Number(tvPort)) {
    return { error: `该本地视频绑定于 ${uri.host}，与当前电视 ${tvHost}:${tvPort} 不一致，请重新扫描` };
  }
  if (!isAllowedLocalPath(decodedPath)) {
    return { error: `不允许播放的本地路径：${decodedPath}` };
  }
  const encoded = decodedPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return { url: `file://${encoded}` };
}

export function parseLocalMediaScanOutput(rawOutput = '', tvHost = '', tvPort = 5555) {
  const parts = String(rawOutput || '').split('\0');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  const diagnostics = [];
  const files = [];
  const seen = new Set();

  for (const rec of parts) {
    if (!rec) continue;
    if (rec.startsWith('VOLUME:')) {
      diagnostics.push({ kind: 'VOLUME', detail: rec.slice(7) });
      continue;
    }
    if (rec.startsWith('ROOT:')) {
      diagnostics.push({ kind: 'ROOT', detail: rec.slice(5) });
      continue;
    }
    if (rec.startsWith('DENIED:')) {
      diagnostics.push({ kind: 'DENIED', detail: rec.slice(7) });
      continue;
    }
    if (rec.startsWith('SCAN_ERROR:')) {
      diagnostics.push({ kind: 'SCAN_ERROR', detail: rec.slice(11) });
      continue;
    }
    if (!rec.startsWith('/')) continue;
    const filePath = rec.replace(/\/\.\//g, '/');
    if (!isAllowedLocalPath(filePath) || seen.has(filePath)) continue;
    seen.add(filePath);
    const name = filePath.split('/').pop() || filePath;
    const rootMatch = filePath.match(/^(\/[^/]+\/[^/]+)\//);
    const root = rootMatch ? rootMatch[1] : '/';
    files.push({
      path: filePath,
      name,
      root,
      tvAddress: `${tvHost}:${tvPort}`,
      url: tvHost ? buildTvLocalUri(tvHost, tvPort, filePath) : `file://${encodeURI(filePath).replace(/#/g, '%23').replace(/\?/g, '%3F')}`,
    });
    if (files.length >= 300) break;
  }

  return { files, diagnostics };
}

/**
 * Port of tvrc.core.media.MediaSessionProbe
 * Parses `dumpsys media_session` output for the target package (e.g. is.xyz.mpv).
 */
export function parseMediaSession(dump = '', targetPackage = 'is.xyz.mpv') {
  if (!dump || !String(dump).trim()) return null;
  const sessionHeaderRe = /session[^:]*:\s*([A-Za-z0-9_.]+)\//i;
  const altHeaderRe = /^\s*([A-Za-z0-9_.]+)\/\S+.*\buserId=/;
  const pkgHeaderRe = /^\s*package(?:Name)?\s*=\s*([A-Za-z0-9_.]+)\s*$/i;
  const stateRe = /state\s*=\s*(\d+)/i;
  const posRe = /position\s*=\s*(-?\d+)/i;
  const durRe = /(?:android\.media\.metadata\.DURATION|duration)\s*[=:]\s*(\d+)/i;
  const activeRe = /\bactive\b\s*[=: ]\s*(true|false)/i;
  const metaDescRe = /metadata:.*?\bdescription\s*=\s*(.+?)(?:\s+size=\d+|$)/i;
  const metaTitleRe = /(?:android\.media\.metadata\.TITLE|title)\s*[=:]\s*([^\n,]+)/i;

  const sessions = [];
  let current = null;

  const flush = () => {
    if (current) sessions.push(current);
    current = null;
  };

  for (const rawLine of String(dump).split(/\r?\n/)) {
    const pm = rawLine.match(pkgHeaderRe);
    if (pm) {
      if (!current || current.packageName !== pm[1]) {
        flush();
        current = { packageName: pm[1], active: false, playing: false, state: null, stateLabel: '未知', sawState: false, positionMs: null, durationMs: null, title: '' };
      }
      continue;
    }
    const hm = rawLine.match(sessionHeaderRe) || rawLine.match(altHeaderRe);
    if (hm) {
      flush();
      current = { packageName: hm[1], active: false, playing: false, state: null, stateLabel: '未知', sawState: false, positionMs: null, durationMs: null, title: '' };
      continue;
    }
    if (!current) continue;
    const sm = rawLine.match(stateRe);
    if (sm && !current.sawState) {
      const value = Number(sm[1]);
      current.sawState = true;
      current.state = value;
      current.stateLabel = STATE_NAMES[value] || `状态 ${value}`;
      current.playing = value === 3;
      const posm = rawLine.match(posRe);
      if (posm) {
        const pos = Number(posm[1]);
        if (pos >= 0) current.positionMs = pos;
      }
    }
    const dm = rawLine.match(durRe);
    if (dm) {
      const dur = Number(dm[1]);
      if (dur > 0) current.durationMs = dur;
    }
    const am = rawLine.match(activeRe);
    if (am) current.active = am[1].toLowerCase() === 'true';
    if (!current.title) {
      const mt = rawLine.match(metaTitleRe);
      if (mt?.[1] && mt[1].trim() !== 'null') {
        current.title = mt[1].trim();
      } else {
        const md = rawLine.match(metaDescRe);
        if (md?.[1] && md[1].trim() !== 'null') {
          const clean = md[1].replace(/,\s*null\b/g, '').trim();
          if (clean) current.title = clean;
        }
      }
    }
  }
  flush();

  const matching = sessions.filter((s) => s.packageName === targetPackage);
  if (!matching.length) return null;
  return matching.find((s) => s.playing) || matching[0];
}

export function parseProcessAlive(output = '', pkg = 'is.xyz.mpv') {
  const txt = String(output || '');
  if (!txt.trim()) return false;
  // Guard against buggy Android 6.0.1 toybox `pidof <pkg>` dumping all system PIDs (>8 numeric tokens)
  if (/^\d+(\s+\d+)*\s*$/.test(txt.trim())) {
    const pids = txt.trim().split(/\s+/);
    return pids.length > 0 && pids.length <= 8;
  }
  const escapedPkg = String(pkg).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pkgBoundaryRe = new RegExp(`(?:^|\\s)${escapedPkg}(?::[A-Za-z0-9_.-]+)?(?:\\s|$)`);
  return txt
    .split(/\r?\n/)
    .some((line) => !line.includes('grep') && pkgBoundaryRe.test(line));
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Strips leading debug/warning lines emitted by some Android TV ROMs (e.g. Xiaomi MiTV4C
 * prints `argc: 2 \n` before PNG bytes in `screencap -p`).
 */
export function stripPngPrefix(buf) {
  if (!buf || !Buffer.isBuffer(buf) || buf.length < PNG_MAGIC.length) return null;
  const idx = buf.indexOf(PNG_MAGIC);
  if (idx < 0) return null;
  return idx === 0 ? buf : buf.subarray(idx);
}

export function parseForegroundPackage(activityDump = '') {
  const txt = String(activityDump || '');
  const patterns = [
    /(?:mResumedActivity|topResumedActivity|ResumedActivity)[^\n]*?\s([A-Za-z0-9_.]+)\/[^\s}]+/,
    /mCurrentFocus=Window\{[^\n]*?\s([A-Za-z0-9_.]+)\/[^\s}]+/,
    /mFocusedApp=[^\n]*?\s([A-Za-z0-9_.]+)\/[^\s}]+/,
  ];
  for (const re of patterns) {
    const m = txt.match(re);
    if (m?.[1]) return m[1];
  }
  return '';
}

function isPrivateLanIpv4(ip = '') {
  return (
    ip.startsWith('192.168.') ||
    ip.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
}

function getLocalSubnetPrefix() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(ifaces)) {
    const lower = name.toLowerCase();
    // Skip virtual/container/tunnel interfaces so we scan the real home LAN
    if (/^(docker|br-|veth|virbr|tun|tap|meta|clash|wg|tailscale|lo)/.test(lower)) continue;
    for (const info of ifaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal && isPrivateLanIpv4(info.address)) {
        candidates.push({ name, address: info.address });
      }
    }
  }
  // Prefer 192.168.x.x physical home networks
  const picked = candidates.find((c) => c.address.startsWith('192.168.')) || candidates[0];
  if (picked) {
    const parts = picked.address.split('.');
    return { prefix: parts.slice(0, 3).join('.'), selfIp: picked.address, selfLast: Number(parts[3]), iface: picked.name };
  }
  return { prefix: '192.168.1', selfIp: '127.0.0.1', selfLast: -1, iface: '' };
}

function fastTcpProbe(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok ? { ip: host, port, address: `${host}:${port}`, elapsedMs: Date.now() - t0 } : null);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

async function readArpNeighbors(prefix) {
  try {
    const { stdout } = await execFileAsync('ip', ['-4', 'neigh', 'show'], { timeout: 2500 });
    const map = new Map();
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const m = line.match(/^(\d+\.\d+\.\d+\.\d+)\s+dev\s+\S+\s+(?:lladdr\s+([0-9a-fA-F:]+)\s+)?(\w+)/);
      if (!m) continue;
      const [, ip, mac = '', state = ''] = m;
      if (!ip.startsWith(`${prefix}.`) || ip.endsWith('.255')) continue;
      map.set(ip, { ip, mac: mac.toUpperCase(), state: state.toUpperCase() });
    }
    return [...map.values()];
  } catch {
    return [];
  }
}

async function pingHost(ip, timeoutSec = 1) {
  const t0 = Date.now();
  try {
    const { stdout } = await execFileAsync('ping', ['-c', '1', '-W', String(timeoutSec), ip], {
      timeout: (timeoutSec + 1) * 1000,
    });
    const m = String(stdout || '').match(/time[=<]\s*([\d.]+)\s*ms/i);
    return { ok: true, latencyMs: m ? Math.round(Number(m[1])) : Date.now() - t0 };
  } catch {
    return { ok: false, latencyMs: null };
  }
}

async function reverseDns(ip, timeoutMs = 800) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        resolve('');
      }
    }, timeoutMs);
    dns.reverse(ip, (err, hostnames) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err || !Array.isArray(hostnames) || !hostnames[0]) return resolve('');
      resolve(String(hostnames[0]).replace(/\.$/, ''));
    });
  });
}

async function discoverAdbMdns(adbBin) {
  if (!adbBin) return [];
  try {
    const { stdout } = await execFileAsync(adbBin, ['mdns', 'services'], { timeout: 4000 });
    const found = [];
    for (const line of String(stdout || '').split(/\r?\n/)) {
      // Example: adb-123456-abc  _adb-tls-connect._tcp  192.168.10.50:38219
      const m = line.match(/^\s*(\S+)\s+(_adb[^\s]*)\s+(\d+\.\d+\.\d+\.\d+):(\d+)/i);
      if (!m) continue;
      const [, name, svcType, ip, portStr] = m;
      const port = Number(portStr);
      if (!port) continue;
      found.push({
        ip,
        port,
        address: `${ip}:${port}`,
        name: name.replace(/^adb-/, 'Android '),
        source: svcType.includes('tls') ? '无线调试 mDNS' : 'mDNS',
        elapsedMs: 0,
      });
    }
    return found;
  } catch {
    return [];
  }
}

async function fetchSsdpInfo(locationUrl, ip) {
  try {
    const u = new URL(locationUrl);
    // Strict LAN-only guard against SSRF
    if (u.protocol !== 'http:' || u.hostname !== ip || !isPrivateLanIpv4(u.hostname)) return {};
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1200);
    try {
      const res = await fetch(u.toString(), { signal: ctrl.signal });
      if (!res.ok) return {};
      const xml = (await res.text()).slice(0, 65536);
      return {
        name: xml.match(/<friendlyName>([^<]{1,80})<\/friendlyName>/i)?.[1]?.trim() || '',
        model: xml.match(/<modelName>([^<]{1,60})<\/modelName>/i)?.[1]?.trim() || '',
        manufacturer: xml.match(/<manufacturer>([^<]{1,60})<\/manufacturer>/i)?.[1]?.trim() || '',
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return {};
  }
}

function discoverSsdp(prefix, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const found = new Map(); // ip -> { ip, location, server, st }
    let socket;
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      return resolve([]);
    }
    let finished = false;
    const done = async () => {
      if (finished) return;
      finished = true;
      try { socket.close(); } catch {}
      const entries = [...found.values()].slice(0, 24);
      await Promise.all(
        entries.map(async (entry) => {
          const info = entry.location ? await fetchSsdpInfo(entry.location, entry.ip) : {};
          entry.name = info.name || info.model || '';
          entry.model = info.model || '';
          entry.manufacturer = info.manufacturer || '';
          const stLow = `${entry.st} ${entry.server} ${entry.name} ${entry.manufacturer}`.toLowerCase();
          entry.isMedia = /mediarenderer|dial|smarttv|android|cast|dlna|tv|box|xiaomi|sony|tcl|hisense|dangbei|xgimi/.test(stLow);
        })
      );
      resolve(entries);
    };

    const timer = setTimeout(done, timeoutMs);
    socket.on('error', () => {
      clearTimeout(timer);
      done();
    });
    socket.on('message', (msg, rinfo) => {
      const ip = rinfo?.address || '';
      if (!ip.startsWith(`${prefix}.`) || found.has(ip)) return;
      const text = msg.toString('utf8');
      const location = text.match(/^LOCATION:\s*(.+)$/im)?.[1]?.trim() || '';
      const server = text.match(/^SERVER:\s*(.+)$/im)?.[1]?.trim() || '';
      const st = text.match(/^ST:\s*(.+)$/im)?.[1]?.trim() || '';
      found.set(ip, { ip, location, server, st, name: '', isMedia: false });
    });

    const queries = [
      'urn:schemas-upnp-org:device:MediaRenderer:1',
      'urn:dial-multiscreen-org:service:dial:1',
      'ssdp:all',
    ];
    socket.bind(0, () => {
      for (const st of queries) {
        const pkt = Buffer.from(
          [
            'M-SEARCH * HTTP/1.1',
            'HOST: 239.255.255.250:1900',
            'MAN: "ssdp:discover"',
            'MX: 1',
            `ST: ${st}`,
            '',
            '',
          ].join('\r\n')
        );
        socket.send(pkt, 0, pkt.length, 1900, '239.255.255.250', () => {});
      }
    });
  });
}

/**
 * Multi-channel automatic LAN TV discovery with rich fingerprinting & reachability separation:
 * 1. `adb mdns services` (finds Android 11+ wireless debugging dynamic ports)
 * 2. Fast `/24` sweep on port 5555 + multi-port ADB & device-hint probe on neighbors
 * 3. SSDP / UPnP multicast discovery (friendlyName, model, manufacturer)
 * 4. Local IEEE OUI vendor lookup + randomized MAC detection + reverse DNS + ICMP ping reachability
 * 5. Separates reachable devices (adb / media / other) from unreachable IPs cleanly.
 */
/**
 * Filter ARP FAILED/INCOMPLETE entries to only include those with a known MAC address
 * (skips empty placeholders created by /24 TCP sweeps).
 */
export function filterUnreachableArpEntries(arpEntries = [], excludeIps = new Set()) {
  const out = [];
  for (const arp of arpEntries) {
    if (!arp?.ip || excludeIps.has(arp.ip)) continue;
    if ((arp.state === 'FAILED' || arp.state === 'INCOMPLETE') && arp.mac) {
      out.push(arp);
    }
  }
  return out;
}

export async function scanLanForAdb({
  adbBin = null,
  savedTv = '',
  ports = COMMON_ADB_PORTS,
  timeoutMs = 600,
  concurrency = 48,
} = {}) {
  const tStart = Date.now();
  const { prefix, selfIp, selfLast, iface } = getLocalSubnetPrefix();
  const hosts = [];
  for (let i = 1; i <= 254; i += 1) {
    if (i === selfLast) continue;
    hosts.push(`${prefix}.${i}`);
  }

  const sweep5555 = async () => {
    const hits = [];
    let cursor = 0;
    async function worker() {
      while (cursor < hosts.length) {
        const ip = hosts[cursor];
        cursor += 1;
        const res = await fastTcpProbe(ip, 5555, timeoutMs);
        if (res) hits.push({ ...res, source: 'TCP 5555' });
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return hits;
  };

  const [mdnsHits, ssdpHits, arpEntries, hits5555] = await Promise.all([
    discoverAdbMdns(adbBin),
    discoverSsdp(prefix, 1500),
    readArpNeighbors(prefix),
    sweep5555(),
  ]);

  // Ensure savedTv is directly probed with a generous timeout even if /24 sweep missed a Wi-Fi spike
  if (savedTv) {
    const [sHost, sPortRaw] = String(savedTv).split(':');
    const sPort = Number(sPortRaw || 5555) || 5555;
    if (sHost && isPrivateLanIpv4(sHost) && !hits5555.some((h) => h.ip === sHost && h.port === sPort)) {
      const retryHit = await fastTcpProbe(sHost, sPort, 1200);
      if (retryHit) hits5555.push({ ...retryHit, source: `TCP ${sPort}` });
    }
  }

  const arpByIp = new Map(arpEntries.map((a) => [a.ip, a]));
  const ssdpByIp = new Map(ssdpHits.map((s) => [s.ip, s]));

  // Collect all candidate IPs to fingerprint (neighbors + SSDP + mDNS + 5555 hits)
  const candidateIps = [
    ...new Set([
      ...arpEntries.filter((a) => a.state !== 'FAILED' && a.state !== 'INCOMPLETE').map((a) => a.ip),
      ...ssdpHits.map((s) => s.ip),
      ...mdnsHits.map((m) => m.ip),
      ...hits5555.map((h) => h.ip),
    ]),
  ].filter((ip) => ip !== selfIp);

  // Probe non-5555 ADB ports + service hint ports on all candidate IPs in parallel
  const extraPorts = ports.filter((p) => p !== 5555);
  const allProbePorts = [
    ...extraPorts.map((p) => ({ port: p, isAdb: true, label: `TCP ${p}`, isMedia: true })),
    ...HINT_PORTS.map((h) => ({ port: h.port, isAdb: false, label: h.label, isMedia: h.isMedia })),
  ];

  const extraAdbHits = [];
  const openHintsByIp = new Map();
  const minLatencyByIp = new Map();

  for (const h of hits5555) {
    minLatencyByIp.set(h.ip, h.elapsedMs);
  }

  if (candidateIps.length > 0) {
    const jobs = [];
    for (const ip of candidateIps) {
      for (const p of allProbePorts) jobs.push({ ip, ...p });
    }
    let idx = 0;
    async function worker() {
      while (idx < jobs.length) {
        const job = jobs[idx];
        idx += 1;
        const res = await fastTcpProbe(job.ip, job.port, 300);
        if (!res) continue;
        const prevLat = minLatencyByIp.get(job.ip);
        if (prevLat === undefined || res.elapsedMs < prevLat) {
          minLatencyByIp.set(job.ip, res.elapsedMs);
        }
        if (job.isAdb) {
          extraAdbHits.push({ ...res, source: job.label });
        } else {
          if (!openHintsByIp.has(job.ip)) openHintsByIp.set(job.ip, []);
          openHintsByIp.get(job.ip).push({ port: job.port, label: job.label, isMedia: job.isMedia });
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(64, jobs.length) }, () => worker()));
  }

  // Ping check + reverse DNS on candidate IPs (to distinguish alive vs stale-unreachable hosts)
  const pingByIp = new Map();
  const hostnameByIp = new Map();
  const enrichJobs = candidateIps.slice(0, 64);
  let eIdx = 0;
  async function enrichWorker() {
    while (eIdx < enrichJobs.length) {
      const ip = enrichJobs[eIdx];
      eIdx += 1;
      const alreadyResponded =
        minLatencyByIp.has(ip) ||
        ssdpByIp.has(ip) ||
        mdnsHits.some((m) => m.ip === ip);
      const [pingRes, host] = await Promise.all([
        alreadyResponded ? Promise.resolve({ ok: true, latencyMs: minLatencyByIp.get(ip) ?? null }) : pingHost(ip, 1),
        reverseDns(ip, 700),
      ]);
      pingByIp.set(ip, pingRes);
      if (host) hostnameByIp.set(ip, host);
    }
  }
  await Promise.all(Array.from({ length: Math.min(20, enrichJobs.length) }, () => enrichWorker()));

  // Build rich ADB-ready devices
  const adbMap = new Map();
  for (const hit of [...mdnsHits, ...hits5555, ...extraAdbHits]) {
    const key = `${hit.ip}:${hit.port}`;
    const arp = arpByIp.get(hit.ip);
    const ssdp = ssdpByIp.get(hit.ip);
    const mac = arp?.mac || '';
    const randMac = isRandomizedMac(mac);
    const rawVendor = lookupMacVendor(mac);
    const vendor = ssdp?.manufacturer || shortenVendor(rawVendor);
    const hints = (openHintsByIp.get(hit.ip) || []).map((h) => h.label);
    const prev = adbMap.get(key);
    adbMap.set(key, {
      ip: hit.ip,
      port: hit.port,
      address: key,
      name: hit.name || ssdp?.name || hostnameByIp.get(hit.ip) || prev?.name || '',
      hostname: hostnameByIp.get(hit.ip) || '',
      mac,
      isRandomMac: randMac,
      vendor,
      model: ssdp?.model || '',
      arpState: arp?.state || '',
      reachable: true,
      latencyMs: hit.elapsedMs ?? minLatencyByIp.get(hit.ip) ?? null,
      hints: [...new Set(hints)],
      source: prev?.source || hit.source || 'ADB',
      isDefaultPort: hit.port === 5555,
      category: 'adb',
    });
  }
  const found = [...adbMap.values()].sort(
    (a, b) => Number(a.ip.split('.')[3]) - Number(b.ip.split('.')[3]) || a.port - b.port
  );
  const adbIps = new Set(found.map((d) => d.ip));

  // Build reachable (media / other) vs unreachable lists
  const mediaDevices = [];
  const otherDevices = [];
  const unreachableDevices = [];
  const seenNonAdb = new Set();

  const buildHostMeta = (ip, arpStateOverride = '') => {
    const arp = arpByIp.get(ip);
    const ssdp = ssdpByIp.get(ip);
    const mac = arp?.mac || '';
    const randMac = isRandomizedMac(mac);
    const rawVendor = lookupMacVendor(mac);
    const vendor = ssdp?.manufacturer || shortenVendor(rawVendor);
    const hintObjs = openHintsByIp.get(ip) || [];
    const hints = [...new Set(hintObjs.map((h) => h.label))];
    const isGateway = ip === `${prefix}.1`;
    if (isGateway && !hints.includes('网关')) hints.unshift('网关');
    const isMediaByPort = hintObjs.some((h) => h.isMedia);
    const isMediaByVendor = TV_VENDOR_RE.test(`${rawVendor} ${ssdp?.manufacturer || ''} ${ssdp?.name || ''}`);
    const isMedia = !isGateway && (Boolean(ssdp?.isMedia) || isMediaByPort || (isMediaByVendor && !hints.includes('打印机')));
    const latencyMs = minLatencyByIp.get(ip) ?? pingByIp.get(ip)?.latencyMs ?? null;
    const hostname = hostnameByIp.get(ip) || '';
    const name = ssdp?.name || hostname || '';
    return {
      ip,
      name,
      hostname,
      model: ssdp?.model || '',
      mac,
      isRandomMac: randMac,
      vendor,
      isGateway,
      arpState: arpStateOverride || arp?.state || '',
      latencyMs,
      hints,
      isMedia,
      source: ssdp?.name ? '投屏/UPnP' : isMediaByPort ? '投屏端口' : isGateway ? '路由器' : '局域网',
    };
  };

  for (const ip of candidateIps) {
    if (adbIps.has(ip) || seenNonAdb.has(ip)) continue;
    seenNonAdb.add(ip);
    const meta = buildHostMeta(ip);
    const pingRes = pingByIp.get(ip);
    const responded =
      minLatencyByIp.has(ip) ||
      ssdpByIp.has(ip) ||
      Boolean(pingRes?.ok);
    if (!responded) {
      unreachableDevices.push({
        ...meta,
        reachable: false,
        category: 'unreachable',
        unreachableReason: meta.arpState === 'STALE' ? '缓存已过期且无响应' : '探测超时',
      });
    } else if (meta.isMedia) {
      mediaDevices.push({ ...meta, reachable: true, category: 'media' });
    } else {
      otherDevices.push({ ...meta, reachable: true, category: 'other' });
    }
  }

  // Add explicitly FAILED / INCOMPLETE ARP entries ONLY if they have a known MAC (skip unused IPs left by /24 sweep!)
  const excludeSet = new Set([...adbIps, ...seenNonAdb, selfIp]);
  for (const arp of filterUnreachableArpEntries(arpEntries, excludeSet)) {
    seenNonAdb.add(arp.ip);
    const meta = buildHostMeta(arp.ip, arp.state);
    unreachableDevices.push({
      ...meta,
      reachable: false,
      category: 'unreachable',
      unreachableReason: `ARP ${arp.state === 'FAILED' ? '解析失败' : '未完成'}`,
    });
  }

  // If saved TV address is configured and not reachable, show it clearly in unreachableDevices
  if (savedTv) {
    const savedIp = String(savedTv).split(':')[0].trim();
    if (savedIp && isPrivateLanIpv4(savedIp) && !adbIps.has(savedIp) && !seenNonAdb.has(savedIp)) {
      const pingRes = await pingHost(savedIp, 1);
      const meta = buildHostMeta(savedIp);
      if (!pingRes.ok) {
        unreachableDevices.unshift({
          ...meta,
          address: savedTv,
          reachable: false,
          category: 'unreachable',
          unreachableReason: '已保存电视离线',
          isSavedTv: true,
        });
      }
    }
  }

  const sortByIp = (a, b) => Number(a.ip.split('.')[3]) - Number(b.ip.split('.')[3]);
  mediaDevices.sort((a, b) => (Boolean(b.name) - Boolean(a.name)) || sortByIp(a, b));
  otherDevices.sort((a, b) => (a.isGateway - b.isGateway) || (Boolean(b.vendor) - Boolean(a.vendor)) || sortByIp(a, b));
  unreachableDevices.sort((a, b) => (Boolean(b.isSavedTv) - Boolean(a.isSavedTv)) || sortByIp(a, b));

  return {
    subnet: `${prefix}.0/24`,
    iface,
    selfIp,
    scannedPorts: ports,
    mdnsSupported: Boolean(adbBin),
    elapsedMs: Date.now() - tStart,
    found,
    mediaDevices,
    otherDevices,
    unreachableDevices,
  };
}

function shQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

/**
 * Port of tvrc.app.TvLocalMedia:
 * Inspects public volumes via `sm list-volumes public`, removable & vendor mount points,
 * and /sdcard/Movies|Download|DCIM using NUL-delimited `-print0` for filenames with spaces/newlines.
 */
export async function scanTvLocalMedia(execAdb, target, tvAddress) {
  const [hostPart, portPart] = String(tvAddress || target || '').split(':');
  const tvHost = hostPart || '';
  const tvPort = Number(portPart || 5555) || 5555;

  const command = [
    `sm list-volumes public 2>/dev/null | while read vol state uuid; do printf 'VOLUME:%s %s %s\\000' "$vol" "$state" "$uuid"; done`,
    `for dir in /storage/* /mnt/media_rw/* /mnt/mnt_usb/* /mnt/usb* /mnt/udisk* /mnt/USB* /mnt/UDISK* /mnt/sd[a-z][0-9]* /sdcard/Movies /sdcard/Download /sdcard/DCIM; do`,
    `  case "$dir" in /storage/emulated|/storage/self|/storage/enc_emulated) continue ;; esac`,
    `  [ -d "$dir" ] || continue`,
    `  printf 'ROOT:%s\\000' "$dir"`,
    `  if [ ! -r "$dir" ] || [ ! -x "$dir" ]; then printf 'DENIED:%s\\000' "$dir"; continue; fi`,
    `  find "$dir/." -type f \\( -iname '*.mp4' -o -iname '*.mkv' -o -iname '*.webm' -o -iname '*.mov' -o -iname '*.avi' -o -iname '*.ts' -o -iname '*.m4v' -o -iname '*.m2ts' -o -iname '*.mpg' -o -iname '*.mpeg' -o -iname '*.rmvb' -o -iname '*.flv' \\) -print0 2>/dev/null || printf 'SCAN_ERROR:%s\\000' "$dir"`,
    `done | (head -c 262144 2>/dev/null || cat)`,
  ].join('\n');

  const { stdout } = await execAdb(['-s', target, 'shell', command], 12000);
  return parseLocalMediaScanOutput(stdout || '', tvHost, tvPort);
}
