import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HELPER_SCRIPT = path.join(__dirname, '..', 'scripts', 'douyin_helper.py');
const PYTHON_CANDIDATES = [
  process.env.TVRC_PYTHON_PATH,
  path.join(__dirname, '..', '.venv', 'bin', 'python'),
  path.join(os.homedir(), 'douyin-lead-platform', '.venv', 'bin', 'python'),
  'python3',
].filter(Boolean);

const AWEME_ID_RE = /^\d{10,25}$/;
const SEC_UID_RE = /^[A-Za-z0-9_-]{8,120}$/;

const ALLOWED_MEDIA_SUFFIXES = [
  'douyinvod.com',
  'zjcdn.com',
  'bytecdn.cn',
  'byteimg.com',
  'douyinpic.com',
  'amemv.com',
  'snssdk.com',
];

export const DOUYIN_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function isValidAwemeId(id = '') {
  return AWEME_ID_RE.test(String(id || ''));
}

export function isAllowedDouyinMediaHost(hostname = '') {
  const h = String(hostname || '').toLowerCase();
  return ALLOWED_MEDIA_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
}

export function isAllowedDouyinMediaUrl(rawUrl = '') {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.username || u.password) return false;
    return isAllowedDouyinMediaHost(u.hostname);
  } catch {
    return false;
  }
}

export function parseDouyinUrl(raw = '') {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (host !== 'douyin.com' && host !== 'www.douyin.com' && host !== 'm.douyin.com') {
    return null;
  }
  const userMatch = u.pathname.match(/^\/user\/([A-Za-z0-9_-]{8,120})\/?$/);
  if (userMatch && SEC_UID_RE.test(userMatch[1])) {
    return {
      type: 'douyin_user',
      secUid: userMatch[1],
      url: `https://www.douyin.com/user/${userMatch[1]}`,
    };
  }
  const vidMatch = u.pathname.match(/^\/video\/(\d{10,25})\/?$/);
  if (vidMatch && isValidAwemeId(vidMatch[1])) {
    return {
      type: 'douyin_video',
      awemeId: vidMatch[1],
      url: `https://www.douyin.com/video/${vidMatch[1]}`,
    };
  }
  return null;
}

export class DouyinClient {
  constructor(cookieFilePath = '') {
    this._python = null;
    this._cookieFilePath = cookieFilePath || '';
    this._streamCache = new Map(); // awemeId -> { url, item, at }
    this._inFlightStream = new Map(); // awemeId -> Promise
  }

  setCookieFile(filePath = '') {
    this._cookieFilePath = filePath || '';
    this._streamCache.clear();
  }

  _resolvePython() {
    if (this._python) return this._python;
    for (const c of PYTHON_CANDIDATES) {
      if (c.startsWith('/') && !fs.existsSync(c)) continue;
      this._python = c;
      return c;
    }
    return null;
  }

  async _runHelper(args, timeoutMs = 120000) {
    const py = this._resolvePython();
    if (!py) throw new Error('未找到可用的 Playwright Python 环境');
    if (!fs.existsSync(HELPER_SCRIPT)) throw new Error('缺少 scripts/douyin_helper.py');
    let stdout = '';
    const fullArgs = this._cookieFilePath ? [...args, '--cookie-file', this._cookieFilePath] : args;
    try {
      const res = await execFileAsync(py, [HELPER_SCRIPT, ...fullArgs], {
        timeout: timeoutMs,
        maxBuffer: 24 * 1024 * 1024,
      });
      stdout = res.stdout || '';
    } catch (err) {
      stdout = err?.stdout || '';
      if (!stdout) {
        throw new Error(err?.stderr?.trim() || err?.message || '抖音解析失败');
      }
    }
    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new Error('抖音解析输出格式异常');
    }
    if (!parsed?.ok) {
      throw new Error(parsed?.error || '抖音解析失败');
    }
    return parsed;
  }

  async getUserProfile(url, maxItems = 200) {
    const res = await this._runHelper(['profile', url, '--max', String(maxItems)], 150000);
    const now = Date.now();
    for (const it of res.items || []) {
      if (it?.awemeId && it?.playUrl && isAllowedDouyinMediaUrl(it.playUrl)) {
        this._streamCache.set(it.awemeId, { url: it.playUrl, item: it, at: now });
      }
    }
    return {
      title: res.title || '抖音博主',
      items: res.items || [],
      hasMore: Boolean(res.hasMore),
    };
  }

  async getVideoInfo(awemeId) {
    if (!isValidAwemeId(awemeId)) throw new Error('无效的抖音视频 ID');
    const res = await this._runHelper(['video', awemeId], 45000);
    const it = res.item;
    if (it?.playUrl && isAllowedDouyinMediaUrl(it.playUrl)) {
      this._streamCache.set(it.awemeId, { url: it.playUrl, item: it, at: Date.now() });
    }
    return it;
  }

  async resolveStreamUrl(awemeId, forceRefresh = false) {
    if (!isValidAwemeId(awemeId)) throw new Error('无效的抖音视频 ID');
    const cached = this._streamCache.get(awemeId);
    if (!forceRefresh && cached && Date.now() - cached.at < 15 * 60 * 1000) {
      return cached.url;
    }
    if (!forceRefresh) {
      const existing = this._inFlightStream.get(awemeId);
      if (existing) return existing;
    }
    const job = (async () => {
      const it = await this.getVideoInfo(awemeId);
      if (!it?.playUrl || !isAllowedDouyinMediaUrl(it.playUrl)) {
        throw new Error('未能解析到有效的抖音视频直链');
      }
      return it.playUrl;
    })();
    this._inFlightStream.set(awemeId, job);
    try {
      return await job;
    } finally {
      this._inFlightStream.delete(awemeId);
    }
  }
}
