import fs from 'node:fs';
import path from 'node:path';

export const MAX_DOUYIN_COOKIE_BYTES = 2 * 1024 * 1024; // 2 MB

const COOKIE_NAME_RE = /^[A-Za-z0-9_.-]+$/;
const DOUYIN_DOMAIN_SUFFIXES = ['douyin.com', 'bytedance.com', 'iesdouyin.com'];

export const RECOMMENDED_DOUYIN_COOKIES = [
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'uid_tt',
  'ttwid',
  'odin_tt',
  'passport_csrf_token',
  's_v_web_id',
];

export const AUTH_REQUIRED_KEYS = ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt'];

export function isDouyinDomain(domain = '') {
  const clean = String(domain || '').trim().toLowerCase().replace(/^\./, '');
  if (!clean) return true;
  return DOUYIN_DOMAIN_SUFFIXES.some((s) => clean === s || clean.endsWith(`.${s}`));
}

function cleanCookieValue(val) {
  let s = String(val ?? '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1);
  }
  return s;
}

function normalizeSameSite(val) {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'strict') return 'Strict';
  if (s === 'none' || s === 'no_restriction') return 'None';
  return 'Lax';
}

function normalizeExpires(raw) {
  if (raw == null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  // Convert ms timestamps to seconds if obviously in ms
  return num > 1e12 ? Math.floor(num / 1000) : Math.floor(num);
}

function makeCookieObj({ name, value, domain = '.douyin.com', pathName = '/', secure = true, httpOnly = false, sameSite = 'Lax', expires }) {
  const cleanName = String(name || '').trim();
  if (!cleanName || !COOKIE_NAME_RE.test(cleanName)) return null;
  const obj = {
    name: cleanName,
    value: cleanCookieValue(value),
    path: String(pathName || '/').trim() || '/',
    secure: Boolean(secure),
    httpOnly: Boolean(httpOnly),
    sameSite: normalizeSameSite(sameSite),
  };
  if (cleanName.startsWith('__Host-')) {
    obj.url = 'https://www.douyin.com/';
    obj.secure = true;
  } else {
    obj.domain = String(domain || '.douyin.com').trim() || '.douyin.com';
  }
  const exp = normalizeExpires(expires);
  if (exp !== undefined) obj.expires = exp;
  return obj;
}

function parseJsonCookies(text) {
  let loaded;
  try {
    loaded = JSON.parse(text);
  } catch {
    return null;
  }
  const list = Array.isArray(loaded) ? loaded : (Array.isArray(loaded?.cookies) ? loaded.cookies : null);
  if (!list) return null;
  const byName = new Map();
  let format = Array.isArray(loaded) ? 'json-array' : 'storage-state';
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const dom = String(e.domain || '.douyin.com');
    if (!isDouyinDomain(dom)) continue;
    const c = makeCookieObj({
      name: e.name,
      value: e.value,
      domain: dom,
      pathName: e.path || '/',
      secure: e.secure ?? true,
      httpOnly: e.httpOnly ?? false,
      sameSite: e.sameSite || 'Lax',
      expires: e.expires ?? e.expirationDate,
    });
    if (c) byName.set(c.name, c);
  }
  return byName.size > 0 ? { format, cookies: [...byName.values()] } : null;
}

function parseNetscapeCookies(text) {
  const lines = String(text || '').split(/\r?\n/);
  const hasNetscapeMarker = lines.some(
    (l) => /netscape http cookie file/i.test(l) || (l.split('\t').length >= 7 && !l.trim().startsWith('#'))
  );
  if (!hasNetscapeMarker) return null;
  const byName = new Map();
  for (let line of lines) {
    if (!line.trim()) continue;
    let httpOnly = false;
    if (line.startsWith('#HttpOnly_')) {
      httpOnly = true;
      line = line.slice('#HttpOnly_'.length);
    } else if (line.trim().startsWith('#')) {
      continue;
    }
    const cols = line.split('\t');
    if (cols.length < 7) continue;
    const [domain, , pathName, secureStr, expiresStr, name, value] = cols;
    if (!isDouyinDomain(domain)) continue;
    const c = makeCookieObj({
      name,
      value,
      domain,
      pathName: pathName || '/',
      secure: String(secureStr).trim().toUpperCase() === 'TRUE',
      httpOnly,
      expires: expiresStr,
    });
    if (c) byName.set(c.name, c);
  }
  return byName.size > 0 ? { format: 'netscape', cookies: [...byName.values()] } : null;
}

function extractCookieFromCurl(text) {
  if (!/\bcurl\b/i.test(text)) return null;
  const matches = [];
  // -H 'Cookie: ...' or --header "cookie: ..."
  const hRe = /(?:-H|--header)\s+(?:'([^']*)'|"([^"]*)")/gi;
  let m;
  while ((m = hRe.exec(text)) !== null) {
    const val = m[1] ?? m[2] ?? '';
    if (/^cookie\s*:/i.test(val.trim())) {
      matches.push(val.trim().replace(/^cookie\s*:\s*/i, ''));
    }
  }
  // -b '...' or --cookie "..."
  const bRe = /(?:-b|--cookie)\s+(?:'([^']*)'|"([^"]*)")/gi;
  while ((m = bRe.exec(text)) !== null) {
    const val = (m[1] ?? m[2] ?? '').trim();
    if (val && val.includes('=')) matches.push(val);
  }
  if (!matches.length) return null;
  return parseHeaderPairs(matches.join('; '), 'curl');
}

function parseHttpHeadersCookie(text) {
  const lines = String(text || '').split(/\r?\n/);
  const cookieLines = [];
  for (const line of lines) {
    const m = line.match(/^\s*cookie\s*:\s*(.+)$/i);
    if (m?.[1]) cookieLines.push(m[1].trim());
  }
  if (!cookieLines.length) return null;
  return parseHeaderPairs(cookieLines.join('; '), 'http-header');
}

function parseHeaderPairs(headerText, format = 'cookie-header') {
  let raw = String(headerText || '').trim();
  if (/^cookie\s*:/i.test(raw)) raw = raw.replace(/^cookie\s*:\s*/i, '').trim();
  const normalized = raw.replace(/\r?\n/g, '; ');
  const byName = new Map();
  for (const part of normalized.split(';')) {
    const chunk = part.trim();
    if (!chunk || !chunk.includes('=')) continue;
    const eqIdx = chunk.indexOf('=');
    const name = chunk.slice(0, eqIdx).trim();
    const value = chunk.slice(eqIdx + 1).trim();
    const c = makeCookieObj({ name, value });
    if (c) byName.set(c.name, c);
  }
  return byName.size > 0 ? { format, cookies: [...byName.values()] } : null;
}

/**
 * Parses Douyin cookies from any common export format:
 * - Playwright storage_state JSON object ({ cookies: [...] })
 * - EditThisCookie / Cookie-Editor JSON array ([{ name, value, ... }])
 * - Netscape cookies.txt (tab-separated, including #HttpOnly_)
 * - cURL command (-b / --cookie / -H 'Cookie: ...')
 * - Raw HTTP request headers containing Cookie: line
 * - Plain Cookie header string (k1=v1; k2=v2)
 */
export function parseDouyinCookieText(rawText = '') {
  const text = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!text) {
    return {
      ok: false,
      error: 'Cookie 内容为空，请上传 cookie.txt 或粘贴 Cookie 内容',
      cookies: [],
      meta: buildCookieSummary([], ''),
    };
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_DOUYIN_COOKIE_BYTES) {
    return {
      ok: false,
      error: 'Cookie 文件过大（最大支持 2 MB）',
      cookies: [],
      meta: buildCookieSummary([], ''),
    };
  }

  let parsed = null;
  if (text.startsWith('{') || text.startsWith('[')) {
    parsed = parseJsonCookies(text);
  }
  if (!parsed) parsed = parseNetscapeCookies(text);
  if (!parsed) parsed = extractCookieFromCurl(text);
  if (!parsed) parsed = parseHttpHeadersCookie(text);
  if (!parsed) parsed = parseHeaderPairs(text, 'cookie-header');

  if (!parsed || !parsed.cookies.length) {
    return {
      ok: false,
      error: '未能解析出有效的抖音 Cookie（支持 Netscape cookies.txt、JSON、cURL 或 k=v; 字符串）',
      cookies: [],
      meta: buildCookieSummary([], ''),
    };
  }

  return {
    ok: true,
    format: parsed.format,
    cookies: parsed.cookies,
    meta: buildCookieSummary(parsed.cookies, parsed.format),
  };
}

export function buildCookieSummary(cookies = [], format = '', updatedAt = 0) {
  const list = Array.isArray(cookies) ? cookies : [];
  const nameSet = new Set(list.map((c) => c.name));
  const presentAuthKeys = RECOMMENDED_DOUYIN_COOKIES.filter((k) => nameSet.has(k));
  const missingRecommended = RECOMMENDED_DOUYIN_COOKIES.filter((k) => !nameSet.has(k));
  const hasSessionKey = AUTH_REQUIRED_KEYS.some((k) => nameSet.has(k));
  const hasAuthKeys = presentAuthKeys.length > 0;
  let message = '未配置抖音 Cookie（上传 cookie.txt 后可导入抖音主页/视频）';
  if (list.length > 0) {
    if (hasSessionKey) {
      message = `已解析 ${list.length} 项（含登录态字段：${presentAuthKeys.slice(0, 4).join(', ')}）`;
    } else if (hasAuthKeys) {
      message = `已解析 ${list.length} 项（未检测到 sessionid，可能仅游客态）`;
    } else {
      message = `已解析 ${list.length} 项（未检测到常见抖音登录态字段，采集可能触发登录提示）`;
    }
  }
  return {
    configured: list.length > 0,
    cookieCount: list.length,
    format: format || '',
    hasAuthKeys,
    hasSessionKey,
    presentAuthKeys,
    missingRecommended,
    updatedAt: Number(updatedAt || 0),
    message,
  };
}

export function getDouyinCookieFilePath(dataDir) {
  return path.join(dataDir, 'douyin_cookie.json');
}

export function saveDouyinCookies(dataDir, parsed) {
  const filePath = getDouyinCookieFilePath(dataDir);
  fs.mkdirSync(dataDir, { recursive: true });
  const payload = {
    format: parsed.format || 'unknown',
    updatedAt: Date.now(),
    cookies: parsed.cookies,
  };
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
  return buildCookieSummary(payload.cookies, payload.format, payload.updatedAt);
}

export function readDouyinCookieStatus(dataDir) {
  const filePath = getDouyinCookieFilePath(dataDir);
  if (!fs.existsSync(filePath)) {
    return buildCookieSummary([], '', 0);
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const cookies = Array.isArray(raw?.cookies) ? raw.cookies : [];
    return buildCookieSummary(cookies, raw?.format || '', raw?.updatedAt || 0);
  } catch {
    return {
      ...buildCookieSummary([], '', 0),
      message: '已保存的 Cookie 文件损坏，请重新上传',
    };
  }
}

export function clearDouyinCookies(dataDir) {
  const filePath = getDouyinCookieFilePath(dataDir);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
  return buildCookieSummary([], '', 0);
}
