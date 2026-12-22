import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  BiliClient,
  isAllowedCoverHost,
  isValidBvid,
  LIVE_HEADERS,
  WEB_HEADERS,
} from './lib/bili.mjs';
import { TvrcEngine } from './lib/engine.mjs';
import {
  APP_VERSION,
  BUILD_ID,
  hashPin,
  migrateLegacyConfig,
  parseHostPort,
  StateStore,
  validateConfig,
  verifyPin,
} from './lib/store.mjs';
import { buildTvLocalUri, isAllowedLocalPath } from './lib/tv_probe.mjs';
import {
  DOUYIN_USER_AGENT,
  isAllowedDouyinMediaUrl,
  isValidAwemeId,
} from './lib/douyin.mjs';
import {
  clearDouyinCookies,
  parseDouyinCookieText,
  readDouyinCookieStatus,
  saveDouyinCookies,
} from './lib/douyin_cookie.mjs';
import {
  isAllowedYoutubeSegUrl,
  isValidYoutubeId,
  rewriteHlsPlaylist,
} from './lib/youtube.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.TVRC_PORT || 8108);
const HOST = process.env.TVRC_HOST || '127.0.0.1';
const DATA_DIR = process.env.TVRC_DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

const store = new StateStore(DATA_DIR);
const bili = new BiliClient();
const engine = new TvrcEngine(store, bili);
const sessions = new Map(); // token -> createdAt

function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function isAuthed(req) {
  if (!store.state.auth?.enabled) return true;
  const cookies = parseCookies(req);
  const token = cookies.tvrc_session;
  if (!token) return false;
  const ts = sessions.get(token);
  if (!ts) return false;
  if (Date.now() - ts > 30 * 24 * 3600 * 1000) {
    sessions.delete(token);
    return false;
  }
  return true;
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const err = new Error('请求体过大');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error('请求 JSON 格式不正确');
    err.statusCode = 400;
    throw err;
  }
}

function safeId(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

async function handleRelayLive(req, res, urlObj) {
  const roomId = Number(urlObj.searchParams.get('room') || 0);
  if (!Number.isInteger(roomId) || roomId <= 0) {
    engine.recordRelayEvent('live', String(urlObj.searchParams.get('room') || ''), 400, 0, 'bad room');
    return sendText(res, 400, 'missing or bad room\n');
  }
  if (!engine.allowedLiveRooms().has(roomId)) {
    engine.recordRelayEvent('live', `room:${roomId}`, 400, 0, 'not in whitelist');
    return sendText(res, 400, 'room not allowed\n');
  }
  let stream;
  try {
    stream = await bili.getFlvStream(roomId, store.state.config.live_qn || 250);
  } catch (err) {
    engine.recordRelayEvent('live', `room:${roomId}`, 502, 0, err?.message || 'resolve failed');
    return sendText(res, 502, `upstream resolve failed: ${err?.message || ''}\n`);
  }

  const streamId = `live-${roomId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const isHead = req.method === 'HEAD';
  const ctrl = new AbortController();
  req.on('close', () => ctrl.abort());
  engine.trackStreamStart(streamId, 'live', `room:${roomId}`, isHead);
  let bytes = 0;
  let failure = null;
  try {
    const upstream = await fetch(stream.url, {
      method: isHead ? 'HEAD' : 'GET',
      headers: { ...LIVE_HEADERS }, // Never send Range for live FLV!
      signal: ctrl.signal,
    });
    const headers = {
      'Content-Type': upstream.headers.get('content-type') || 'video/x-flv',
      'Cache-Control': 'no-store',
      Connection: 'close',
      'X-Accel-Buffering': 'no',
    };
    res.writeHead(upstream.status, headers);
    if (isHead || !upstream.body) {
      res.end();
      engine.recordRelayEvent('live', `room:${roomId}`, upstream.status, 0, 'HEAD', true);
      return;
    }
    const readable = Readable.fromWeb(upstream.body);
    readable.on('data', (chunk) => {
      bytes += chunk.length;
      engine.trackStreamChunk(streamId, chunk.length);
    });
    readable.on('error', () => {
      failure = 'UPSTREAM_ERROR';
      res.destroy();
    });
    readable.pipe(res);
    await new Promise((resolve) => {
      res.on('close', resolve);
      res.on('finish', resolve);
    });
    engine.recordRelayEvent('live', `room:${roomId}`, upstream.status, bytes, stream.host, true);
  } catch (err) {
    failure = ctrl.signal.aborted ? 'CLIENT_CLOSED' : 'UPSTREAM_ERROR';
    if (!res.headersSent) {
      sendText(res, 502, `live stream error: ${err?.message || ''}\n`);
    } else {
      res.destroy();
    }
    engine.recordRelayEvent('live', `room:${roomId}`, 502, bytes, err?.message || 'aborted', true);
  } finally {
    engine.trackStreamEnd(streamId, failure, isHead);
  }
}

async function handleRelayVideo(req, res, urlObj) {
  const bvid = String(urlObj.searchParams.get('bvid') || '').trim();
  const cidParam = urlObj.searchParams.get('cid');
  const cid = cidParam ? Number(cidParam) : null;
  if (!isValidBvid(bvid)) {
    engine.recordRelayEvent('video', bvid || 'invalid', 400, 0, 'bad bvid');
    return sendText(res, 400, 'missing or bad bvid\n');
  }
  let resolved;
  try {
    resolved = await bili.getVideoPlayUrl(bvid, cid);
  } catch (err) {
    engine.recordRelayEvent('video', bvid, 502, 0, err?.message || 'resolve failed');
    return sendText(res, 502, `upstream resolve failed: ${err?.message || ''}\n`);
  }

  const ctrl = new AbortController();
  req.on('close', () => ctrl.abort());
  const headersOut = { ...WEB_HEADERS };
  if (req.headers.range) headersOut.Range = req.headers.range;

  const streamId = `vid-${bvid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const isHead = req.method === 'HEAD';
  engine.trackStreamStart(streamId, 'video', bvid, isHead);
  let bytes = 0;
  let failure = null;
  try {
    const upstream = await fetch(resolved.url, {
      method: isHead ? 'HEAD' : 'GET',
      headers: headersOut,
      signal: ctrl.signal,
    });
    const respHeaders = {
      'Content-Type': upstream.headers.get('content-type') || 'video/mp4',
      'Accept-Ranges': 'bytes',
      Connection: 'close',
    };
    const len = upstream.headers.get('content-length');
    const cr = upstream.headers.get('content-range');
    if (len) respHeaders['Content-Length'] = len;
    if (cr) respHeaders['Content-Range'] = cr;
    res.writeHead(upstream.status, respHeaders);
    if (isHead || !upstream.body) {
      res.end();
      engine.recordRelayEvent('video', bvid, upstream.status, 0, 'HEAD', true);
      return;
    }
    const readable = Readable.fromWeb(upstream.body);
    readable.on('data', (chunk) => {
      bytes += chunk.length;
      engine.trackStreamChunk(streamId, chunk.length);
    });
    readable.on('error', () => {
      failure = 'UPSTREAM_ERROR';
      res.destroy();
    });
    readable.pipe(res);
    await new Promise((resolve) => {
      res.on('close', resolve);
      res.on('finish', resolve);
    });
    engine.recordRelayEvent('video', bvid, upstream.status, bytes, cr ? '206' : '200', true);
  } catch (err) {
    failure = ctrl.signal.aborted ? 'CLIENT_CLOSED' : 'UPSTREAM_ERROR';
    if (!res.headersSent) {
      sendText(res, 502, `video stream error: ${err?.message || ''}\n`);
    } else {
      res.destroy();
    }
    engine.recordRelayEvent('video', bvid, 502, bytes, err?.message || 'aborted', true);
  } finally {
    engine.trackStreamEnd(streamId, failure, isHead);
  }
}

async function handleYoutubeRelay(req, res, urlObj) {
  const p = urlObj.pathname;
  if (p === '/yt/master.m3u8') {
    const id = urlObj.searchParams.get('id') || '';
    if (!isValidYoutubeId(id)) return sendText(res, 400, 'invalid youtube id\n');
    try {
      const hls = await engine.youtube.resolveHls(id);
      if (hls.mode === 'direct') {
        if (!isAllowedYoutubeSegUrl(hls.videoUrl)) {
          return sendText(res, 403, 'upstream host not allowed\n');
        }
        res.writeHead(302, { Location: `/yt/seg?u=${encodeURIComponent(hls.videoUrl)}` });
        return res.end();
      }
      const encId = encodeURIComponent(id);
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:4',
        `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Default",DEFAULT=YES,AUTOSELECT=YES,URI="/yt/audio.m3u8?id=${encId}"`,
        `#EXT-X-STREAM-INF:BANDWIDTH=${hls.bandwidth || 1500000},RESOLUTION=${hls.resolution || '1280x720'},AUDIO="aud"`,
        `/yt/video.m3u8?id=${encId}`,
        '',
      ].join('\n');
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      });
      return res.end(body);
    } catch (err) {
      return sendText(res, 502, `youtube resolve error: ${err?.message || ''}\n`);
    }
  }
  if (p === '/yt/video.m3u8' || p === '/yt/audio.m3u8') {
    const id = urlObj.searchParams.get('id') || '';
    if (!isValidYoutubeId(id)) return sendText(res, 400, 'invalid youtube id\n');
    try {
      const hls = await engine.youtube.resolveHls(id);
      const targetUrl = p === '/yt/audio.m3u8' ? hls.audioUrl : hls.videoUrl;
      if (!targetUrl || !isAllowedYoutubeSegUrl(targetUrl)) {
        return sendText(res, 403, 'upstream host not allowed\n');
      }
      const up = await fetch(targetUrl, { headers: { 'User-Agent': LIVE_HEADERS['User-Agent'] } });
      if (!up.ok) return sendText(res, up.status, 'upstream m3u8 error\n');
      const text = await up.text();
      const rewritten = rewriteHlsPlaylist(text, '/yt/seg');
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(rewritten),
      });
      return res.end(rewritten);
    } catch (err) {
      return sendText(res, 502, `youtube playlist error: ${err?.message || ''}\n`);
    }
  }
  if (p === '/yt/seg') {
    const segUrl = urlObj.searchParams.get('u') || '';
    if (!isAllowedYoutubeSegUrl(segUrl)) {
      return sendText(res, 403, 'segment host not allowed\n');
    }
    const isHead = req.method === 'HEAD';
    const streamId = `yt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    engine.trackStreamStart(streamId, 'video', 'youtube', isHead);
    const ctrl = new AbortController();
    req.on('close', () => ctrl.abort());
    let failure = null;
    try {
      const hdrs = { 'User-Agent': LIVE_HEADERS['User-Agent'] };
      if (req.headers.range) hdrs.Range = req.headers.range;
      const up = await fetch(segUrl, { method: isHead ? 'HEAD' : 'GET', headers: hdrs, signal: ctrl.signal });
      const respHdr = {
        'Content-Type': up.headers.get('content-type') || 'video/mp2t',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      };
      for (const k of ['content-length', 'content-range']) {
        const v = up.headers.get(k);
        if (v) respHdr[k] = v;
      }
      res.writeHead(up.status, respHdr);
      if (isHead || !up.body) {
        res.end();
        return;
      }
      for await (const chunk of up.body) {
        if (res.writableEnded || res.destroyed || ctrl.signal.aborted) break;
        const buf = Buffer.from(chunk);
        engine.trackStreamChunk(streamId, buf.length);
        res.write(buf);
      }
      if (!res.writableEnded) res.end();
    } catch {
      failure = ctrl.signal.aborted ? 'CLIENT_CLOSED' : 'UPSTREAM_ERROR';
      if (!res.headersSent) sendText(res, 502, 'youtube segment error\n');
      else res.destroy();
    } finally {
      engine.trackStreamEnd(streamId, failure, isHead);
    }
    return;
  }
  return sendText(res, 404, 'not found\n');
}

async function handleDouyinRelay(req, res, urlObj) {
  const id = urlObj.searchParams.get('id') || '';
  if (!isValidAwemeId(id)) return sendText(res, 400, 'invalid douyin video id\n');
  const isHead = req.method === 'HEAD';
  const streamId = `dy-${id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  engine.trackStreamStart(streamId, 'video', `dy:${id}`, isHead);
  const ctrl = new AbortController();
  req.on('close', () => ctrl.abort());
  let failure = null;
  let bytes = 0;
  try {
    let mediaUrl = await engine.douyin.resolveStreamUrl(id, false);
    if (!isAllowedDouyinMediaUrl(mediaUrl)) {
      return sendText(res, 403, 'douyin media host not allowed\n');
    }
    const reqHeaders = {
      'User-Agent': DOUYIN_USER_AGENT,
      Referer: 'https://www.douyin.com/',
    };
    if (req.headers.range) reqHeaders.Range = req.headers.range;
    let upstream = await fetch(mediaUrl, { headers: reqHeaders, signal: ctrl.signal, redirect: 'follow' });
    // If signed CDN URL expired (403/410), discard old body and refresh once via Playwright helper
    if (upstream.status === 403 || upstream.status === 410) {
      try { await upstream.body?.cancel(); } catch {}
      mediaUrl = await engine.douyin.resolveStreamUrl(id, true);
      if (!isAllowedDouyinMediaUrl(mediaUrl)) {
        return sendText(res, 403, 'douyin media host not allowed\n');
      }
      upstream = await fetch(mediaUrl, { headers: { ...reqHeaders }, signal: ctrl.signal, redirect: 'follow' });
    }
    const respHeaders = {
      'Content-Type': upstream.headers.get('content-type') || 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    for (const k of ['content-length', 'content-range']) {
      const v = upstream.headers.get(k);
      if (v) respHeaders[k] = v;
    }
    res.writeHead(upstream.status, respHeaders);
    if (isHead || !upstream.body) {
      res.end();
      engine.recordRelayEvent('video', `dy:${id}`, upstream.status, 0, 'HEAD', true);
      return;
    }
    for await (const chunk of upstream.body) {
      if (res.writableEnded || res.destroyed || ctrl.signal.aborted) break;
      const buf = Buffer.from(chunk);
      bytes += buf.length;
      engine.trackStreamChunk(streamId, buf.length);
      res.write(buf);
    }
    if (!res.writableEnded) res.end();
    engine.recordRelayEvent('video', `dy:${id}`, upstream.status, bytes, respHeaders['content-range'] ? '206' : '200', true);
  } catch (err) {
    failure = ctrl.signal.aborted ? 'CLIENT_CLOSED' : 'UPSTREAM_ERROR';
    if (!res.headersSent) sendText(res, 502, `douyin stream error: ${err?.message || ''}\n`);
    else res.destroy();
    engine.recordRelayEvent('video', `dy:${id}`, 502, bytes, err?.message || 'aborted', true);
  } finally {
    engine.trackStreamEnd(streamId, failure, isHead);
  }
}

async function handleCoverProxy(res, urlObj) {
  const raw = urlObj.searchParams.get('url') || '';
  let target;
  try {
    target = new URL(raw);
  } catch {
    return sendText(res, 400, 'invalid url');
  }
  if (!['https:', 'http:'].includes(target.protocol) || !isAllowedCoverHost(target.hostname)) {
    return sendText(res, 403, 'host not allowed');
  }
  try {
    const hostLow = target.hostname.toLowerCase();
    const isYtImg = hostLow.endsWith('ytimg.com');
    const isDyImg = hostLow.endsWith('douyinpic.com') || hostLow.endsWith('byteimg.com');
    const coverHeaders = { 'User-Agent': LIVE_HEADERS['User-Agent'] };
    if (isDyImg) coverHeaders.Referer = 'https://www.douyin.com/';
    else if (!isYtImg) coverHeaders.Referer = 'https://www.bilibili.com/';
    const upstream = await fetch(target.toString(), { headers: coverHeaders });
    if (!upstream.ok) return sendText(res, upstream.status, 'upstream error');
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
      'Cache-Control': 'public, max-age=86400',
      'Content-Length': buf.length,
    });
    res.end(buf);
  } catch {
    sendText(res, 502, 'cover fetch failed');
  }
}

function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.normalize(path.join(PUBLIC_DIR, safePath));
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    return sendText(res, 403, 'Forbidden');
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    // SPA fallback
    const fallback = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(fallback)) {
      const content = fs.readFileSync(fallback);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Content-Length': content.length,
      });
      return res.end(content);
    }
    return sendText(res, 404, 'Not Found');
  }
  const ext = path.extname(resolved).toLowerCase();
  const content = fs.readFileSync(resolved);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    'Content-Length': content.length,
  });
  res.end(content);
}

async function handleApi(req, res, urlObj) {
  const p = urlObj.pathname;
  const m = req.method;

  // Auth status / login (accessible without session)
  if (p === '/api/auth/status' && m === 'GET') {
    return sendJson(res, 200, {
      enabled: Boolean(store.state.auth?.enabled),
      authenticated: isAuthed(req),
    });
  }

  if (p === '/api/auth/login' && m === 'POST') {
    const body = await readJsonBody(req);
    const auth = store.state.auth;
    if (!auth?.enabled) return sendJson(res, 200, { ok: true });
    if (!verifyPin(body.pin || '', auth.pinSalt, auth.pinHash)) {
      return sendJson(res, 401, { ok: false, error: '访问口令不正确' });
    }
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, Date.now());
    return sendJson(
      res,
      200,
      { ok: true },
      {
        'Set-Cookie': `tvrc_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000`,
      }
    );
  }

  if (p === '/api/auth/logout' && m === 'POST') {
    const cookies = parseCookies(req);
    if (cookies.tvrc_session) sessions.delete(cookies.tvrc_session);
    return sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': 'tvrc_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' }
    );
  }

  if (p === '/api/health' && m === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      version: APP_VERSION,
      buildId: BUILD_ID,
      uptimeSec: Math.round(process.uptime()),
    });
  }

  // Require auth for all remaining APIs if PIN is enabled
  if (!isAuthed(req)) {
    return sendJson(res, 401, { ok: false, error: '需要输入访问口令', authRequired: true });
  }

  if (p === '/api/state' && m === 'GET') {
    return sendJson(res, 200, engine.getSnapshot());
  }

  if (p === '/api/events' && m === 'GET') {
    return engine.attachSse(res);
  }

  if (p === '/api/auth/set-pin' && m === 'POST') {
    const body = await readJsonBody(req);
    const pin = String(body.pin || '').trim();
    sessions.clear();
    if (!pin) {
      store.state.auth = { enabled: false, pinSalt: '', pinHash: '' };
      store.save();
      store.addRecord('security', '已关闭网页访问口令保护');
      engine.broadcast();
      return sendJson(res, 200, { ok: true, enabled: false });
    }
    if (pin.length < 4) {
      return sendJson(res, 400, { ok: false, error: '口令至少需要 4 位字符' });
    }
    const { salt, hash } = hashPin(pin);
    store.state.auth = { enabled: true, pinSalt: salt, pinHash: hash };
    store.save();
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, Date.now());
    store.addRecord('security', '已启用网页访问口令保护');
    engine.broadcast();
    return sendJson(
      res,
      200,
      { ok: true, enabled: true },
      {
        'Set-Cookie': `tvrc_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000`,
      }
    );
  }

  // ---- Import & Library
  if (p === '/api/import' && m === 'POST') {
    const body = await readJsonBody(req);
    const result = await engine.importBatch(body.text || '');
    return sendJson(res, result.ok ? 200 : 400, result);
  }

  if (p === '/api/library' && m === 'GET') {
    return sendJson(res, 200, { items: engine.getSnapshot().library });
  }

  const libFavMatch = p.match(/^\/api\/library\/([^/]+)\/favorite$/);
  if (libFavMatch && m === 'POST') {
    const id = decodeURIComponent(libFavMatch[1]);
    const item = store.state.library.find((x) => x.id === id);
    if (!item) return sendJson(res, 404, { ok: false, error: '条目不存在' });
    item.favorite = !item.favorite;
    store.save();
    engine.broadcast();
    return sendJson(res, 200, { ok: true, favorite: item.favorite });
  }

  const libIdMatch = p.match(/^\/api\/library\/([^/]+)$/);
  if (libIdMatch && m === 'GET') {
    const id = decodeURIComponent(libIdMatch[1]);
    const item = store.state.library.find((x) => x.id === id);
    if (!item) return sendJson(res, 404, { ok: false, error: '条目不存在' });
    return sendJson(res, 200, { ok: true, item });
  }

  if (libIdMatch && m === 'DELETE') {
    const id = decodeURIComponent(libIdMatch[1]);
    const before = store.state.library.length;
    store.state.library = store.state.library.filter((x) => x.id !== id);
    if (store.state.library.length === before) {
      return sendJson(res, 404, { ok: false, error: '条目不存在' });
    }
    // Sync schedules & idle rotation list referencing deleted item
    for (const s of store.state.schedules) {
      if (Array.isArray(s.itemIds)) s.itemIds = s.itemIds.filter((x) => x !== id);
      if (s.itemId === id) s.itemId = (s.itemIds || [])[0] || '';
    }
    if (Array.isArray(store.state.config.idle_content_ids)) {
      store.state.config.idle_content_ids = store.state.config.idle_content_ids.filter((x) => x !== id);
    }
    if (store.state.config.idle_content_id === id) {
      store.state.config.idle_content_id = (store.state.config.idle_content_ids || [])[0] || '';
    }
    store.save();
    store.addRecord('library', `已删除条目 ${id}`);
    engine.broadcast();
    return sendJson(res, 200, { ok: true });
  }

  // ---- Playback controls
  if (p === '/api/playback/start' && m === 'POST') {
    const body = await readJsonBody(req);
    let items = [];
    let startIndex = Number(body.index || 0);
    if (Array.isArray(body.items) && body.items.length > 0) {
      items = body.items;
    } else if (Array.isArray(body.itemIds) && body.itemIds.length > 0) {
      items = body.itemIds
        .map((id) => store.state.library.find((x) => x.id === id))
        .filter(Boolean);
    } else if (body.itemId) {
      const parent = store.state.library.find((x) => x.id === body.itemId);
      if (parent) {
        if (body.episodeId && Array.isArray(parent.episodes)) {
          const epIdx = parent.episodes.findIndex((e) => e.id === body.episodeId);
          if (epIdx >= 0) {
            items = [parent];
            startIndex = epIdx;
          } else {
            items = [parent];
          }
        } else {
          items = [parent];
        }
      }
    }
    const resPlay = await engine.startItems(items, {
      index: startIndex,
      repeat: Boolean(body.repeat),
      startFromZero: Boolean(body.startFromZero),
      trigger: 'manual',
    });
    return sendJson(res, resPlay.ok ? 200 : 400, resPlay);
  }

  if (p === '/api/playback/jump' && m === 'POST') {
    const body = await readJsonBody(req);
    const r = await engine.jumpToIndex(Number(body.index || 0), 'manual');
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/playback/repeat' && m === 'PUT') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, engine.setRepeat(Boolean(body.repeat)));
  }

  if (p === '/api/playback/resume' && m === 'DELETE') {
    const key = urlObj.searchParams.get('key') || '';
    return sendJson(res, 200, engine.clearResume(key));
  }

  if (p === '/api/playback/stop' && m === 'POST') {
    return sendJson(res, 200, await engine.stopPlayback('USER_STOP'));
  }

  if (p === '/api/playback/next' && m === 'POST') {
    const r = await engine.switchStep(1, 'manual');
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/playback/prev' && m === 'POST') {
    const r = await engine.switchStep(-1, 'manual');
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/playback/retry' && m === 'POST') {
    const r = await engine.retryPlayback();
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/playback/random-favorite' && m === 'POST') {
    const r = await engine.playRandomFavorite();
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  // ---- Schedules
  if (p === '/api/schedules' && m === 'POST') {
    const body = await readJsonBody(req);
    const title = String(body.title || '').trim();
    const hour = Number(body.hour);
    const minute = Number(body.minute);
    const days = Array.isArray(body.days)
      ? [...new Set(body.days.map(Number).filter((d) => d >= 1 && d <= 7))].sort((a, b) => a - b)
      : [];
    const itemIds = Array.isArray(body.itemIds)
      ? body.itemIds.map(String).filter(Boolean)
      : body.itemId
        ? [String(body.itemId)]
        : [];
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
      return sendJson(res, 400, { ok: false, error: '时间格式不正确' });
    }
    if (itemIds.length === 0) {
      return sendJson(res, 400, { ok: false, error: '请至少选择一个可播条目' });
    }
    const firstItem = store.state.library.find((x) => x.id === itemIds[0]);
    const schedule = {
      id: safeId('sch'),
      itemId: itemIds[0],
      itemIds,
      title: title || firstItem?.title || '定时播放',
      hour,
      minute,
      days, // empty = 仅一次
      wake: body.wake !== false,
      enabled: body.enabled !== false,
      lastRunKey: '',
    };
    store.state.schedules.push(schedule);
    store.state.schedules.sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute));
    store.save();
    store.addRecord('schedule', `新增节目单：${schedule.title} (${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')})`);
    engine.broadcast();
    return sendJson(res, 200, { ok: true, schedule });
  }

  const schToggleMatch = p.match(/^\/api\/schedules\/([^/]+)\/toggle$/);
  if (schToggleMatch && m === 'POST') {
    const id = decodeURIComponent(schToggleMatch[1]);
    const s = store.state.schedules.find((x) => x.id === id);
    if (!s) return sendJson(res, 404, { ok: false, error: '节目单不存在' });
    const body = await readJsonBody(req);
    s.enabled = typeof body.enabled === 'boolean' ? body.enabled : !s.enabled;
    store.save();
    engine.broadcast();
    return sendJson(res, 200, { ok: true, schedule: s });
  }

  const schRunMatch = p.match(/^\/api\/schedules\/([^/]+)\/run$/);
  if (schRunMatch && m === 'POST') {
    const id = decodeURIComponent(schRunMatch[1]);
    const s = store.state.schedules.find((x) => x.id === id);
    if (!s) return sendJson(res, 404, { ok: false, error: '节目单不存在' });
    const r = await engine.runSchedule(s);
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  const schIdMatch = p.match(/^\/api\/schedules\/([^/]+)$/);
  if (schIdMatch && m === 'PUT') {
    const id = decodeURIComponent(schIdMatch[1]);
    const s = store.state.schedules.find((x) => x.id === id);
    if (!s) return sendJson(res, 404, { ok: false, error: '节目单不存在' });
    const body = await readJsonBody(req);
    if (typeof body.title === 'string' && body.title.trim()) s.title = body.title.trim();
    if (body.hour !== undefined && body.hour !== null && body.hour !== '' && Number.isInteger(Number(body.hour))) {
      s.hour = Math.max(0, Math.min(23, Number(body.hour)));
    }
    if (body.minute !== undefined && body.minute !== null && body.minute !== '' && Number.isInteger(Number(body.minute))) {
      s.minute = Math.max(0, Math.min(59, Number(body.minute)));
    }
    if (Array.isArray(body.days)) {
      s.days = [...new Set(body.days.map(Number).filter((d) => d >= 1 && d <= 7))].sort((a, b) => a - b);
    }
    if (Array.isArray(body.itemIds) && body.itemIds.length > 0) {
      s.itemIds = body.itemIds.map(String).filter(Boolean);
      s.itemId = s.itemIds[0];
    }
    if (typeof body.wake === 'boolean') s.wake = body.wake;
    if (typeof body.enabled === 'boolean') s.enabled = body.enabled;
    store.state.schedules.sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute));
    store.save();
    engine.broadcast();
    return sendJson(res, 200, { ok: true, schedule: s });
  }

  if (schIdMatch && m === 'DELETE') {
    const id = decodeURIComponent(schIdMatch[1]);
    store.state.schedules = store.state.schedules.filter((x) => x.id !== id);
    store.save();
    engine.broadcast();
    return sendJson(res, 200, { ok: true });
  }

  // ---- Monitors
  if (p === '/api/monitors' && m === 'POST') {
    const body = await readJsonBody(req);
    const raw = String(body.room || body.roomId || '').trim();
    const match = raw.match(/(\d{1,12})/);
    if (!match) return sendJson(res, 400, { ok: false, error: '请输入有效的直播间号或直播链接' });
    const roomId = Number(match[1]);
    let title = String(body.title || '').trim() || `直播间 ${roomId}`;
    let lastLive = false;
    let online = 0;
    try {
      const info = await bili.getRoomInfo(roomId);
      if (!body.title) title = info.anchorName ? `${info.anchorName} · ${info.title}` : info.title;
      lastLive = info.live;
      online = info.online;
      engine.roomLiveCache[roomId] = info;
    } catch {
      // Allow adding even if offline/rate-limited
    }
    const existing = store.state.monitors.find((x) => Number(x.roomId) === roomId);
    if (existing) {
      existing.title = title;
      existing.enabled = true;
      existing.lastLive = lastLive;
      existing.online = online;
      store.save();
      engine.broadcast();
      return sendJson(res, 200, { ok: true, monitor: existing, updated: true });
    }
    const monitor = {
      roomId,
      title,
      enabled: true,
      priority: Number(body.priority || 0),
      allowOverride: Boolean(body.allowOverride),
      autoWake: body.autoWake !== false,
      lastLive,
      lastChangeAt: Date.now(),
      lastCheckedAt: Date.now(),
      online,
    };
    store.state.monitors.unshift(monitor);
    store.save();
    store.addRecord('monitor', `添加监控直播间：${title} (${roomId})`);
    engine.broadcast();
    return sendJson(res, 200, { ok: true, monitor });
  }

  if (p === '/api/monitors/check-now' && m === 'POST') {
    const r = await engine.refreshMonitors(false);
    return sendJson(res, 200, r);
  }

  const monMatch = p.match(/^\/api\/monitors\/(\d+)$/);
  if (monMatch && m === 'PATCH') {
    const roomId = Number(monMatch[1]);
    const mon = store.state.monitors.find((x) => Number(x.roomId) === roomId);
    if (!mon) return sendJson(res, 404, { ok: false, error: '监控项不存在' });
    const body = await readJsonBody(req);
    if (typeof body.enabled === 'boolean') mon.enabled = body.enabled;
    if (typeof body.priority === 'number') mon.priority = body.priority;
    if (typeof body.allowOverride === 'boolean') mon.allowOverride = body.allowOverride;
    if (typeof body.autoWake === 'boolean') mon.autoWake = body.autoWake;
    if (typeof body.title === 'string' && body.title.trim()) mon.title = body.title.trim();
    store.save();
    engine.broadcast();
    return sendJson(res, 200, { ok: true, monitor: mon });
  }

  if (monMatch && m === 'DELETE') {
    const roomId = Number(monMatch[1]);
    store.state.monitors = store.state.monitors.filter((x) => Number(x.roomId) !== roomId);
    store.save();
    engine.broadcast();
    return sendJson(res, 200, { ok: true });
  }

  // ---- Config & Device
  if (p === '/api/config' && m === 'PUT') {
    const body = await readJsonBody(req);
    const nextCfg = {
      ...store.state.config,
      ...body,
      switch_seconds: Number(body.switch_seconds ?? store.state.config.switch_seconds),
      status_seconds: Number(body.status_seconds ?? store.state.config.status_seconds),
      pick_count: Number(body.pick_count ?? store.state.config.pick_count),
      port: Number(body.port ?? store.state.config.port),
      idle_timeout_minutes: Number(body.idle_timeout_minutes ?? store.state.config.idle_timeout_minutes),
      live_qn: Number(body.live_qn ?? store.state.config.live_qn),
      tv: String(body.tv ?? store.state.config.tv).trim(),
      public_host: String(body.public_host ?? store.state.config.public_host).trim(),
      mpv_pkg: String(body.mpv_pkg ?? store.state.config.mpv_pkg).trim() || 'is.xyz.mpv',
      mpv_activity:
        String(body.mpv_activity ?? store.state.config.mpv_activity).trim() || 'is.xyz.mpv/.MPVActivity',
      control_mode:
        body.control_mode === undefined
          ? store.state.config.control_mode || 'adb'
          : String(body.control_mode),
      auto_resume:
        typeof body.auto_resume === 'boolean'
          ? body.auto_resume
          : store.state.config.auto_resume !== false,
      idle_content_ids: (() => {
        if (body.idle_content_ids !== undefined) {
          const arr = Array.isArray(body.idle_content_ids) ? body.idle_content_ids : [];
          return [...new Set(arr.map((x) => String(x || '').trim()).filter(Boolean))];
        }
        if (body.idle_content_id !== undefined) {
          const one = String(body.idle_content_id || '').trim();
          return one ? [one] : [];
        }
        if (Array.isArray(store.state.config.idle_content_ids) && store.state.config.idle_content_ids.length > 0) {
          return [...new Set(store.state.config.idle_content_ids.map((x) => String(x || '').trim()).filter(Boolean))];
        }
        return store.state.config.idle_content_id ? [String(store.state.config.idle_content_id).trim()] : [];
      })(),
      idle_content_id: (() => {
        if (body.idle_content_ids !== undefined) {
          const arr = Array.isArray(body.idle_content_ids) ? body.idle_content_ids : [];
          const first = arr.map((x) => String(x || '').trim()).find(Boolean);
          return first || '';
        }
        if (body.idle_content_id !== undefined) {
          return String(body.idle_content_id || '').trim();
        }
        return (Array.isArray(store.state.config.idle_content_ids) && store.state.config.idle_content_ids[0])
          || store.state.config.idle_content_id
          || '';
      })(),
      idle_random_favorite:
        typeof body.idle_random_favorite === 'boolean'
          ? body.idle_random_favorite
          : Boolean(store.state.config.idle_random_favorite),
      repeat_playlist:
        typeof body.repeat_playlist === 'boolean'
          ? body.repeat_playlist
          : Boolean(store.state.config.repeat_playlist),
    };
    const errors = validateConfig(nextCfg);
    if (errors.length > 0) {
      return sendJson(res, 400, { ok: false, errors });
    }
    const prevPort = Number(store.state.config.port || 8100);
    store.state.config = nextCfg;
    store.save();
    if (Number(nextCfg.port || 8100) !== prevPort) {
      startLanRelay();
    }
    store.addRecord('config', `已保存配置`);
    engine.broadcast();
    return sendJson(res, 200, { ok: true, config: nextCfg });
  }

  if (p === '/api/douyin/cookie/status' && m === 'GET') {
    return sendJson(res, 200, { ok: true, ...readDouyinCookieStatus(DATA_DIR) });
  }

  if (p === '/api/douyin/cookie' && m === 'POST') {
    const body = await readJsonBody(req, 3 * 1024 * 1024);
    const parsed = parseDouyinCookieText(body.content || body.cookie || '');
    if (!parsed.ok) {
      return sendJson(res, 400, { ok: false, error: parsed.error, ...parsed.meta });
    }
    const meta = saveDouyinCookies(DATA_DIR, parsed);
    engine.douyin.setCookieFile(path.join(DATA_DIR, 'douyin_cookie.json'));
    store.addRecord('config', `已更新抖音 Cookie（${meta.cookieCount} 项，格式 ${meta.format}）`);
    engine.broadcast();
    return sendJson(res, 200, { ok: true, ...meta });
  }

  if (p === '/api/douyin/cookie' && m === 'DELETE') {
    const meta = clearDouyinCookies(DATA_DIR);
    engine.douyin.setCookieFile(path.join(DATA_DIR, 'douyin_cookie.json'));
    store.addRecord('config', '已清除抖音 Cookie');
    engine.broadcast();
    return sendJson(res, 200, { ok: true, ...meta });
  }

  if (p === '/api/config/migrate-legacy' && m === 'POST') {
    const body = await readJsonBody(req);
    const input = typeof body.text === 'string' ? body.text : body.config || body;
    const result = migrateLegacyConfig(input);
    if (body.apply && result.ok) {
      const prevPort = Number(store.state.config.port || 8100);
      store.state.config = { ...store.state.config, ...result.config };
      store.save();
      if (Number(store.state.config.port || 8100) !== prevPort) {
        startLanRelay();
      }
      store.addRecord('config', `已迁移旧版配置（${result.notes.length} 条说明）`);
      engine.broadcast();
    }
    return sendJson(res, result.ok || !body.apply ? 200 : 400, result);
  }

  if (p === '/api/selftest' && m === 'POST') {
    const items = await engine.runSelfTest();
    engine.broadcast();
    return sendJson(res, 200, { ok: true, items });
  }

  if (p === '/api/tv/connect' && m === 'POST') {
    const body = await readJsonBody(req);
    const r = await engine.connectTv(body.address || '');
    if (r.ok && body.save && body.address) {
      store.state.config.tv = String(body.address).trim();
      store.save();
      engine.broadcast();
    }
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/tv/key' && m === 'POST') {
    const body = await readJsonBody(req);
    const r = await engine.sendTvKey(body.key || '');
    return sendJson(res, r.ok ? 200 : 400, r);
  }

  if (p === '/api/tv/probe' && m === 'POST') {
    const probe = await engine.probeTvState();
    return sendJson(res, 200, { ok: true, probe });
  }

  if (p === '/api/tv/screenshot' && m === 'GET') {
    try {
      const png = await engine.captureTvScreenshot();
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-store',
        'Content-Length': png.length,
      });
      return res.end(png);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || '截图失败' });
    }
  }

  if (p === '/api/tv/scan' && m === 'POST') {
    const r = await engine.scanLanTvs();
    return sendJson(res, 200, { ok: true, ...r });
  }

  if (p === '/api/tv/local-media' && m === 'POST') {
    try {
      const r = await engine.scanLocalMedia();
      return sendJson(res, 200, { ok: true, ...r });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || '扫描电视本地视频失败' });
    }
  }

  if (p === '/api/library/import-local' && m === 'POST') {
    const body = await readJsonBody(req);
    const files = Array.isArray(body.files) ? body.files : [];
    const { host, port } = parseHostPort(store.state.config.tv, 5555);
    const added = [];
    for (const f of files.slice(0, 100)) {
      if (!f?.path || !isAllowedLocalPath(f.path)) continue;
      const boundHost = host || '';
      const boundUrl = boundHost ? buildTvLocalUri(boundHost, port, f.path) : f.url;
      if (!boundUrl) continue;
      const hash = crypto.createHash('sha1').update(boundUrl).digest('hex').slice(0, 14);
      const { item } = store.upsertLibraryItem({
        id: `tv-local-${hash}`,
        kind: 'VIDEO',
        title: f.name || String(f.path).split('/').pop(),
        subtitle: `电视本地 · ${boundHost ? `${boundHost}:${port}` : f.root || f.tvAddress || ''}`,
        sourceUrl: boundUrl,
      });
      added.push(item);
    }
    store.addRecord('import', `导入电视本地视频 ${added.length} 条`);
    engine.broadcast();
    return sendJson(res, 200, { ok: true, items: added });
  }

  if (p === '/api/tvs/check' && m === 'POST') {
    const body = await readJsonBody(req);
    const results = await engine.checkMultipleTvs(body.addresses || '');
    return sendJson(res, 200, { ok: true, results });
  }

  if (p === '/api/diagnostics/export' && m === 'GET') {
    const txt = store.buildDiagnosticsText(engine.playback, engine.relayStats, engine.lastSelfTest);
    return sendText(res, 200, txt, 'text/plain; charset=utf-8', {
      'Content-Disposition': `attachment; filename="tvrc-diag-${Date.now()}.txt"`,
    });
  }

  if (p === '/api/diagnostics/clear' && m === 'POST') {
    store.state.traces = [];
    store.state.records = [];
    store.addRecord('system', '已清空历史诊断记录');
    engine.broadcast();
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { ok: false, error: `未知接口: ${m} ${p}` });
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const p = urlObj.pathname;

    if (p === '/relay/status' || p === '/status') {
      return sendJson(res, 200, {
        ok: true,
        schemaVersion: 1,
        capabilities: ['live', 'video', 'status', 'web'],
        rooms: [...engine.allowedLiveRooms()].sort((a, b) => a - b),
        stats: engine.relayStats,
      });
    }
    if (p === '/relay/live' || p === '/live' || p === '/live.flv') {
      return await handleRelayLive(req, res, urlObj);
    }
    if (p === '/relay/video' || p === '/video') {
      return await handleRelayVideo(req, res, urlObj);
    }
    if (p.startsWith('/yt/')) {
      return await handleYoutubeRelay(req, res, urlObj);
    }
    if (p === '/dy/video') {
      return await handleDouyinRelay(req, res, urlObj);
    }
    if (p === '/api/proxy/cover') {
      return await handleCoverProxy(res, urlObj);
    }
    if (p.startsWith('/api/')) {
      return await handleApi(req, res, urlObj);
    }
    return serveStatic(req, res, p);
  } catch (err) {
    const statusCode = Number(err?.statusCode) || 500;
    if (statusCode >= 500) console.error('[tvrc-web] request error:', err);
    if (!res.headersSent) {
      sendJson(res, statusCode, { ok: false, error: err?.message || '服务器内部错误' });
    } else {
      res.end();
    }
  }
});

// Dedicated LAN media relay listener on 0.0.0.0:<config.port> (default 8100)
// Exposes ONLY /status, /live, /live.flv, /video for the local TV (no web UI or /api/*).
let relayServer = null;
function startLanRelay() {
  const relayPort = Number(store.state.config.port || 8100);
  if (relayServer) {
    try {
      relayServer.close();
    } catch {
      // ignore
    }
  }
  relayServer = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const p = urlObj.pathname;
      if (p === '/status') {
        return sendJson(res, 200, {
          ok: true,
          schemaVersion: 1,
          capabilities: ['live', 'video', 'status'],
          rooms: [...engine.allowedLiveRooms()].sort((a, b) => a - b),
        });
      }
      if (p === '/live' || p === '/live.flv' || p === '/relay/live') {
        return await handleRelayLive(req, res, urlObj);
      }
      if (p === '/video' || p === '/relay/video') {
        return await handleRelayVideo(req, res, urlObj);
      }
      if (p.startsWith('/yt/')) {
        return await handleYoutubeRelay(req, res, urlObj);
      }
      if (p === '/dy/video') {
        return await handleDouyinRelay(req, res, urlObj);
      }
      return sendText(res, 404, 'not found\n');
    } catch (err) {
      if (!res.headersSent) sendText(res, 502, `relay error: ${err?.message || ''}\n`);
      else res.end();
    }
  });
  relayServer.on('error', (err) => {
    console.error(`[tvrc-relay] failed to bind 0.0.0.0:${relayPort}:`, err?.message || err);
  });
  relayServer.listen(relayPort, '0.0.0.0', () => {
    console.log(`[tvrc-relay] LAN media relay listening on http://0.0.0.0:${relayPort}`);
  });
}

engine.init().then(() => {
  startLanRelay();
  server.listen(PORT, HOST, () => {
    console.log(`[tvrc-web] listening on http://${HOST}:${PORT} (${BUILD_ID})`);
  });
});

process.on('SIGTERM', () => {
  engine.destroy();
  try { relayServer?.close(); } catch {}
  server.close(() => process.exit(0));
});
process.on('SIGINT', () => {
  engine.destroy();
  try { relayServer?.close(); } catch {}
  server.close(() => process.exit(0));
});
