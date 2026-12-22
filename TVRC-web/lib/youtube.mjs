import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const YTDLP_CANDIDATES = [
  process.env.TVRC_YTDLP_PATH,
  path.join(os.homedir(), '.local', 'bin', 'yt-dlp'),
  '/usr/local/bin/yt-dlp',
  '/usr/bin/yt-dlp',
  'yt-dlp',
].filter(Boolean);

const YT_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;

export function isValidYoutubeId(id = '') {
  return YT_ID_RE.test(String(id || ''));
}

export function isAllowedGoogleVideoHost(hostname = '') {
  const h = String(hostname || '').toLowerCase();
  return h === 'googlevideo.com' || h.endsWith('.googlevideo.com');
}

export function isAllowedYoutubeSegUrl(rawUrl = '') {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.username || u.password) return false;
    return isAllowedGoogleVideoHost(u.hostname);
  } catch {
    return false;
  }
}

export function parseYoutubeUrl(raw = '') {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  const isYt =
    host === 'youtube.com' ||
    host === 'www.youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtu.be' ||
    host === 'www.youtu.be';
  if (!isYt) return null;

  if (host.includes('youtu.be')) {
    const id = u.pathname.replace(/^\/+/, '').split('/')[0];
    if (isValidYoutubeId(id)) {
      return { type: 'yt_video', videoId: id, url: `https://www.youtube.com/watch?v=${id}` };
    }
    return null;
  }

  const v = u.searchParams.get('v');
  if (u.pathname === '/watch' && isValidYoutubeId(v)) {
    return { type: 'yt_video', videoId: v, url: `https://www.youtube.com/watch?v=${v}` };
  }

  const shortOrLive = u.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{6,20})/);
  if (shortOrLive && isValidYoutubeId(shortOrLive[1])) {
    const id = shortOrLive[1];
    return { type: 'yt_video', videoId: id, url: `https://www.youtube.com/watch?v=${id}` };
  }

  const list = u.searchParams.get('list');
  if (u.pathname === '/playlist' && list && /^[A-Za-z0-9_-]{8,80}$/.test(list)) {
    return { type: 'yt_channel', listId: list, url: `https://www.youtube.com/playlist?list=${list}` };
  }

  const chan = u.pathname.match(/^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)(?:\/(videos|streams|shorts|playlists))?\/?$/);
  if (chan) {
    const tab = chan[2] || 'videos';
    return {
      type: 'yt_channel',
      handle: chan[1],
      url: `https://www.youtube.com/${chan[1]}/${tab}`,
    };
  }

  return null;
}

export function rewriteHlsPlaylist(m3u8Text = '', segBasePath = '/yt/seg') {
  return String(m3u8Text || '')
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return line;
      if (/^https?:\/\//.test(trimmed)) {
        return `${segBasePath}?u=${encodeURIComponent(trimmed)}`;
      }
      return line;
    })
    .join('\n');
}

export class YoutubeClient {
  constructor() {
    this._bin = null;
    this._checked = false;
    this._hlsCache = new Map(); // videoId -> { data, at }
    this._inFlightHls = new Map(); // videoId -> Promise
  }

  async resolveBinary() {
    if (this._checked) return this._bin;
    this._checked = true;
    for (const candidate of YTDLP_CANDIDATES) {
      try {
        if (candidate.startsWith('/') && !fs.existsSync(candidate)) continue;
        await execFileAsync(candidate, ['--version'], { timeout: 4000 });
        this._bin = candidate;
        return this._bin;
      } catch {
        // try next
      }
    }
    return null;
  }

  async getChannelOrPlaylist(url, { maxItems = 0, timeoutMs = 150000 } = {}) {
    const bin = await this.resolveBinary();
    if (!bin) throw new Error('本机未安装 yt-dlp，暂无法导入 YouTube 频道');
    const args = ['--flat-playlist', '-J', '--no-warnings'];
    if (maxItems > 0) args.push('--playlist-end', String(maxItems));
    args.push(url);
    const { stdout } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 48 * 1024 * 1024,
    });
    const d = JSON.parse(stdout || '{}');
    const entries = Array.isArray(d.entries) ? d.entries : [];
    const items = [];
    const seen = new Set();
    for (const e of entries) {
      const id = e?.id || '';
      if (!isValidYoutubeId(id) || seen.has(id)) continue;
      seen.add(id);
      const thumbs = Array.isArray(e.thumbnails) ? e.thumbnails : [];
      const cover = thumbs.length ? String(thumbs[thumbs.length - 1]?.url || '') : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
      items.push({
        id,
        title: e.title || id,
        durationMs: Number(e.duration || 0) > 0 ? Math.round(Number(e.duration) * 1000) : 0,
        cover: cover.startsWith('http://') ? cover.replace(/^http:/, 'https:') : cover,
        url: `https://www.youtube.com/watch?v=${id}`,
      });
    }
    if (!items.length) throw new Error('未在该 YouTube 频道或播放列表中找到公开视频');
    const rawName = d.channel || d.uploader || d.title || 'YouTube 频道';
    return {
      meta: {
        name: String(rawName).replace(/\s*-\s*Videos$/i, '').trim() || 'YouTube 频道',
        id: d.channel_id || d.id || '',
        cover: items[0]?.cover || '',
      },
      items,
    };
  }

  async getVideoInfo(videoId) {
    if (!isValidYoutubeId(videoId)) throw new Error('无效的 YouTube 视频 ID');
    const bin = await this.resolveBinary();
    if (!bin) throw new Error('本机未安装 yt-dlp，暂无法解析 YouTube 视频');
    const { stdout } = await execFileAsync(
      bin,
      ['--no-playlist', '--dump-single-json', '--no-warnings', `https://www.youtube.com/watch?v=${videoId}`],
      { timeout: 30000, maxBuffer: 12 * 1024 * 1024 }
    );
    const d = JSON.parse(stdout || '{}');
    return {
      id: videoId,
      title: d.title || videoId,
      uploader: d.uploader || d.channel || 'YouTube',
      durationMs: Number(d.duration || 0) > 0 ? Math.round(Number(d.duration) * 1000) : 0,
      cover: String(d.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`).replace(/^http:/, 'https:'),
      url: `https://www.youtube.com/watch?v=${videoId}`,
    };
  }

  async resolveHls(videoId) {
    if (!isValidYoutubeId(videoId)) throw new Error('无效的 YouTube 视频 ID');
    const cached = this._hlsCache.get(videoId);
    if (cached && Date.now() - cached.at < 25 * 60 * 1000) {
      return cached.data;
    }
    const existing = this._inFlightHls.get(videoId);
    if (existing) return existing;

    const job = (async () => {
      const bin = await this.resolveBinary();
      if (!bin) throw new Error('本机未安装 yt-dlp，暂无法解析 YouTube 视频流');
      const { stdout } = await execFileAsync(
        bin,
        [
          '-f',
          '232+234/bestvideo[height<=720][protocol*=m3u8]+bestaudio[protocol*=m3u8]/best[height<=720][acodec!=none][vcodec!=none]/best[acodec!=none][vcodec!=none]',
          '--no-playlist',
          '--no-warnings',
          '-J',
          `https://www.youtube.com/watch?v=${videoId}`,
        ],
        { timeout: 35000, maxBuffer: 12 * 1024 * 1024 }
      );
      const info = JSON.parse(stdout || '{}');
      const rf = Array.isArray(info.requested_formats) ? info.requested_formats : [];
      let data;
      if (rf.length >= 2) {
        const vFmt = rf[0];
        const aFmt = rf[1];
        data = {
          mode: 'hls-dual',
          videoUrl: vFmt.url,
          audioUrl: aFmt.url,
          resolution: vFmt.resolution || '1280x720',
          bandwidth: Math.round((Number(vFmt.tbr || 1200) + Number(aFmt.tbr || 128)) * 1000),
        };
      } else if (info.url) {
        data = {
          mode: 'direct',
          videoUrl: info.url,
          contentType: info.ext === 'webm' ? 'video/webm' : 'video/mp4',
        };
      } else {
        throw new Error('未能解析到可用的 YouTube 音视频流');
      }
      this._hlsCache.set(videoId, { data, at: Date.now() });
      return data;
    })();

    this._inFlightHls.set(videoId, job);
    try {
      return await job;
    } finally {
      this._inFlightHls.delete(videoId);
    }
  }
}
