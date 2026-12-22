import { parseDouyinUrl } from './douyin.mjs';
import { parseYoutubeUrl } from './youtube.mjs';
import crypto from 'node:crypto';
import net from 'node:net';
import { URL } from 'node:url';

export const BILI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

export const LIVE_HEADERS = {
  'User-Agent': BILI_UA,
  Referer: 'https://live.bilibili.com/',
};

export const WEB_HEADERS = {
  'User-Agent': BILI_UA,
  Referer: 'https://www.bilibili.com/',
};

export const SPACE_HEADERS = {
  'User-Agent': BILI_UA,
  Referer: 'https://space.bilibili.com/',
};

export const LIVE_QN_CHOICES = [
  { value: 80, label: '流畅 (80)' },
  { value: 150, label: '高清 (150)' },
  { value: 250, label: '超清 (250)' },
  { value: 400, label: '蓝光 (400)' },
  { value: 10000, label: '原画 (10000)' },
];

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

const DIRECT_MEDIA_EXTS = new Set(['mp4', 'mkv', 'webm', 'mov', 'm3u8', 'mpd']);
const STREAM_ADDR_RE = /http:\/\/[^\s/]+\/[a-f0-9]{32}\/(?:stream|metadata)[^\s]*/gi;
const URL_PATTERN = /https?:\/\/[^\s'"<>\u4e00-\u9fa5，。；、）】」』]+/g;
const BVID_RE = /^BV[0-9A-Za-z]{8,}$/;

export function redactStreamUrl(text = '') {
  return String(text || '').replace(STREAM_ADDR_RE, '已隐藏的媒体地址');
}

export function isValidBvid(bvid) {
  return BVID_RE.test(String(bvid || '').trim());
}

export function detectLegacyWebSite(rawUrl) {
  try {
    const uri = new URL(rawUrl);
    if (uri.protocol !== 'https:' || uri.username || uri.password) return null;
    if (uri.port && uri.port !== '443') return null;
    const host = uri.hostname.toLowerCase();
    const matches = (d) => host === d || host.endsWith(`.${d}`);
    if (matches('douyin.com')) return '抖音';
    if (matches('iqiyi.com') || matches('iq.com')) return '爱奇艺';
    if (matches('youtube.com') || matches('youtu.be')) return 'YouTube';
    return null;
  } catch {
    return null;
  }
}

export function detectDirectMedia(rawUrl) {
  try {
    const uri = new URL(rawUrl);
    if (!['http:', 'https:'].includes(uri.protocol) || !uri.hostname || uri.username || uri.password) {
      return null;
    }
    const ext = uri.pathname.split('.').pop()?.toLowerCase() || '';
    if (!uri.pathname.includes('.') || !DIRECT_MEDIA_EXTS.has(ext)) return null;
    return uri.toString();
  } catch {
    return null;
  }
}

export function extractUrls(raw) {
  const text = String(raw || '').replace(/\u200b/g, '');
  if (!text.trim()) return [];
  return [...text.matchAll(URL_PATTERN)].map((m) => m[0].replace(/[.,)\]>]+$/, ''));
}

export function pickBiliUrl(raw) {
  const urls = extractUrls(raw);
  if (urls.length === 0) return null;
  return (
    urls.find((u) => u.includes('bilibili.com') || u.includes('b23.tv') || u.includes('bili2233')) ||
    urls[0]
  );
}

export function splitBatchInputs(raw) {
  const text = String(raw || '').replace(/\u200b/g, '').trim();
  if (!text) return [];
  const lines = text
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (lines.length <= 1) {
    const urls = extractUrls(text);
    if (urls.length > 1) return urls;
    return lines;
  }
  return lines;
}

export function parseSource(raw) {
  const text = String(raw || '').replace(/\u200b/g, '').trim();
  if (!text) return { type: 'unknown' };

  let uri = null;
  try {
    uri = new URL(text);
  } catch {
    uri = null;
  }

  if (uri && (uri.username || uri.password)) {
    return { type: 'unknown' };
  }

  if (text.includes('b23.tv') || text.includes('bili2233.cn')) {
    const m = text.match(/https?:\/\/(?:b23\.tv|bili2233\.cn)\/\S+/);
    if (m) return { type: 'short_link', url: m[0].replace(/[.,)\]>]+$/, '') };
  }

  if (uri) {
    const host = uri.hostname.toLowerCase();
    const path = uri.pathname;
    const sp = uri.searchParams;
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
      const listMatch = path.match(/\/(?:list|medialist\/play)\/(\d+)/);
      if (listMatch) {
        const mid = Number(listMatch[1]);
        const sid = Number(sp.get('sid') || sp.get('business_id') || 0);
        if (mid > 0 && sid > 0) {
          const business = sp.get('business');
          if (business === 'space_series') return { type: 'series', mid, listId: sid };
          if (business === 'space_collection') return { type: 'medialist', mid, listId: sid };
          return { type: 'season', mid, seasonId: sid };
        }
      }
    }
  }

  const liveMatch = text.match(/live\.bilibili\.com\/(?:blanc\/)?(\d+)/);
  if (liveMatch) return { type: 'live', roomId: Number(liveMatch[1]) };

  const seriesMatch = text.match(/space\.bilibili\.com\/(\d+)\/lists\/(\d+)/);
  if (seriesMatch) {
    const mid = Number(seriesMatch[1]);
    const id = Number(seriesMatch[2]);
    if (uri && uri.searchParams.get('type') === 'season') {
      return { type: 'season', mid, seasonId: id };
    }
    return { type: 'series', mid, listId: id };
  }

  const seasonMatch = text.match(/space\.bilibili\.com\/(\d+)\/channel\/collectiondetail\?[^#]*\bsid=(\d+)/);
  if (seasonMatch) {
    return { type: 'season', mid: Number(seasonMatch[1]), seasonId: Number(seasonMatch[2]) };
  }

  const videoMatch = text.match(/(?:bilibili\.com\/video\/|^)(BV[0-9A-Za-z]{8,})/);
  if (videoMatch) {
    const page = Math.max(1, Number(uri?.searchParams.get('p') || 1) || 1);
    return { type: 'video', bvid: videoMatch[1], page };
  }

  const spaceMatch = text.match(/space\.bilibili\.com\/(\d+)/);
  if (spaceMatch) return { type: 'up', mid: Number(spaceMatch[1]) };

  if (/^\d{1,12}$/.test(text)) return { type: 'live', roomId: Number(text) };

  const direct = detectDirectMedia(text);
  if (direct) return { type: 'direct_media', url: direct };

  const yt = parseYoutubeUrl(text);
  if (yt) return yt;

  const dy = parseDouyinUrl(text);
  if (dy) return dy;

  const legacySite = detectLegacyWebSite(text);
  if (legacySite) return { type: 'web_page', site: legacySite, url: text };

  return { type: 'unknown' };
}

export function describeSource(source) {
  switch (source.type) {
    case 'live':
      return `直播间 ${source.roomId}`;
    case 'video':
      return `视频 ${source.bvid}${source.page > 1 ? ` (P${source.page})` : ''}`;
    case 'series':
      return `系列 mid=${source.mid} id=${source.listId}`;
    case 'season':
      return `合集 mid=${source.mid} sid=${source.seasonId}`;
    case 'medialist':
      return `收藏夹 mid=${source.mid} id=${source.listId}`;
    case 'up':
      return `UP 主 ${source.mid}`;
    case 'short_link':
      return `短链 ${source.url}`;
    case 'direct_media':
      return `视频直链`;
    case 'web_page':
      return `网页链接 (${source.site})`;
    default:
      return '无法识别';
  }
}

export function signWbiParams(params, imgKey, subKey, wts = Math.floor(Date.now() / 1000)) {
  const origin = `${imgKey}${subKey}`;
  let mixinKey = '';
  for (let i = 0; i < 32; i += 1) {
    const idx = MIXIN_KEY_ENC_TAB[i];
    if (idx < origin.length) mixinKey += origin[idx];
  }
  const clean = (v) => String(v).replace(/[!'()*]/g, '');
  const enc = (v) =>
    encodeURIComponent(v).replace(/[!'()*]/g, (ch) =>
      `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
    );
  const keys = Object.keys(params)
    .filter((k) => params[k] !== null && params[k] !== undefined)
    .sort();
  const pairs = keys.map((k) => `${enc(k)}=${enc(clean(params[k]))}`);
  pairs.push(`wts=${wts}`);
  const query = pairs.join('&');
  const wRid = crypto.createHash('md5').update(`${query}${mixinKey}`).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function followShortLink(startUrl, maxHops = 5, timeoutMs = 8000) {
  let current = startUrl;
  const hops = [current];
  for (let i = 0; i < maxHops; i += 1) {
    const res = await fetchWithTimeout(
      current,
      {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': BILI_UA },
      },
      timeoutMs
    );
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current).toString();
      hops.push(current);
      // Consume/cancel body safely
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      continue;
    }
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    return { finalUrl: current, hops };
  }
  return { finalUrl: current, hops };
}

export async function expandSource(raw, timeoutMs = 8000) {
  const text = String(raw || '').replace(/\u200b/g, '').trim();
  if (!text) return { source: { type: 'unknown' }, hops: [], note: '输入为空', raw: text };

  const candidate = pickBiliUrl(text) || text;
  let source = parseSource(candidate);
  let hops = [];

  if (source.type === 'short_link') {
    try {
      const followed = await followShortLink(source.url, 5, timeoutMs);
      hops = followed.hops;
      if (followed.finalUrl !== source.url) {
        source = parseSource(followed.finalUrl);
      }
      if (source.type === 'short_link') {
        return {
          source,
          hops,
          note: `短链跳转后仍不是可识别地址：${followed.finalUrl}`,
          raw: candidate,
        };
      }
    } catch (err) {
      return {
        source,
        hops: [source.url],
        note: `短链展开失败（${err?.message || '网络错误'}），请改用网页地址`,
        raw: candidate,
      };
    }
  }

  return {
    source,
    hops,
    note: describeSource(source),
    raw: candidate,
  };
}

export function isAllowedCoverHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return (
    h === 'hdslb.com' ||
    h.endsWith('.hdslb.com') ||
    h === 'biliimg.com' ||
    h.endsWith('.biliimg.com') ||
    h === 'bilivideo.com' ||
    h.endsWith('.bilivideo.com') ||
    h === 'ytimg.com' ||
    h.endsWith('.ytimg.com') ||
    h === 'douyinpic.com' ||
    h.endsWith('.douyinpic.com') ||
    h === 'byteimg.com' ||
    h.endsWith('.byteimg.com')
  );
}

export function normalizeCoverUrl(url) {
  if (!url) return '';
  if (url.startsWith('//')) return `https:${url}`;
  return url.replace(/^http:\/\//i, 'https://');
}

export function parseWbiKeys(navJson) {
  const imgUrl = navJson?.data?.wbi_img?.img_url || '';
  const subUrl = navJson?.data?.wbi_img?.sub_url || '';
  const extract = (u) => {
    const file = String(u).split('/').pop() || '';
    const dot = file.indexOf('.');
    return dot > 0 ? file.slice(0, dot) : file;
  };
  const imgKey = extract(imgUrl);
  const subKey = extract(subUrl);
  if (!imgKey || !subKey) return null;
  return { imgKey, subKey };
}

export class BiliClient {
  constructor() {
    this._cookie = '';
    this._cookieAt = 0;
    this._wbiKeys = null;
    this._wbiAt = 0;
    this._anchorCache = new Map(); // uid -> { name, at }
  }

  async _getJson(url, headers = WEB_HEADERS, timeoutMs = 12000) {
    const res = await fetchWithTimeout(url, { method: 'GET', headers }, timeoutMs);
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} (${url})`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`响应不是合法 JSON`);
    }
  }

  async getAnonCookie() {
    if (this._cookie && Date.now() - this._cookieAt < 6 * 3600 * 1000) {
      return this._cookie;
    }
    try {
      const json = await this._getJson('https://api.bilibili.com/x/frontend/finger/spi', LIVE_HEADERS, 8000);
      const b3 = json?.data?.b_3;
      const b4 = json?.data?.b_4;
      if (b3 && b4) {
        this._cookie = `buvid3=${b3}; buvid4=${b4}`;
        this._cookieAt = Date.now();
      }
    } catch {
      // Non-fatal fallback
    }
    return this._cookie;
  }

  async _liveApiHeaders() {
    const cookie = await this.getAnonCookie();
    return cookie ? { ...LIVE_HEADERS, Cookie: cookie } : { ...LIVE_HEADERS };
  }

  async checkNav() {
    const json = await this._getJson('https://api.bilibili.com/x/web-interface/nav', LIVE_HEADERS, 8000);
    return { ok: true, code: json?.code ?? 0 };
  }

  async getRoomInfo(roomId) {
    const url = `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(roomId)}`;
    const json = await this._getJson(url, LIVE_HEADERS, 12000);
    if (json?.code !== 0 || !json?.data) {
      throw new Error(`直播间信息接口报错 code=${json?.code ?? 'unknown'} ${json?.message || ''}`.trim());
    }
    const d = json.data;
    const realRoomId = Number(d.room_id || roomId);
    let anchorName = '';
    if (d.uid) {
      const cached = this._anchorCache.get(String(d.uid));
      if (cached && Date.now() - cached.at < 6 * 3600 * 1000) {
        anchorName = cached.name;
      } else {
        try {
          const uRes = await this._getJson(
            `https://api.live.bilibili.com/live_user/v1/Master/info?uid=${encodeURIComponent(d.uid)}`,
            LIVE_HEADERS,
            6000
          );
          anchorName = uRes?.data?.info?.uname || '';
          if (anchorName) {
            this._anchorCache.set(String(d.uid), { name: anchorName, at: Date.now() });
          }
        } catch {
          // optional enrichment
        }
      }
    }
    return {
      roomId: realRoomId,
      shortId: Number(d.short_id || 0),
      live: Number(d.live_status) === 1,
      liveStatus: Number(d.live_status || 0),
      title: d.title || `直播间 ${realRoomId}`,
      areaName: d.area_name || '',
      parentAreaName: d.parent_area_name || '',
      online: Number(d.online || 0),
      cover: normalizeCoverUrl(d.user_cover || d.keyframe || ''),
      anchorName,
    };
  }

  async getFlvStream(roomId, qn = 250) {
    const headers = await this._liveApiHeaders();
    const url =
      `https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo` +
      `?room_id=${encodeURIComponent(roomId)}` +
      `&protocol=0,1&format=0,1,2&codec=0,1&qn=${encodeURIComponent(qn)}&platform=web&ptype=8`;
    const json = await this._getJson(url, headers, 12000);
    if (json?.code && json.code !== 0) {
      throw new Error(`playurl code=${json.code} ${json.message || ''}`.trim());
    }
    const streams = json?.data?.playurl_info?.playurl?.stream;
    if (!Array.isArray(streams) || streams.length === 0) {
      throw new Error(`直播间 ${roomId} 未开播、轮播中或暂无可用直播流`);
    }
    // Prefer http_stream/flv/avc, then any http_stream/flv
    let fallback = null;
    for (const s of streams) {
      const proto = s?.protocol_name;
      for (const f of s?.format || []) {
        const fmt = f?.format_name;
        for (const c of f?.codec || []) {
          const codec = c?.codec_name;
          const ui = c?.url_info?.[0];
          if (!ui?.host || !c?.base_url) continue;
          if (proto === 'http_stream' && fmt === 'flv') {
            const candidate = {
              roomId: Number(roomId),
              url: `${ui.host}${c.base_url}${ui.extra || ''}`,
              host: ui.host,
              qn: Number(c.current_qn || qn),
              codec,
            };
            if (codec === 'avc') return candidate;
            if (!fallback) fallback = candidate;
          }
        }
      }
    }
    if (fallback) return fallback;
    throw new Error(`直播间 ${roomId} 没有可用的 HTTP-FLV 流`);
  }

  /**
   * 直播预检：切台前确认目标直播源返回 FLV 文件头 ("FLV")。
   */
  async preflightFlv(roomId, qn = 250, timeoutMs = 6000) {
    const t0 = Date.now();
    const stream = await this.getFlvStream(roomId, qn);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(stream.url, {
        method: 'GET',
        headers: { ...LIVE_HEADERS },
        signal: ctrl.signal,
      });
      if (!res.ok) {
        throw new Error(`预检返回 HTTP ${res.status}`);
      }
      const reader = res.body?.getReader();
      if (!reader) throw new Error('预检响应体为空');
      const { value } = await reader.read();
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      if (!value || value.length < 3) {
        throw new Error('预检未读到直播流数据');
      }
      const isFlv = value[0] === 0x46 && value[1] === 0x4c && value[2] === 0x56; // "FLV"
      if (!isFlv) {
        throw new Error('预检响应头不是有效的 FLV 流');
      }
      return {
        ok: true,
        roomId: Number(roomId),
        host: stream.host,
        qn: stream.qn,
        codec: stream.codec,
        elapsedMs: Date.now() - t0,
      };
    } finally {
      clearTimeout(timer);
      ctrl.abort();
    }
  }

  async getVideoView(bvid) {
    const url = `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;
    const json = await this._getJson(url, WEB_HEADERS, 12000);
    if (json?.code !== 0 || !json?.data) {
      throw new Error(`视频信息接口报错 code=${json?.code ?? 'unknown'} ${json?.message || ''}`.trim());
    }
    const d = json.data;
    const pages = Array.isArray(d.pages)
      ? d.pages.map((p, idx) => ({
          page: Number(p.page || idx + 1),
          cid: Number(p.cid),
          title: p.part || `P${idx + 1}`,
          durationMs: Number(p.duration || 0) * 1000,
        }))
      : [];
    let ugcSeason = null;
    if (d.ugc_season && Array.isArray(d.ugc_season.sections)) {
      const seasonEpisodes = [];
      for (const sec of d.ugc_season.sections) {
        const secTitle = sec?.title || '';
        for (const ep of sec?.episodes || []) {
          if (!ep?.bvid) continue;
          const epCover = normalizeCoverUrl(ep.arc?.pic || d.pic || '');
          const epPages = Array.isArray(ep.pages) && ep.pages.length > 0 ? ep.pages : [];
          if (epPages.length > 1) {
            epPages.forEach((p, idx) => {
              const pNum = Number(p.page || idx + 1);
              const pCid = Number(p.cid || ep.cid || 0);
              const baseTitle = ep.title || ep.arc?.title || ep.bvid;
              seasonEpisodes.push({
                bvid: ep.bvid,
                cid: pCid,
                page: pNum,
                title: p.part ? `${baseTitle} · P${pNum} ${p.part}` : `${baseTitle} · P${pNum}`,
                cover: epCover,
                durationMs: Number(p.duration || 0) * 1000,
                sectionTitle: secTitle,
              });
            });
          } else {
            seasonEpisodes.push({
              bvid: ep.bvid,
              cid: Number(ep.cid || ep.page?.cid || epPages[0]?.cid || 0),
              page: 1,
              title: ep.title || ep.arc?.title || ep.bvid,
              cover: epCover,
              durationMs: Number(ep.arc?.duration || ep.page?.duration || epPages[0]?.duration || 0) * 1000,
              sectionTitle: secTitle,
            });
          }
        }
      }
      if (seasonEpisodes.length > 0) {
        ugcSeason = {
          id: Number(d.ugc_season.id || 0),
          mid: Number(d.ugc_season.mid || d.owner?.mid || 0),
          title: d.ugc_season.title || d.title || bvid,
          cover: normalizeCoverUrl(d.ugc_season.cover || seasonEpisodes[0]?.cover || d.pic || ''),
          epCount: Number(d.ugc_season.ep_count || seasonEpisodes.length),
          episodes: seasonEpisodes,
        };
      }
    }
    return {
      bvid: d.bvid || bvid,
      aid: Number(d.aid || 0),
      cid: Number(d.cid || pages[0]?.cid || 0),
      title: d.title || bvid,
      ownerName: d.owner?.name || '',
      desc: d.desc || '',
      cover: normalizeCoverUrl(d.pic || ''),
      durationMs: Number(d.duration || 0) * 1000,
      pages,
      ugcSeason,
    };
  }

  async getVideoPlayUrl(bvid, cid = null) {
    let selectedCid = cid ? Number(cid) : null;
    if (!selectedCid) {
      const view = await this.getVideoView(bvid);
      selectedCid = view.cid;
    }
    const url =
      `https://api.bilibili.com/x/player/playurl` +
      `?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(selectedCid)}&qn=64&fnval=1`;
    const json = await this._getJson(url, WEB_HEADERS, 12000);
    const durl = json?.data?.durl;
    const streamUrl = Array.isArray(durl) ? durl[0]?.url : null;
    if (!streamUrl) {
      throw new Error(`playurl 没有可用 durl 直链 (${bvid})`);
    }
    return { bvid, cid: selectedCid, url: streamUrl };
  }

  async _collectArchives(fetcher, pageSize = 50, maxPages = 20) {
    const items = [];
    let meta = null;
    for (let page = 1; page <= maxPages; page += 1) {
      const res = await fetcher(page, pageSize);
      if (!meta && res.meta) meta = res.meta;
      if (!res.items.length) break;
      items.push(...res.items);
      if (items.length >= res.total) break;
    }
    return { items, meta };
  }

  async getSeriesPage(mid, seriesId, pageNum = 1, pageSize = 50) {
    const url =
      `https://api.bilibili.com/x/series/archives` +
      `?mid=${encodeURIComponent(mid)}&series_id=${encodeURIComponent(seriesId)}` +
      `&only_normal=true&sort=desc&pn=${pageNum}&ps=${pageSize}`;
    const json = await this._getJson(url, SPACE_HEADERS, 12000);
    if (json?.code !== 0 || !json?.data) {
      throw new Error(`series 接口报错 code=${json?.code ?? 'unknown'}`);
    }
    const list = (json.data.archives || [])
      .filter((a) => a?.bvid)
      .map((a) => ({
        bvid: a.bvid,
        title: a.title || a.bvid,
        cover: normalizeCoverUrl(a.cover || a.pic || ''),
        durationMs: Number(a.duration || 0) * 1000,
      }));
    const total = Number(json.data.page?.total || json.data.page?.count || list.length);
    return { items: list, total, meta: null };
  }

  async getSeasonPage(mid, seasonId, pageNum = 1, pageSize = 50) {
    const url =
      `https://api.bilibili.com/x/polymer/web-space/seasons_archives_list` +
      `?mid=${encodeURIComponent(mid)}&season_id=${encodeURIComponent(seasonId)}` +
      `&sort_reverse=false&page_num=${pageNum}&page_size=${pageSize}`;
    const json = await this._getJson(url, SPACE_HEADERS, 12000);
    if (json?.code !== 0 || !json?.data) {
      throw new Error(`season 接口报错 code=${json?.code ?? 'unknown'}`);
    }
    const list = (json.data.archives || [])
      .filter((a) => a?.bvid)
      .map((a) => ({
        bvid: a.bvid,
        title: a.title || a.bvid,
        cover: normalizeCoverUrl(a.cover || a.pic || ''),
        durationMs: Number(a.duration || 0) * 1000,
      }));
    const total = Number(json.data.page?.total || json.data.page?.count || list.length);
    const meta = json.data.meta
      ? {
          name: json.data.meta.name || '',
          cover: normalizeCoverUrl(json.data.meta.cover || ''),
          description: json.data.meta.description || '',
        }
      : null;
    return { items: list, total, meta };
  }

  async getMedialistPage(mid, listId, pageNum = 1, pageSize = 20) {
    const url =
      `https://api.bilibili.com/x/v3/medialist/resource/list` +
      `?biz=space&oid=${encodeURIComponent(mid)}&otype=2&biz_id=${encodeURIComponent(listId)}` +
      `&ps=${pageSize}&pn=${pageNum}&direction=false&desc=true&sort_field=2`;
    const json = await this._getJson(url, SPACE_HEADERS, 12000);
    if (json?.code !== 0 || !json?.data) {
      throw new Error(`medialist 接口报错 code=${json?.code ?? 'unknown'} ${json?.message || ''}`.trim());
    }
    const list = (json.data.media_list || [])
      .filter((a) => a?.bv_id || a?.bvid)
      .map((a) => ({
        bvid: a.bv_id || a.bvid,
        title: a.title || a.bv_id || a.bvid,
        cover: normalizeCoverUrl(a.cover || a.pic || ''),
        durationMs: Number(a.duration || 0) * 1000,
      }));
    const hasMore = Boolean(json.data.has_more);
    const total = hasMore ? pageNum * pageSize + 1 : (pageNum - 1) * pageSize + list.length;
    return { items: list, total, meta: null };
  }

  async getMedialistAll(mid, listId) {
    return this._collectArchives((pn, ps) => this.getMedialistPage(mid, listId, pn, ps), 20, 20);
  }

  async getWbiKeys() {
    if (this._wbiKeys && Date.now() - this._wbiAt < 30 * 60 * 1000) {
      return this._wbiKeys;
    }
    const headers = await this._liveApiHeaders();
    const json = await this._getJson('https://api.bilibili.com/x/web-interface/nav', headers, 10000);
    const keys = parseWbiKeys(json);
    if (!keys) throw new Error('未能获取 WBI 签名密钥');
    this._wbiKeys = keys;
    this._wbiAt = Date.now();
    return keys;
  }

  async getUpSpaceAll(mid, { pageSize = 50, maxPages = 200 } = {}) {
    const all = new Map();
    const headers = await this._liveApiHeaders();
    const spaceReferer = `https://space.bilibili.com/${mid}/video`;
    const mlReferer = `https://www.bilibili.com/medialist/play/${mid}`;
    let upName = '';
    let reportedTotal = 0;
    let mlErr = null;
    let wbiErr = null;

    const retryGetJson = async (url, reqHeaders, retries = 3) => {
      let lastErr = null;
      for (let attempt = 0; attempt < retries; attempt += 1) {
        try {
          return await this._getJson(url, reqHeaders, 12000);
        } catch (err) {
          lastErr = err;
          if (attempt < retries - 1) {
            await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
          }
        }
      }
      throw lastErr || new Error('请求失败');
    };

    // 1. Primary: Bilibili medialist type=1 cursor endpoint (no WBI, no 412 risk, ps=100 first then ps=50)
    try {
      let oid = 0;
      for (let page = 1; page <= maxPages; page += 1) {
        const ps = oid === 0 ? 100 : Math.min(50, Math.max(20, pageSize));
        const qs = new URLSearchParams({
          type: '1',
          biz_id: String(mid),
          oid: String(oid),
          otype: '2',
          ps: String(ps),
          direction: 'false',
          desc: 'true',
          with_current: 'false',
        });
        const json = await retryGetJson(
          `https://api.bilibili.com/x/v2/medialist/resource/list?${qs.toString()}`,
          { ...headers, Referer: mlReferer },
          3
        );
        if (json?.code !== 0) {
          throw new Error(`medialist 接口报错 code=${json?.code ?? 'unknown'} ${json?.message || ''}`.trim());
        }
        const total = Number(json?.data?.total_count || 0);
        if (total > reportedTotal) reportedTotal = total;
        const rows = json?.data?.media_list || [];
        if (!rows.length) break;
        const before = all.size;
        for (const r of rows) {
          const bvid = r?.bv_id || r?.bvid;
          if (!bvid) continue;
          if (!upName && r?.upper?.name) upName = String(r.upper.name).trim();
          all.set(bvid, {
            bvid,
            title: r.title || bvid,
            cover: normalizeCoverUrl(r.cover || r.pic || ''),
            durationMs: parseDurationTextMs(r.duration),
          });
        }
        const hasMore = Boolean(json?.data?.has_more);
        const lastOid = rows[rows.length - 1]?.id;
        if (!hasMore || !lastOid || all.size === before) break;
        oid = lastOid;
      }
    } catch (err) {
      mlErr = err;
    }

    // 2. Fallback: WBI space archive search (only when medialist returned nothing)
    if (all.size === 0) {
      try {
        const keys = await this.getWbiKeys();
        const wbiPs = Math.min(30, Math.max(10, pageSize));
        for (let page = 1; page <= maxPages; page += 1) {
          const query = signWbiParams(
            {
              mid,
              pn: page,
              ps: wbiPs,
              order: 'pubdate',
              platform: 'web',
              web_location: '1550101',
            },
            keys.imgKey,
            keys.subKey
          );
          const json = await retryGetJson(
            `https://api.bilibili.com/x/space/wbi/arc/search?${query}`,
            { ...headers, Referer: spaceReferer },
            2
          );
          if (json?.code !== 0) {
            throw new Error(`WBI 接口报错 code=${json?.code ?? 'unknown'} ${json?.message || ''}`.trim());
          }
          const rows = json?.data?.list?.vlist || [];
          if (!rows.length) break;
          const before = all.size;
          for (const r of rows) {
            if (!r?.bvid) continue;
            if (!upName && r?.author) upName = String(r.author).trim();
            all.set(r.bvid, {
              bvid: r.bvid,
              title: r.title || r.bvid,
              cover: normalizeCoverUrl(r.pic || ''),
              durationMs: parseDurationTextMs(r.length),
            });
          }
          const total = Number(json?.data?.page?.count || 0);
          if (total > reportedTotal) reportedTotal = total;
          if (all.size === before || (total > 0 && all.size >= total)) break;
        }
      } catch (err) {
        wbiErr = err;
      }
    }

    // 3. Final fallback: legacy unsigned space search
    if (all.size === 0) {
      for (let page = 1; page <= maxPages; page += 1) {
        const url = `https://api.bilibili.com/x/space/arc/search?mid=${encodeURIComponent(mid)}&pn=${page}&ps=30&order=pubdate`;
        const json = await this._getJson(url, { ...SPACE_HEADERS }, 12000);
        if (json?.code !== 0) {
          throw new Error(
            `账号公开视频接口不可用（medialist: ${mlErr?.message || '无数据'}；WBI: ${wbiErr?.message || '无数据'}）`
          );
        }
        const rows = json?.data?.list?.vlist || [];
        if (!rows.length) break;
        const before = all.size;
        for (const r of rows) {
          if (!r?.bvid) continue;
          if (!upName && r?.author) upName = String(r.author).trim();
          all.set(r.bvid, {
            bvid: r.bvid,
            title: r.title || r.bvid,
            cover: normalizeCoverUrl(r.pic || ''),
            durationMs: parseDurationTextMs(r.length),
          });
        }
        const total = Number(json?.data?.page?.count || 0);
        if (total > reportedTotal) reportedTotal = total;
        if (all.size === before || (total > 0 && all.size >= total)) break;
      }
    }
    if (all.size === 0) {
      throw new Error('账号没有可播放的公开视频');
    }
    const partial = Boolean(mlErr && reportedTotal > 0 && all.size < reportedTotal - 10);
    return {
      items: [...all.values()],
      meta: {
        name: upName || `UP主 ${mid} 投稿`,
        totalCount: reportedTotal || all.size,
        partial,
      },
    };
  }

  async getSeriesAll(mid, seriesId) {
    return this._collectArchives((pn, ps) => this.getSeriesPage(mid, seriesId, pn, ps));
  }

  async getSeasonAll(mid, seasonId) {
    return this._collectArchives((pn, ps) => this.getSeasonPage(mid, seasonId, pn, ps));
  }
}

export function parseDurationTextMs(raw) {
  if (typeof raw === 'number' && raw > 0) return raw * 1000;
  const txt = String(raw || '').trim();
  if (!txt) return 0;
  const parts = txt.split(':').map((n) => Number(n));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
  if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
  return 0;
}

export function probeTcpPort(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const socket = new net.Socket();
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve({ ...result, elapsedMs: Date.now() - t0 });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done({ ok: true, reason: 'TCP 端口可达' }));
    socket.once('timeout', () => done({ ok: false, reason: `连接超时 (${timeoutMs}ms)` }));
    socket.once('error', (err) => done({ ok: false, reason: err?.code || err?.message || '连接失败' }));
    try {
      socket.connect(Number(port), String(host));
    } catch (err) {
      done({ ok: false, reason: err?.message || '地址不合法' });
    }
  });
}
