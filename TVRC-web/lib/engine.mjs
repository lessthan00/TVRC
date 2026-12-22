import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  BiliClient,
  detectDirectMedia,
  detectLegacyWebSite,
  expandSource,
  probeTcpPort,
  splitBatchInputs,
} from './bili.mjs';
import {
  LivePlaybackTracker,
  PlaybackRequestGate,
  VideoRelayRecovery,
} from './playback_guard.mjs';
import {
  ERROR_CATALOG,
  expandPlayableItems,
  getLocalIpv4,
  isWebPageItem,
  parseHostPort,
  resumeKey,
} from './store.mjs';
import {
  parseForegroundPackage,
  parseMediaSession,
  parseProcessAlive,
  resolveTvLocalPlaybackUrl,
  scanLanForAdb,
  scanTvLocalMedia,
  stripPngPrefix,
} from './tv_probe.mjs';
import { DouyinClient, parseDouyinUrl } from './douyin.mjs';
import { getDouyinCookieFilePath } from './douyin_cookie.mjs';
import { YoutubeClient, parseYoutubeUrl } from './youtube.mjs';

function shQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

const TV_KEY_MAP = {
  PLAY_PAUSE: 85,
  PLAY: 126,
  PAUSE: 127,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
  VOLUME_MUTE: 164,
  WAKEUP: 224,
  SLEEP: 223,
  BACK: 4,
  HOME: 3,
  DPAD_UP: 19,
  DPAD_DOWN: 20,
  DPAD_LEFT: 21,
  DPAD_RIGHT: 22,
  DPAD_CENTER: 23,
  SEEK_BACK: 89,
  SEEK_FWD: 90,
};

const execFileAsync = promisify(execFile);

const HOME_DIR = os.homedir();
const ADB_CANDIDATES = [
  process.env.TVRC_ADB_PATH,
  path.join(HOME_DIR, '.local', 'bin', 'adb'),
  path.join(HOME_DIR, '.local', 'platform-tools', 'adb'),
  '/usr/bin/adb',
  'adb',
].filter(Boolean);

async function resolveAdbBinary() {
  for (const bin of ADB_CANDIDATES) {
    try {
      if (bin.startsWith('/') && !fs.existsSync(bin)) continue;
      await execFileAsync(bin, ['version'], { timeout: 3000 });
      return bin;
    } catch {
      // try next
    }
  }
  return null;
}

export class TvrcEngine {
  constructor(store, bili = new BiliClient(), youtube = new YoutubeClient(), douyin = null) {
    this.store = store;
    this.bili = bili;
    this.youtube = youtube;
    this.douyin = douyin || new DouyinClient(getDouyinCookieFilePath(store.dataDir));
    this.sseClients = new Set();
    this.roomLiveCache = {};
    this.lastSelfTest = [];
    this.adbBin = null;
    this.adbAvailable = false;
    this.adbStatus = {
      connected: false,
      authorized: false,
      target: '',
      detail: '未连接电视',
    };

    this.relayStats = {
      totalRequests: 0,
      activeStreams: 0,
      totalBytes: 0,
      lastEventAt: 0,
      lastChunkAt: 0,
      lastTarget: '',
      activeTargets: {}, // streamId -> { kind, target, bytes, startedAt }
      recentEvents: [],
    };

    this.tvProbe = {
      at: 0,
      reachable: false,
      foregroundPkg: '',
      mpvInForeground: null,
      mpvAlive: null,
      session: null, // { playing, state, stateLabel, positionMs, durationMs, title }
      statusText: '',
      relayActive: false,
    };

    this._lastProbeAt = 0;
    this._probeBusy = false;
    this._lastResumePersistAt = 0;
    this._recoveryTimes = [];
    this._lastIdleFallbackAt = 0;
    this._adbChain = Promise.resolve();
    this._relayReqSeq = 0;
    this.requestGate = new PlaybackRequestGate();
    this.activeLive = null; // LivePlaybackTracker instance for current live launch
    this.videoRecovery = {
      requestId: -1,
      bvid: '',
      activeId: '',
      observedPositionMs: 0,
      observedDurationMs: 0,
      observedNearEnd: false,
      stoppedSamples: 0,
      retries: 0,
      nextCheckMs: 0,
    };

    this.playback = {
      state: 'IDLE', // IDLE | STARTING | PLAYING | SWITCHING | ERROR
      queue: [],
      index: 0,
      current: null,
      repeat: false,
      userStopped: false,
      startedAtMs: 0,
      nextSwitchAtMs: 0,
      sinceMs: Date.now(),
      recoveryCount: 0,
      lastError: null,
      lastTrigger: 'initial',
      livePreflight: null,
    };

    this._lastScheduleMinute = '';
    this._lastMonitorAt = 0;
    this._monitorBusy = false;
    this._tickTimer = null;
  }

  async init() {
    this.adbBin = await resolveAdbBinary();
    this.adbAvailable = Boolean(this.adbBin);
    this._tickTimer = setInterval(() => this._onTick(), 1000);
    // Warm up live statuses in background (non-blocking)
    setTimeout(() => {
      this.refreshMonitors(true).catch(() => {});
    }, 1500);
    // Restore persisted queue on service restart (matching Android PlaybackMemory + BootReceiver)
    const saved = this.store.state.savedPlayback;
    const cfg = this.store.state.config;
    if (
      saved?.active &&
      !saved.userStopped &&
      cfg.auto_resume !== false &&
      Array.isArray(saved.queue) &&
      saved.queue.length > 0 &&
      cfg.control_mode === 'adb' &&
      cfg.tv
    ) {
      const observedTicket = this.requestGate.snapshot();
      setTimeout(() => {
        if (!this.requestGate.isCurrent(observedTicket)) return;
        this.store.addRecord('play', `服务重启后自动续播队列（共 ${saved.queue.length} 项）`);
        this.startItems(saved.queue, {
          index: Number(saved.index || 0),
          repeat: Boolean(saved.repeat),
          trigger: saved.trigger || 'resume',
          preflight: true,
        }).catch(() => {});
      }, 2500);
    }
  }

  _persistSavedPlayback(patch = {}) {
    const cur = this.store.state.savedPlayback || {};
    this.store.state.savedPlayback = {
      queue: cur.queue || [],
      index: cur.index || 0,
      repeat: Boolean(cur.repeat),
      trigger: cur.trigger || 'manual',
      userStopped: Boolean(cur.userStopped),
      active: Boolean(cur.active),
      updatedAt: Date.now(),
      ...patch,
    };
    this.store.save();
  }

  /**
   * Serializes all ADB CLI calls via a promise queue (equivalent to Android AdbTransport ReentrantLock).
   */
  _execAdb(args, timeout = 8000) {
    const run = async () => {
      if (!this.adbBin) {
        this.adbBin = await resolveAdbBinary();
        this.adbAvailable = Boolean(this.adbBin);
      }
      if (!this.adbBin) {
        throw new Error('未找到 adb');
      }
      return execFileAsync(this.adbBin, args, { timeout });
    };
    const next = this._adbChain.then(run, run);
    this._adbChain = next.catch(() => {});
    return next;
  }

  async connectTv(overrideAddr = '') {
    const cfg = this.store.state.config;
    const raw = String(overrideAddr || cfg.tv || '').trim();
    if (!raw) {
      this.adbStatus = { connected: false, authorized: false, target: '', detail: '未填写电视地址' };
      this.broadcast();
      return { ok: false, ...this.adbStatus };
    }
    const { host, port } = parseHostPort(raw, 5555);
    const target = `${host}:${port}`;
    const tcp = await probeTcpPort(host, port, 3000);
    if (!tcp.ok) {
      this.adbStatus = { connected: false, authorized: false, target, detail: `${target} 不可达 (${tcp.reason})` };
      this.broadcast();
      return { ok: false, errorCode: 'E-ADB-01', ...this.adbStatus };
    }
    if (!this.adbAvailable) {
      this.adbBin = await resolveAdbBinary();
      this.adbAvailable = Boolean(this.adbBin);
    }
    if (!this.adbAvailable) {
      this.adbStatus = { connected: false, authorized: false, target, detail: '本机未安装 adb' };
      this.broadcast();
      return { ok: false, errorCode: 'E-ADB-01', ...this.adbStatus };
    }
    try {
      const { stdout } = await this._execAdb(['connect', target], 8000);
      let devicesOut = (await this._execAdb(['devices'], 5000)).stdout;
      let line = devicesOut.split('\n').find((l) => l.startsWith(target)) || '';
      if (line.includes('offline')) {
        // Recover from stale adb transport (common on Xiaomi TV after standby/reconnect)
        await this._execAdb(['disconnect', target], 5000).catch(() => {});
        await this._execAdb(['connect', target], 8000).catch(() => {});
        devicesOut = (await this._execAdb(['devices'], 5000)).stdout;
        line = devicesOut.split('\n').find((l) => l.startsWith(target)) || '';
      }
      if (line.includes('unauthorized')) {
        this.adbStatus = { connected: true, authorized: false, target, detail: '请在电视上点击允许 USB/网络调试' };
        this.broadcast();
        return { ok: false, errorCode: 'E-ADB-02', ...this.adbStatus };
      }
      if (line.includes('\tdevice')) {
        this.adbStatus = { connected: true, authorized: true, target, detail: `已连接 ${target}` };
        this.broadcast();
        return { ok: true, ...this.adbStatus };
      }
      if (line.includes('offline')) {
        this.adbStatus = {
          connected: false,
          authorized: false,
          target,
          detail: `${target} 处于 offline 离线状态（已尝试断开重连仍未恢复），请确认电视亮屏并在电视端重新开关 ADB 调试`,
        };
        this.broadcast();
        return { ok: false, errorCode: 'E-ADB-01', ...this.adbStatus };
      }
      const msg = (stdout || line || '连接未就绪').trim();
      this.adbStatus = { connected: false, authorized: false, target, detail: msg };
      this.broadcast();
      return { ok: false, errorCode: 'E-ADB-01', ...this.adbStatus };
    } catch (err) {
      const detail = (err?.stderr || err?.message || 'adb connect 失败').trim();
      this.adbStatus = { connected: false, authorized: false, target, detail };
      this.broadcast();
      return { ok: false, errorCode: 'E-ADB-01', ...this.adbStatus };
    }
  }

  destroy() {
    if (this._tickTimer) clearInterval(this._tickTimer);
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
  }

  attachSse(res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: state\ndata: ${JSON.stringify(this.getSnapshot())}\n\n`);
    this.sseClients.add(res);
    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
        this.sseClients.delete(res);
      }
    }, 25000);
    res.on('close', () => {
      clearInterval(keepAlive);
      this.sseClients.delete(res);
    });
  }

  broadcast(eventName = 'state', payload = null) {
    const data = payload ?? this.getSnapshot();
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(frame);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  getSnapshot() {
    const snap = this.store.getPublicState(this.playback, this.relayStats, this.roomLiveCache);
    snap.meta.adbAvailable = this.adbAvailable;
    snap.meta.adbPath = this.adbBin || '';
    snap.adb = this.adbStatus;
    snap.tvProbe = this.tvProbe;
    return snap;
  }

  trackStreamStart(id, kind, target, headOnly = false) {
    this._relayReqSeq += 1;
    const reqId = this._relayReqSeq;
    const now = Date.now();
    this.relayStats.activeStreams += 1;
    this.relayStats.activeTargets[id] = { reqId, kind, target, bytes: 0, firstByteSeen: false, startedAt: now };
    this.relayStats.lastTarget = target;
    this.relayStats.lastEventAt = now;
    if (this.activeLive) {
      this.activeLive.observe({ requestId: reqId, mediaIdentity: target, phase: 'REQUEST', headOnly, now });
    }
    if (!headOnly && kind === 'video' && this.playback.current?.bvid === target) {
      this.videoRecovery.requestId = reqId;
      this.videoRecovery.bvid = target;
    }
    return reqId;
  }

  trackStreamChunk(id, chunkLen) {
    const entry = this.relayStats.activeTargets[id];
    const now = Date.now();
    if (entry) {
      const phase = entry.firstByteSeen ? 'PROGRESS' : 'FIRST_BYTE';
      entry.firstByteSeen = true;
      entry.bytes += chunkLen;
      if (this.activeLive) {
        this.activeLive.observe({ requestId: entry.reqId, mediaIdentity: entry.target, phase, now });
      }
    }
    this.relayStats.totalBytes += chunkLen;
    this.relayStats.lastChunkAt = now;
  }

  trackStreamEnd(id, failure = null, headOnly = false) {
    const entry = this.relayStats.activeTargets[id];
    if (entry && this.activeLive) {
      this.activeLive.observe({
        requestId: entry.reqId,
        mediaIdentity: entry.target,
        phase: failure ? 'FAILURE' : 'END',
        failure,
        headOnly,
        now: Date.now(),
      });
    }
    delete this.relayStats.activeTargets[id];
    this.relayStats.activeStreams = Math.max(0, Object.keys(this.relayStats.activeTargets).length);
  }

  async probeTvState() {
    const cfg = this.store.state.config;
    if (this._probeBusy || cfg.control_mode !== 'adb' || !cfg.tv || !this.adbAvailable) {
      return this.tvProbe;
    }
    if (!this.adbStatus.authorized) {
      return this.tvProbe;
    }
    this._probeBusy = true;
    this._lastProbeAt = Date.now();
    const target = this.adbStatus.target || `${parseHostPort(cfg.tv, 5555).host}:${parseHostPort(cfg.tv, 5555).port}`;
    const pkg = cfg.mpv_pkg || 'is.xyz.mpv';
    try {
      const quotedPkg = shQuote(pkg);
      const [aliveRes, sessRes, actRes] = await Promise.all([
        // Avoid Android 6.0.1 toybox `pidof <pkg>` bug that dumps all system PIDs; query both `ps -A` and `ps`.
        this._execAdb(['-s', target, 'shell', `(ps -A 2>/dev/null; ps 2>/dev/null) | grep -F ${quotedPkg} | grep -v grep || true`], 5000).catch(() => ({ stdout: '' })),
        this._execAdb(['-s', target, 'shell', 'dumpsys media_session'], 5000).catch(() => ({ stdout: '' })),
        this._execAdb(['-s', target, 'shell', 'dumpsys window windows | grep -E "mCurrentFocus|mFocusedApp" || dumpsys activity activities | grep -E "mResumedActivity|topResumedActivity"'], 5000).catch(() => ({ stdout: '' })),
      ]);
      const mpvAlive = parseProcessAlive(aliveRes.stdout || '', pkg);
      const session = mpvAlive ? parseMediaSession(sessRes.stdout || '', pkg) : null;
      const foregroundPkg = parseForegroundPackage(actRes.stdout || '');
      const mpvInForeground = foregroundPkg ? foregroundPkg === pkg : null;
      const relayActive = this.relayStats.activeStreams > 0 && Date.now() - (this.relayStats.lastChunkAt || 0) < 15000;

      let statusText = '';
      if (mpvAlive === false && this.playback.state === 'PLAYING') statusText = '播放器已退出';
      else if (mpvInForeground === false && this.playback.state === 'PLAYING') {
        statusText = session?.state === 2 ? `已被切走 (${foregroundPkg}) · 已暂停` : `已被切走 (${foregroundPkg})`;
      } else if (session?.playing) statusText = '电视确认播放中';
      else if (session?.state === 6) statusText = '缓冲中';
      else if (session?.state === 2) statusText = '已暂停';
      else if (relayActive) statusText = '正在拉流';
      else if (session?.state === 1) statusText = '播放器已停止';
      else if (this.playback.state === 'PLAYING') statusText = '已下发 · 未确认';

      // Save resume position for videos & track observed position for VideoRelayRecovery / auto-advance
      if (this.playback.current && this.playback.current.kind === 'VIDEO') {
        const curDur = session?.durationMs || this.playback.current.durationMs || 0;
        if (curDur > (this.videoRecovery.observedDurationMs || 0)) {
          this.videoRecovery.observedDurationMs = curDur;
        }
        if (session?.positionMs != null) {
          if (session.positionMs > 0) {
            this.videoRecovery.observedPositionMs = session.positionMs;
          }
          const durationMs = this.videoRecovery.observedDurationMs || curDur;
          const nearEnd =
            durationMs > 0 &&
            (durationMs - session.positionMs <= 15000 || session.positionMs >= durationMs * 0.95);
          if (nearEnd) {
            this.videoRecovery.observedNearEnd = true;
          }
          const key = resumeKey(this.playback.current);
          if (key) {
            const shouldClearResume = durationMs > 0 && durationMs - session.positionMs < 10000;
            if (shouldClearResume) {
              delete this.store.state.resumeMap[key];
              this.store.save();
            } else if (session.positionMs > 5000) {
              this.store.state.resumeMap[key] = {
                positionMs: session.positionMs,
                durationMs,
                updatedAt: Date.now(),
                title: this.playback.current.title || '',
              };
              if (Date.now() - this._lastResumePersistAt >= 15000) {
                this._lastResumePersistAt = Date.now();
                this.store.save();
              }
            }
          }
        }
      }

      this.tvProbe = {
        at: Date.now(),
        reachable: true,
        foregroundPkg,
        mpvInForeground,
        mpvAlive,
        session,
        statusText,
        relayActive,
      };
      this.broadcast();
      return this.tvProbe;
    } catch {
      this.tvProbe = { ...this.tvProbe, at: Date.now(), reachable: false, statusText: '探测失败' };
      return this.tvProbe;
    } finally {
      this._probeBusy = false;
    }
  }

  async sendTvKey(keyName) {
    const code = TV_KEY_MAP[String(keyName || '').toUpperCase()];
    if (!code) return { ok: false, error: '不支持的遥控按键' };
    const cfg = this.store.state.config;
    if (cfg.control_mode !== 'adb' || !cfg.tv) {
      this.store.addTrace({
        area: 'tv',
        action: 'key-demo',
        status: 'INFO',
        summary: `演示模式按键：${keyName}`,
      });
      return { ok: true, demo: true, key: keyName };
    }
    const conn = await this.connectTv(cfg.tv);
    if (!conn.ok) return { ok: false, error: conn.detail || '电视未连接' };
    await this._execAdb(['-s', conn.target, 'shell', 'input', 'keyevent', String(code)], 5000);
    setTimeout(() => this.probeTvState().catch(() => {}), 800);
    return { ok: true, key: keyName, code };
  }

  async captureTvScreenshot() {
    const cfg = this.store.state.config;
    if (!cfg.tv) throw new Error('未填写电视地址');
    const conn = await this.connectTv(cfg.tv);
    if (!conn.ok) throw new Error(conn.detail || '电视未连接');
    const { execFile } = await import('node:child_process');
    return new Promise((resolve, reject) => {
      execFile(
        this.adbBin,
        ['-s', conn.target, 'exec-out', 'screencap', '-p'],
        { encoding: 'buffer', maxBuffer: 12 * 1024 * 1024, timeout: 8000 },
        (err, stdout) => {
          if (err || !stdout || stdout.length < 8) {
            return reject(new Error(err?.message || '截图失败'));
          }
          const clean = stripPngPrefix(stdout);
          if (!clean) {
            return reject(new Error('截图输出不是有效的 PNG 图像'));
          }
          resolve(clean);
        }
      );
    });
  }

  async scanLanTvs() {
    if (!this.adbBin) {
      this.adbBin = await resolveAdbBinary();
      this.adbAvailable = Boolean(this.adbBin);
    }
    return scanLanForAdb({
      adbBin: this.adbBin,
      savedTv: this.store.state.config.tv || '',
    });
  }

  async scanLocalMedia() {
    const cfg = this.store.state.config;
    if (!cfg.tv) throw new Error('请先在设置里连接电视');
    const conn = await this.connectTv(cfg.tv);
    if (!conn.ok) throw new Error(conn.detail || '电视未连接');
    return scanTvLocalMedia((args, timeout) => this._execAdb(args, timeout), conn.target, cfg.tv);
  }

  recordRelayEvent(kind, target, status, bytes = 0, detail = '', alreadyCounted = false) {
    this.relayStats.totalRequests += 1;
    if (!alreadyCounted) this.relayStats.totalBytes += bytes;
    this.relayStats.lastEventAt = Date.now();
    this.relayStats.lastTarget = target;
    this.relayStats.recentEvents.unshift({
      at: Date.now(),
      kind,
      target,
      status,
      bytes,
      detail,
    });
    if (this.relayStats.recentEvents.length > 30) {
      this.relayStats.recentEvents.length = 30;
    }
  }

  _setPlayback(patch) {
    this.playback = { ...this.playback, ...patch };
    this.broadcast();
  }

  async _launchOnTv(item, opts = {}) {
    const cfg = this.store.state.config;
    const mode = cfg.control_mode || 'demo';

    if (item.kind === 'LIVE' && item.roomId && opts.preflight !== false) {
      const t0 = Date.now();
      try {
        const pf = await this.bili.preflightFlv(item.roomId, cfg.live_qn || 250, 6500);
        this.playback.livePreflight = pf;
        this.store.addTrace({
          area: 'live',
          action: 'preflight',
          status: 'SUCCESS',
          summary: `直播间 ${item.roomId} FLV 预检通过`,
          details: `host=${pf.host} qn=${pf.qn} codec=${pf.codec}`,
          elapsedMs: pf.elapsedMs,
        });
      } catch (err) {
        const msg = err?.message || '预检失败';
        this.store.addTrace({
          area: 'live',
          action: 'preflight',
          status: 'ERROR',
          summary: `直播间 ${item.roomId} FLV 预检未通过`,
          details: msg,
          elapsedMs: Date.now() - t0,
        });
        if (opts.keepCurrentOnFail) {
          throw new Error(`预检失败，已保留当前播放：${msg}`);
        }
        return { ok: false, errorCode: 'E-SRC-01', detail: msg };
      }
    }

    if (mode === 'demo' || !cfg.tv) {
      this.store.addTrace({
        area: 'playback',
        action: 'launch-demo',
        status: 'SUCCESS',
        summary: `演示模式已拉起：${item.title}`,
        details: cfg.tv ? '当前处于演示模式，未向实机发送 ADB 指令' : '未配置电视地址，以演示模式运行',
      });
      return { ok: true, demo: true };
    }

    const conn = await this.connectTv(cfg.tv);
    if (!conn.ok) {
      return {
        ok: false,
        errorCode: conn.errorCode || 'E-ADB-01',
        detail: conn.detail,
      };
    }

    const resolvedMedia = this._buildRelayUrl(item);
    if (resolvedMedia && typeof resolvedMedia === 'object' && resolvedMedia.error) {
      return {
        ok: false,
        errorCode: 'E-SRC-01',
        detail: resolvedMedia.error,
      };
    }
    const mediaUrl = typeof resolvedMedia === 'string' ? resolvedMedia : resolvedMedia?.url || '';
    const resumeEntry =
      cfg.auto_resume !== false && item.kind === 'VIDEO' && !opts.startFromZero
        ? this.store.state.resumeMap?.[resumeKey(item)]
        : null;
    const resumeMs =
      resumeEntry?.positionMs > 5000 ? Math.min(Math.floor(resumeEntry.positionMs), 2147483647) : 0;

    try {
      // Stop previous player cleanly BEFORE launching the new one (and ONLY after preflight succeeded).
      await this._stopOnTv();
      if (opts.ticket && !this.requestGate.isCurrent(opts.ticket)) {
        return { ok: false, stale: true, detail: '已被新的播放请求覆盖' };
      }
      if (opts.wake !== false) {
        await this._execAdb(['-s', conn.target, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], 4000).catch(() => {});
      }
      const startArgs = [
        '-s',
        conn.target,
        'shell',
        'am',
        'start',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        shQuote(mediaUrl),
        '-n',
        shQuote(cfg.mpv_activity || 'is.xyz.mpv/.MPVActivity'),
      ];
      if (resumeMs > 0) {
        startArgs.push('--ei', 'position', String(resumeMs));
      }
      await this._execAdb(startArgs, 8000);
      return { ok: true, demo: false, resumeMs };
    } catch (err) {
      return {
        ok: false,
        errorCode: 'E-MPV-02',
        detail: (err?.stderr || err?.message || 'adb am start 失败').trim(),
      };
    }
  }

  _buildRelayUrl(item) {
    const cfg = this.store.state.config;
    if (item.sourceUrl?.startsWith('tv-local://')) {
      const { host, port } = parseHostPort(cfg.tv, 5555);
      return resolveTvLocalPlaybackUrl(item.sourceUrl, host, port) || { error: '无效的电视本地路径' };
    }
    if (item.sourceUrl?.startsWith('file://')) return item.sourceUrl;
    const host = cfg.public_host || getLocalIpv4();
    const base = `http://${host}:${cfg.port || 8100}`;
    if (item.kind === 'LIVE' && item.roomId) {
      return `${base}/live?room=${item.roomId}`;
    }
    if (item.bvid) {
      return `${base}/video?bvid=${item.bvid}${item.cid ? `&cid=${item.cid}` : ''}`;
    }
    const ytId = item.ytId || parseYoutubeUrl(item.sourceUrl || '')?.videoId;
    if (ytId) {
      return `${base}/yt/master.m3u8?id=${encodeURIComponent(ytId)}`;
    }
    const dyId = item.dyId || parseDouyinUrl(item.sourceUrl || '')?.awemeId;
    if (dyId) {
      return `${base}/dy/video?id=${encodeURIComponent(dyId)}`;
    }
    return item.sourceUrl || '';
  }

  async _stopOnTv() {
    const cfg = this.store.state.config;
    if (cfg.control_mode !== 'adb' || !cfg.tv || !this.adbAvailable) return;
    const { host, port } = parseHostPort(cfg.tv, 5555);
    try {
      await this._execAdb(
        ['-s', `${host}:${port}`, 'shell', 'am', 'force-stop', cfg.mpv_pkg || 'is.xyz.mpv'],
        5000
      );
    } catch {
      // ignore stop failure on unreachable TV
    }
  }

  async startItems(rawItems, opts = {}) {
    const queue = [];
    for (const raw of rawItems) {
      if (isWebPageItem(raw)) continue;
      queue.push(...expandPlayableItems(raw));
    }
    if (queue.length === 0) {
      this._setPlayback({
        state: 'ERROR',
        lastError: {
          ...ERROR_CATALOG['E-SRC-01'],
          detail: '所选条目为空，或全部为不支持直播的普通网页链接',
        },
        sinceMs: Date.now(),
      });
      this.store.addRecord('error', '起播失败：没有可播放的内容');
      return { ok: false, error: '没有可播放的内容（普通网页链接会被自动跳过）' };
    }

    const startIndex = Math.max(0, Math.min(opts.index || 0, queue.length - 1));
    const target = queue[startIndex];
    const now = Date.now();
    const isPreempt = Boolean(opts.keepCurrentOnFail && this.playback.state === 'PLAYING');
    const ticket = opts.ticket || this.requestGate.next();

    if (!isPreempt) {
      this._setPlayback({
        state: 'STARTING',
        queue,
        index: startIndex,
        current: target,
        repeat: Boolean(opts.repeat),
        userStopped: false,
        sinceMs: now,
        lastError: null,
        lastTrigger: opts.trigger || 'manual',
      });
    }

    let launch;
    try {
      launch = await this._launchOnTv(target, {
        preflight: opts.preflight !== false,
        keepCurrentOnFail: isPreempt,
        wake: opts.wake !== false,
        startFromZero: Boolean(opts.startFromZero),
        ticket,
      });
    } catch (err) {
      // Preemption preflight failed: preserve current playback!
      if (!this.requestGate.isCurrent(ticket)) return { ok: false, stale: true };
      this.store.addRecord('monitor', err.message);
      this.broadcast();
      return { ok: false, error: err.message, preserved: true };
    }

    // Stale async request check: never let an older request clobber a newer playback/stop!
    if (!this.requestGate.isCurrent(ticket) || launch?.stale) {
      return { ok: false, stale: true, error: '请求已被新的操作覆盖' };
    }

    if (!launch.ok) {
      const cat = ERROR_CATALOG[launch.errorCode] || ERROR_CATALOG['E-SYS-99'];
      this._setPlayback({
        state: 'ERROR',
        queue,
        index: startIndex,
        current: target,
        sinceMs: Date.now(),
        lastError: { ...cat, detail: launch.detail },
      });
      this.store.addRecord('error', `起播失败 [${cat.code}] ${target.title}：${launch.detail}`);
      return { ok: false, error: `${cat.title}：${launch.detail}` };
    }

    // Bind new LivePlaybackTracker or VideoRelayRecovery state to this ticket
    const launchedAt = Date.now();
    if (target.kind === 'LIVE' && target.roomId) {
      this.activeLive = new LivePlaybackTracker(target.roomId, ticket, launchedAt);
      this.videoRecovery = { requestId: -1, bvid: '', activeId: '', observedPositionMs: 0, observedDurationMs: 0, observedNearEnd: false, stoppedSamples: 0, retries: 0, nextCheckMs: 0 };
    } else {
      this.activeLive = null;
      this.videoRecovery = {
        requestId: -1,
        bvid: target.bvid || '',
        activeId: target.bvid || target.ytId || target.dyId || target.id || '',
        observedPositionMs: 0,
        observedDurationMs: Number(target.durationMs || 0),
        observedNearEnd: false,
        stoppedSamples: 0,
        retries: opts.trigger === 'video-recovery' ? this.videoRecovery.retries : 0,
        nextCheckMs: launchedAt + 15000,
      };
    }

    // Update lastPlayedAt on matching library item
    const libId = target.parentId || target.id;
    const libItem = this.store.state.library.find((i) => i.id === libId);
    if (libItem) {
      libItem.lastPlayedAt = launchedAt;
      this.store.save();
    }

    const switchMs = Math.max(30, Number(this.store.state.config.switch_seconds || 1800)) * 1000;
    this._setPlayback({
      state: 'PLAYING',
      queue,
      index: startIndex,
      current: target,
      repeat: Boolean(opts.repeat),
      userStopped: false,
      startedAtMs: launchedAt,
      nextSwitchAtMs: launchedAt + switchMs,
      sinceMs: launchedAt,
      recoveryCount: opts.trigger === 'recovery' || opts.trigger === 'video-recovery' ? (this.playback.recoveryCount || 0) + 1 : 0,
      lastError: null,
      lastTrigger: opts.trigger || 'manual',
    });
    this._persistSavedPlayback({
      queue,
      index: startIndex,
      repeat: Boolean(opts.repeat),
      trigger: opts.trigger || 'manual',
      userStopped: false,
      active: true,
    });
    this.store.addRecord(
      'play',
      `${opts.trigger === 'schedule' ? '定时起播' : opts.trigger === 'monitor' ? '开播抢播' : opts.trigger === 'recovery' ? '直播恢复' : opts.trigger === 'video-recovery' ? '点播断流恢复' : opts.trigger === 'video-end' ? '播完自动连播' : opts.trigger === 'fallback' ? '空闲轮播' : '开始播放'}：${target.title}${launch.demo ? '（演示模式）' : ''}`
    );
    return { ok: true, playback: this.playback };
  }

  async stopPlayback(reason = 'USER_STOP') {
    const stopTicket = this.requestGate.next();
    this.activeLive = null;
    this.videoRecovery = { requestId: -1, bvid: '', activeId: '', observedPositionMs: 0, observedDurationMs: 0, observedNearEnd: false, stoppedSamples: 0, retries: 0, nextCheckMs: 0 };
    const isUserStop = reason === 'USER_STOP';
    this._setPlayback({
      state: 'IDLE',
      current: null,
      userStopped: isUserStop,
      startedAtMs: 0,
      nextSwitchAtMs: 0,
      sinceMs: Date.now(),
      lastError: null,
      lastTrigger: reason,
    });
    this._persistSavedPlayback({
      userStopped: isUserStop,
      active: false,
    });
    await this._stopOnTv();
    if (!this.requestGate.isCurrent(stopTicket)) return { ok: true, superseded: true };
    this.store.addRecord('play', '已停止播放');
    return { ok: true, playback: this.playback };
  }

  async switchStep(delta = 1, trigger = 'manual') {
    const q = this.playback.queue;
    if (!q || q.length === 0) {
      return { ok: false, error: '当前没有播放队列' };
    }
    let nextIdx = this.playback.index + delta;
    if (nextIdx >= q.length) {
      if (this.playback.repeat || (trigger !== 'video-end' && q.length > 1)) {
        nextIdx = 0;
      } else {
        return this.stopPlayback('QUEUE_END');
      }
    }
    if (nextIdx < 0) nextIdx = q.length - 1;
    const prev = this.playback.current;
    const sameItem = nextIdx === this.playback.index;
    this._setPlayback({ state: 'SWITCHING', sinceMs: Date.now() });
    const res = await this.startItems(q, {
      index: nextIdx,
      repeat: this.playback.repeat,
      startFromZero: trigger === 'video-end' && sameItem,
      trigger,
      preflight: true,
    });
    if (res.ok && prev) {
      this.store.addRecord('switch', `${trigger === 'video-end' ? '播完切下一集' : '切换'}：${prev.title} → ${q[nextIdx].title}`);
    }
    return res;
  }

  async retryPlayback() {
    if (this.playback.current) {
      return this.startItems(this.playback.queue.length ? this.playback.queue : [this.playback.current], {
        index: this.playback.index,
        repeat: this.playback.repeat,
        trigger: 'retry',
      });
    }
    return { ok: false, error: '没有可重试的内容' };
  }

  async jumpToIndex(index, trigger = 'manual') {
    const q = this.playback.queue;
    if (!q || q.length === 0) return { ok: false, error: '当前没有播放队列' };
    const idx = Math.max(0, Math.min(Number(index) || 0, q.length - 1));
    return this.startItems(q, {
      index: idx,
      repeat: this.playback.repeat,
      trigger,
      preflight: true,
    });
  }

  setRepeat(repeat) {
    this._setPlayback({ repeat: Boolean(repeat) });
    this._persistSavedPlayback({ repeat: Boolean(repeat) });
    return { ok: true, repeat: this.playback.repeat };
  }

  clearResume(key = '') {
    if (key) {
      delete this.store.state.resumeMap[key];
    } else {
      this.store.state.resumeMap = {};
    }
    this.store.save();
    this.broadcast();
    return { ok: true };
  }

  async playRandomFavorite() {
    const favs = this.store.state.library.filter((i) => i.favorite && !isWebPageItem(i));
    if (favs.length === 0) {
      return { ok: false, error: '还没有收藏可播放的条目' };
    }
    const pick = favs[Math.floor(Math.random() * favs.length)];
    return this.startItems([pick], { trigger: 'random-favorite' });
  }

  async importBatch(rawText) {
    const entries = splitBatchInputs(rawText);
    if (entries.length === 0) {
      return { ok: false, error: '请输入至少一条链接、BV 号或直播间号', items: [], results: [] };
    }
    const results = [];
    const importedItems = [];

    for (const entry of entries.slice(0, 50)) {
      const t0 = Date.now();
      try {
        const exp = await expandSource(entry);
        if (exp.hops.length > 0) {
          this.store.addTrace({
            area: 'import',
            action: 'shortlink',
            status: exp.source.type === 'short_link' ? 'ERROR' : 'SUCCESS',
            summary: `短链展开 ${exp.hops.length - 1} 跳`,
            details: exp.hops.join(' → '),
            elapsedMs: Date.now() - t0,
          });
        }
        const s = exp.source;

        if (s.type === 'live') {
          let title = `直播间 ${s.roomId}`;
          let subtitle = `房间号 ${s.roomId}`;
          let cover = '';
          let realRoomId = s.roomId;
          try {
            const info = await this.bili.getRoomInfo(s.roomId);
            realRoomId = info.roomId;
            title = info.anchorName ? `${info.anchorName} · ${info.title}` : info.title;
            subtitle = `房间号 ${realRoomId}${info.areaName ? ` · ${info.areaName}` : ''}`;
            cover = info.cover;
            this.roomLiveCache[realRoomId] = info;
          } catch (err) {
            this.store.addTrace({
              area: 'import',
              action: 'live-meta',
              status: 'WARNING',
              summary: `未能拉取直播间 ${s.roomId} 详情，已按房间号入库`,
              details: err?.message || '',
              elapsedMs: Date.now() - t0,
            });
          }
          const { item, updated } = this.store.upsertLibraryItem({
            id: `live-${realRoomId}`,
            kind: 'LIVE',
            title,
            subtitle,
            roomId: realRoomId,
            sourceUrl: `https://live.bilibili.com/${realRoomId}`,
            cover,
          });
          importedItems.push(item);
          results.push({ ok: true, updated, input: entry, title: item.title, kind: 'LIVE', id: item.id });
        } else if (s.type === 'video') {
          const view = await this.bili.getVideoView(s.bvid);
          const hasSeason = view.ugcSeason && Array.isArray(view.ugcSeason.episodes) && view.ugcSeason.episodes.length > 1;
          if (hasSeason) {
            const sn = view.ugcSeason;
            const episodes = sn.episodes.map((e, idx) => ({
              id: `${e.bvid}:${e.cid || e.page || idx}`,
              kind: 'VIDEO',
              title: e.title || `第 ${idx + 1} 集`,
              subtitle: e.durationMs > 0 ? `${Math.round(e.durationMs / 1000)}s` : e.bvid,
              bvid: e.bvid,
              cid: e.cid || null,
              durationMs: e.durationMs || 0,
              cover: e.cover || sn.cover || view.cover,
              sourceUrl: `https://www.bilibili.com/video/${e.bvid}${e.page > 1 ? `?p=${e.page}` : ''}`,
            }));
            const initialIndex = Math.max(
              0,
              episodes.findIndex((e) => e.bvid === view.bvid && (s.page <= 1 || e.sourceUrl.endsWith(`?p=${s.page}`)))
            );
            const { item, updated } = this.store.upsertLibraryItem({
              id: `season-${sn.mid || 0}-${sn.id || view.bvid}`,
              kind: 'SERIES',
              title: sn.title,
              subtitle: `${view.ownerName ? `${view.ownerName} · ` : ''}合集 · 共 ${episodes.length} 集`,
              mid: sn.mid || null,
              listId: sn.id || null,
              bvid: view.bvid,
              cid: view.cid,
              bvids: episodes.map((e) => e.bvid),
              episodes,
              cover: sn.cover || view.cover,
              sourceUrl: `https://www.bilibili.com/video/${view.bvid}`,
            });
            importedItems.push(item);
            results.push({ ok: true, updated, input: entry, title: item.title, kind: 'SERIES', id: item.id, episodeCount: episodes.length, initialIndex });
          } else {
            const isMulti = view.pages.length > 1;
            const episodes = isMulti
              ? view.pages.map((p) => ({
                  id: `${view.bvid}:${p.cid}`,
                  kind: 'VIDEO',
                  title: `P${p.page} ${p.title}`,
                  subtitle: `${Math.round(p.durationMs / 1000)}s`,
                  bvid: view.bvid,
                  cid: p.cid,
                  durationMs: p.durationMs,
                  sourceUrl: `https://www.bilibili.com/video/${view.bvid}?p=${p.page}`,
                  cover: view.cover,
                }))
              : [];
            const initialIndex = isMulti ? Math.max(0, Math.min(s.page - 1, episodes.length - 1)) : 0;
            const { item, updated } = this.store.upsertLibraryItem({
              id: `video-${view.bvid}`,
              kind: isMulti ? 'SERIES' : 'VIDEO',
              title: view.title,
              subtitle: view.ownerName
                ? `${view.ownerName}${isMulti ? ` · 共 ${view.pages.length} P` : ''}`
                : `${view.bvid}${isMulti ? ` · 共 ${view.pages.length} P` : ''}`,
              bvid: view.bvid,
              cid: view.cid,
              bvids: isMulti ? view.pages.map(() => view.bvid) : [],
              episodes,
              durationMs: view.durationMs,
              cover: view.cover,
              sourceUrl: `https://www.bilibili.com/video/${view.bvid}`,
            });
            importedItems.push(item);
            results.push({ ok: true, updated, input: entry, title: item.title, kind: item.kind, id: item.id, episodeCount: episodes.length, initialIndex });
          }
        } else if (s.type === 'season' || s.type === 'series' || s.type === 'medialist') {
          const data =
            s.type === 'season'
              ? await this.bili.getSeasonAll(s.mid, s.seasonId)
              : s.type === 'medialist'
                ? await this.bili.getMedialistAll(s.mid, s.listId)
                : await this.bili.getSeriesAll(s.mid, s.listId);
          if (!data.items.length) {
            throw new Error('接口返回的列表为空');
          }
          const listId = s.type === 'season' ? s.seasonId : s.listId;
          const kindLabel = s.type === 'season' ? '合集' : s.type === 'medialist' ? '收藏夹' : '系列';
          const title = data.meta?.name || `B站${kindLabel} ${listId}`;
          const { item, updated } = this.store.upsertLibraryItem({
            id: `${s.type}-${s.mid}-${listId}`,
            kind: 'SERIES',
            title,
            subtitle: `共 ${data.items.length} 集 · mid ${s.mid}`,
            mid: s.mid,
            listId,
            bvids: data.items.map((a) => a.bvid),
            episodes: data.items.map((a, idx) => ({
              id: `${a.bvid}`,
              kind: 'VIDEO',
              title: a.title || `第 ${idx + 1} 集`,
              subtitle: a.bvid,
              bvid: a.bvid,
              durationMs: a.durationMs,
              cover: a.cover,
              sourceUrl: `https://www.bilibili.com/video/${a.bvid}`,
            })),
            cover: data.meta?.cover || data.items[0]?.cover || '',
            sourceUrl: exp.raw,
          });
          importedItems.push(item);
          results.push({ ok: true, updated, input: entry, title: item.title, kind: 'SERIES', id: item.id });
        } else if (s.type === 'direct_media') {
          const hash = crypto.createHash('sha1').update(s.url).digest('hex').slice(0, 14);
          const fileName = decodeURIComponent(new URL(s.url).pathname.split('/').pop() || '视频直链');
          const { item, updated } = this.store.upsertLibraryItem({
            id: `direct-${hash}`,
            kind: 'VIDEO',
            title: fileName,
            subtitle: '视频直链',
            sourceUrl: s.url,
          });
          importedItems.push(item);
          results.push({ ok: true, updated, input: entry, title: item.title, kind: 'VIDEO', id: item.id });
        } else if (s.type === 'yt_video') {
          const info = await this.youtube.getVideoInfo(s.videoId);
          const { item, updated } = this.store.upsertLibraryItem({
            id: `yt-${info.id}`,
            kind: 'VIDEO',
            title: info.title,
            subtitle: `${info.uploader} · YouTube`,
            ytId: info.id,
            durationMs: info.durationMs,
            cover: info.cover,
            sourceUrl: info.url,
          });
          importedItems.push(item);
          results.push({ ok: true, updated, input: entry, title: item.title, kind: 'VIDEO', id: item.id });
        } else if (s.type === 'yt_channel') {
          const data = await this.youtube.getChannelOrPlaylist(s.url);
          const safeKey = String(s.handle || s.listId || 'channel').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'channel';
          const { item, updated } = this.store.upsertLibraryItem({
            id: `yt-ch-${safeKey}`,
            kind: 'SERIES',
            title: data.meta?.name || 'YouTube 频道',
            subtitle: `共 ${data.items.length} 条公开视频 · YouTube`,
            episodes: data.items.map((v, idx) => ({
              id: `yt:${v.id}`,
              kind: 'VIDEO',
              title: v.title || `视频 ${idx + 1}`,
              subtitle: `YouTube · ${v.id}`,
              ytId: v.id,
              durationMs: v.durationMs,
              cover: v.cover,
              sourceUrl: v.url,
            })),
            cover: data.meta?.cover || data.items[0]?.cover || '',
            sourceUrl: s.url,
          });
          importedItems.push(item);
          results.push({ ok: true, updated, input: entry, title: item.title, kind: 'SERIES', id: item.id });
        } else if (s.type === 'douyin_video') {
          const info = await this.douyin.getVideoInfo(s.awemeId);
          const { item, updated } = this.store.upsertLibraryItem({
            id: `dy-${info.awemeId}`,
            kind: 'VIDEO',
            title: info.title,
            subtitle: `${info.author || '抖音'} · 抖音`,
            dyId: info.awemeId,
            durationMs: info.durationMs,
            cover: info.cover,
            sourceUrl: info.sourceUrl,
          });
          importedItems.push(item);
          results.push({ ok: true, updated, input: entry, title: item.title, kind: 'VIDEO', id: item.id });
        } else if (s.type === 'douyin_user') {
          const data = await this.douyin.getUserProfile(s.url, 200);
          const safeKey = String(s.secUid).slice(-16).replace(/[^A-Za-z0-9_-]/g, '');
          const { item, updated } = this.store.upsertLibraryItem({
            id: `dy-user-${safeKey}`,
            kind: 'SERIES',
            title: `${data.title}（抖音）`,
            subtitle: `共 ${data.items.length} 条公开视频 · 抖音`,
            episodes: data.items.map((v, idx) => ({
              id: `dy:${v.awemeId}`,
              kind: 'VIDEO',
              title: v.title || `视频 ${idx + 1}`,
              subtitle: `抖音 · ${v.awemeId}`,
              dyId: v.awemeId,
              durationMs: v.durationMs,
              cover: v.cover,
              sourceUrl: v.sourceUrl,
            })),
            cover: data.items[0]?.cover || '',
            sourceUrl: s.url,
          });
          importedItems.push(item);
          results.push({ ok: true, updated, input: entry, title: item.title, kind: 'SERIES', id: item.id });
        } else if (s.type === 'web_page') {
          const hash = crypto.createHash('sha1').update(s.url).digest('hex').slice(0, 14);
          const note =
            s.site === '抖音'
              ? '抖音主页触发平台扫码验证/NoCaptcha，暂不支持自动导入（可复制）'
              : '网页链接，暂不支持播放（可复制）';
          const { item, updated } = this.store.upsertLibraryItem({
            id: `web-${hash}`,
            kind: 'VIDEO',
            title: `${s.site}网页链接`,
            subtitle: note,
            sourceUrl: s.url,
          });
          importedItems.push(item);
          results.push({ ok: true, updated, input: entry, title: item.title, kind: 'VIDEO', id: item.id });
        } else if (s.type === 'up') {
          const data = await this.bili.getUpSpaceAll(s.mid);
          const { item, updated } = this.store.upsertLibraryItem({
            id: `up-${s.mid}`,
            kind: 'SERIES',
            title: data.meta?.name || `UP主 ${s.mid} 投稿`,
            subtitle: `共 ${data.items.length} 条公开投稿 · mid ${s.mid}`,
            mid: s.mid,
            bvids: data.items.map((a) => a.bvid),
            episodes: data.items.map((a, idx) => ({
              id: a.bvid,
              kind: 'VIDEO',
              title: a.title || `视频 ${idx + 1}`,
              subtitle: a.bvid,
              bvid: a.bvid,
              durationMs: a.durationMs,
              cover: a.cover,
              sourceUrl: `https://www.bilibili.com/video/${a.bvid}`,
            })),
            cover: data.items[0]?.cover || '',
            sourceUrl: exp.raw,
          });
          importedItems.push(item);
          results.push({ ok: true, updated, input: entry, title: item.title, kind: 'SERIES', id: item.id });
        } else {
          throw new Error(exp.note || '无法识别该链接或编号');
        }

        this.store.addTrace({
          area: 'import',
          action: 'resolve',
          status: 'SUCCESS',
          summary: `导入成功：${results[results.length - 1].title}`,
          details: entry,
          elapsedMs: Date.now() - t0,
        });
      } catch (err) {
        const msg = err?.message || '导入失败';
        results.push({ ok: false, input: entry, error: msg });
        this.store.addTrace({
          area: 'import',
          action: 'resolve',
          status: 'ERROR',
          summary: `导入失败：${entry.slice(0, 60)}`,
          details: msg,
          elapsedMs: Date.now() - t0,
        });
      }
    }

    const okCount = results.filter((r) => r.ok).length;
    this.store.addRecord('import', `批量导入完成：成功 ${okCount} / ${results.length} 条`);
    this.broadcast();
    return { ok: okCount > 0, items: importedItems, results };
  }

  async refreshMonitors(silent = false) {
    if (this._monitorBusy) return { ok: false, busy: true };
    this._monitorBusy = true;
    this._lastMonitorAt = Date.now();
    try {
      const rooms = new Set();
      for (const m of this.store.state.monitors) rooms.add(Number(m.roomId));
      for (const it of this.store.state.library) {
        if (it.kind === 'LIVE' && it.roomId) rooms.add(Number(it.roomId));
      }

      const changed = [];
      for (const roomId of rooms) {
        try {
          const info = await this.bili.getRoomInfo(roomId);
          this.roomLiveCache[roomId] = info;
          const libItem = this.store.state.library.find(
            (x) => x.kind === 'LIVE' && Number(x.roomId) === roomId
          );
          if (libItem) {
            if (!libItem.cover && info.cover) libItem.cover = info.cover;
            if (!libItem.title || libItem.title.includes('示例直播间')) {
              libItem.title = info.anchorName ? `${info.anchorName} · ${info.title}` : info.title;
            }
            if (!libItem.subtitle || libItem.subtitle.includes('示例') || libItem.subtitle.includes('可点击刷新')) {
              libItem.subtitle = `房间号 ${info.roomId}${info.areaName ? ` · ${info.areaName}` : ''}`;
            }
          }
          const m = this.store.state.monitors.find((x) => Number(x.roomId) === roomId);
          if (m) {
            const wasLive = Boolean(m.lastLive);
            m.lastCheckedAt = Date.now();
            m.online = info.online;
            if (!m.title || m.title.startsWith('直播间 ') || m.title.includes('（示例）')) {
              m.title = info.anchorName ? `${info.anchorName} · ${info.title}` : info.title;
            }
            if (wasLive !== info.live) {
              m.lastLive = info.live;
              m.lastChangeAt = Date.now();
              changed.push({ monitor: m, info, wentLive: info.live });
              this.store.addRecord(
                'monitor',
                `${m.title}（${roomId}）${info.live ? '已开播' : '已下播'}`
              );
            }
          }
        } catch (err) {
          if (!silent) {
            this.store.addTrace({
              area: 'monitor',
              action: 'poll',
              status: 'WARNING',
              summary: `直播间 ${roomId} 状态查询失败`,
              details: err?.message || '',
            });
          }
        }
      }
      this.store.save();

      // Priority live preemption (with FLV preflight!)
      for (const ev of changed) {
        if (!ev.wentLive || !ev.monitor.enabled) continue;
        const m = ev.monitor;
        const isPlaying = this.playback.state === 'PLAYING';
        const isSameRoom =
          this.playback.current?.kind === 'LIVE' &&
          Number(this.playback.current?.roomId) === Number(m.roomId);
        if (isSameRoom) continue;
        const canOverrideStop = !this.playback.userStopped || m.allowOverride;
        const canInterrupt = !isPlaying || m.priority > 0;
        if (canOverrideStop && canInterrupt) {
          const item = {
            id: `live-${m.roomId}`,
            kind: 'LIVE',
            title: m.title || ev.info.title || `直播间 ${m.roomId}`,
            subtitle: `房间号 ${m.roomId}`,
            roomId: m.roomId,
            sourceUrl: `https://live.bilibili.com/${m.roomId}`,
            cover: ev.info.cover || '',
          };
          await this.startItems([item], {
            trigger: 'monitor',
            preflight: true,
            keepCurrentOnFail: isPlaying,
            wake: m.autoWake !== false,
          });
          break;
        }
      }

      this.broadcast();
      return { ok: true, checked: rooms.size, changed: changed.length };
    } finally {
      this._monitorBusy = false;
    }
  }

  async runSchedule(schedule) {
    const ids =
      Array.isArray(schedule.itemIds) && schedule.itemIds.length > 0
        ? schedule.itemIds
        : [schedule.itemId].filter(Boolean);
    const items = ids
      .map((id) => this.store.state.library.find((it) => it.id === id))
      .filter((it) => it && !isWebPageItem(it));
    if (items.length === 0) {
      this.store.addRecord('schedule', `节目单「${schedule.title}」跳过：关联内容已删除或为网页链接`);
      return { ok: false, error: '关联内容为空或均为不支持播放的网页链接' };
    }
    this.store.addRecord('schedule', `执行节目单：${schedule.title}`);
    return this.startItems(items, {
      trigger: 'schedule',
      repeat: false,
      wake: schedule.wake !== false,
    });
  }

  _shouldAdvanceOnVideoEnd(nowMs = Date.now()) {
    const cfg = this.store.state.config;
    if (cfg.control_mode !== 'adb' || !this.adbStatus.authorized) return false;
    if (this.playback.state !== 'PLAYING' || this.playback.userStopped) return false;
    const cur = this.playback.current;
    if (!cur || cur.kind !== 'VIDEO') return false;
    if (this.playback.queue.length <= 1 && !this.playback.repeat) return false;
    const startedAt = Number(this.playback.startedAtMs || 0);
    if (startedAt <= 0 || nowMs - startedAt < 8000) return false;
    if (!this.tvProbe?.at || this.tvProbe.at < startedAt) return false;

    const vr = this.videoRecovery;
    const durMs = Number(vr.observedDurationMs || cur.durationMs || 0);
    const nearEnd =
      Boolean(vr.observedNearEnd) ||
      (durMs > 0 &&
        vr.observedPositionMs > 0 &&
        (durMs - vr.observedPositionMs <= 15000 || vr.observedPositionMs >= durMs * 0.95));
    const shortCompleted = durMs > 0 && durMs <= 20000 && nowMs - startedAt >= durMs + 2000;

    const exited = this.tvProbe.mpvAlive === false;
    const stopped = this.tvProbe.session?.state === 1;
    const pausedAtEnd =
      this.tvProbe.session?.state === 2 &&
      this.tvProbe.session?.positionMs != null &&
      durMs > 0 &&
      durMs - this.tvProbe.session.positionMs <= 5000;

    return Boolean((nearEnd && (exited || stopped || pausedAtEnd)) || (shortCompleted && (exited || stopped)));
  }

  _onTick() {
    const now = new Date();
    const nowMs = now.getTime();
    const cfg = this.store.state.config;

    // 1. Auto-switch check (LIVE rotation on timer, or demo mode; never cut off real VODs mid-video)
    const isLiveOrDemo = this.playback.current?.kind === 'LIVE' || cfg.control_mode !== 'adb';
    if (
      isLiveOrDemo &&
      this.playback.state === 'PLAYING' &&
      this.playback.queue.length > 1 &&
      this.playback.nextSwitchAtMs > 0 &&
      nowMs >= this.playback.nextSwitchAtMs
    ) {
      this.switchStep(1, 'scheduled').catch(() => {});
    }

    // 2. Schedule minute tick
    const pad = (n) => String(n).padStart(2, '0');
    const minuteKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    if (minuteKey !== this._lastScheduleMinute) {
      this._lastScheduleMinute = minuteKey;
      const isoDay = now.getDay() === 0 ? 7 : now.getDay(); // 1=Mon .. 7=Sun
      for (const s of this.store.state.schedules) {
        if (!s.enabled) continue;
        if (s.hour !== now.getHours() || s.minute !== now.getMinutes()) continue;
        if (s.lastRunKey === minuteKey) continue;
        const once = !Array.isArray(s.days) || s.days.length === 0;
        if (!once && !s.days.includes(isoDay)) continue;
        s.lastRunKey = minuteKey;
        if (once) s.enabled = false;
        this.store.save();
        this.runSchedule(s).catch(() => {});
      }
    }

      // 3. Monitor periodic poll (minimum 30s in background to be polite to Bilibili API)
    const pollSec = Math.max(30, Number(cfg.status_seconds || 30));
    if (
      this.store.state.monitors.some((m) => m.enabled) &&
      nowMs - this._lastMonitorAt >= pollSec * 1000
    ) {
      this.refreshMonitors(true).catch(() => {});
    }

    // 4. Idle timeout enforcement (auto-stop after idle_timeout_minutes > 0)
    const idleMin = Number(cfg.idle_timeout_minutes || 0);
    if (
      idleMin > 0 &&
      this.playback.state === 'PLAYING' &&
      this.playback.startedAtMs > 0 &&
      nowMs - this.playback.startedAtMs >= idleMin * 60 * 1000
    ) {
      this.stopPlayback('IDLE_TIMEOUT').catch(() => {});
      return;
    }

    // 5. Periodic real TV playback probe (every 8s when playing & connected via ADB)
    if (
      cfg.control_mode === 'adb' &&
      this.adbStatus.authorized &&
      (this.playback.state === 'PLAYING' || this.playback.state === 'STARTING') &&
      nowMs - this._lastProbeAt >= 8000
    ) {
      this.probeTvState().catch(() => {});
    }

    // 6. Ticket-bound LivePlaybackTracker recovery (3 recoveries / 10 min, 2-sample confirm, 30s cooldown)
    if (
      cfg.control_mode === 'adb' &&
      this.adbStatus.authorized &&
      this.playback.state === 'PLAYING' &&
      this.playback.current?.kind === 'LIVE' &&
      !this.playback.userStopped &&
      this.activeLive &&
      this.requestGate.isCurrent(this.activeLive.ticket)
    ) {
      const reason = this.activeLive.recoveryReason({
        now: nowMs,
        connected: this.adbStatus.authorized,
        alive: this.tvProbe.mpvAlive,
        playing: Boolean(this.tvProbe.session?.playing),
        state: this.tvProbe.session?.state ?? null,
      });
      if (reason) {
        const liveRef = this.activeLive;
        this._recoveryTimes = this._recoveryTimes.filter((t) => nowMs - t < 10 * 60 * 1000);
        if (this._recoveryTimes.length < 3) {
          const nextTicket = this.requestGate.nextIfCurrent(liveRef.ticket);
          if (nextTicket) {
            this._recoveryTimes.push(nowMs);
            this.store.addRecord('monitor', `直播恢复 (${reason})，第 ${this._recoveryTimes.length}/3 次`);
            this.startItems(
              this.playback.queue.length ? this.playback.queue : [this.playback.current],
              { index: this.playback.index, repeat: this.playback.repeat, trigger: 'recovery', ticket: nextTicket }
            ).catch(() => {});
          }
        }
      }
    }

    // 6a. Auto-advance VOD queue when current video finishes playing (before crash recovery!)
    if (this._shouldAdvanceOnVideoEnd(nowMs)) {
      const cur = this.playback.current;
      const key = resumeKey(cur);
      if (key && this.store.state.resumeMap?.[key]) {
        delete this.store.state.resumeMap[key];
        this.store.save();
      }
      this.switchStep(1, 'video-end').catch(() => {});
      return;
    }

    // 6b. Bounded VOD disconnect recovery (VideoRelayRecovery: 2 confirms, max 3 retries)
    if (
      cfg.control_mode === 'adb' &&
      this.adbStatus.authorized &&
      this.playback.state === 'PLAYING' &&
      this.playback.current?.kind === 'VIDEO' &&
      !this.videoRecovery.observedNearEnd &&
      nowMs >= (this.videoRecovery.nextCheckMs || 0)
    ) {
      const vr = this.videoRecovery;
      const canCount = VideoRelayRecovery.mayCountStoppedSample({
        connected: this.adbStatus.authorized,
        alive: this.tvProbe.mpvAlive,
        playing: Boolean(this.tvProbe.session?.playing),
        state: this.tvProbe.session?.state ?? null,
        currentRequest: vr.requestId > 0 && vr.bvid === this.playback.current.bvid,
        userStopped: this.playback.userStopped,
        resumeEnabled: cfg.auto_resume !== false,
        observedPositionMs: vr.observedPositionMs,
      });
      if (canCount) {
        vr.stoppedSamples += 1;
        if (vr.stoppedSamples >= VideoRelayRecovery.CONFIRMATIONS && vr.retries < VideoRelayRecovery.MAX_RETRIES) {
          vr.stoppedSamples = 0;
          vr.retries += 1;
          vr.nextCheckMs = nowMs + 30000;
          this.store.addRecord('play', `点播意外退出，尝试断点恢复 ${vr.retries}/${VideoRelayRecovery.MAX_RETRIES}`);
          this.startItems(
            this.playback.queue.length ? this.playback.queue : [this.playback.current],
            { index: this.playback.index, repeat: this.playback.repeat, trigger: 'video-recovery' }
          ).catch(() => {});
        }
      } else {
        vr.stoppedSamples = 0;
      }
    }

    // 7. Idle fallback playback (only when not manually stopped and configured)
    const idleIds =
      Array.isArray(cfg.idle_content_ids) && cfg.idle_content_ids.length > 0
        ? cfg.idle_content_ids
        : cfg.idle_content_id
          ? [cfg.idle_content_id]
          : [];
    const hasIdleList = idleIds.length > 0;
    if (
      this.playback.state === 'IDLE' &&
      !this.playback.userStopped &&
      (hasIdleList || cfg.idle_random_favorite) &&
      nowMs - this._lastIdleFallbackAt >= 60000
    ) {
      this._lastIdleFallbackAt = nowMs;
      if (hasIdleList) {
        const idleItems = idleIds
          .map((id) => this.store.state.library.find((i) => i.id === id && !isWebPageItem(i)))
          .filter(Boolean);
        if (idleItems.length > 0) {
          this.startItems(idleItems, { trigger: 'fallback', repeat: true }).catch(() => {});
        } else if (cfg.idle_random_favorite) {
          this.playRandomFavorite().catch(() => {});
        }
      } else if (cfg.idle_random_favorite) {
        this.playRandomFavorite().catch(() => {});
      }
    }
  }

  async runSelfTest() {
    const cfg = this.store.state.config;
    const items = [];

    // 1. Bilibili API
    const tNet = Date.now();
    try {
      await this.bili.checkNav();
      items.push({
        name: '外网 · B 站接口',
        required: true,
        ok: true,
        detail: `api.bilibili.com 可达 (${Date.now() - tNet}ms)`,
      });
    } catch (err) {
      items.push({
        name: '外网 · B 站接口',
        required: true,
        ok: false,
        detail: `连接失败：${err?.message || '网络不可达'}`,
      });
    }

    // 2. Local IP
    const ip = getLocalIpv4();
    items.push({
      name: '局域网地址',
      required: true,
      ok: ip !== '127.0.0.1',
      detail: ip !== '127.0.0.1' ? `本机 ${ip}（供局域网电视拉流）` : '仅检测到 127.0.0.1',
    });

    // 3. Relay route
    items.push({
      name: 'HTTP 媒体中继',
      required: true,
      ok: true,
      detail: `已挂载 /live、/video（及 /relay/live、/relay/video，累计处理 ${this.relayStats.totalRequests} 次请求）`,
    });

    // 4. Control mode & TV ADB
    if (cfg.control_mode === 'demo' || !cfg.tv) {
      items.push({
        name: '电视 ADB 控制',
        required: false,
        ok: true,
        detail: cfg.tv
          ? '当前处于演示模式（可在设备页切到实机 ADB 模式）'
          : '未填写电视 IP，当前以演示模式运行，所有界面/导入/节目单/监控可正常使用',
      });
    } else {
      const { host, port } = parseHostPort(cfg.tv, 5555);
      const tcp = await probeTcpPort(host, port, 3000);
      items.push({
        name: `电视 TCP (${host}:${port})`,
        required: true,
        ok: tcp.ok,
        detail: `${tcp.reason} (${tcp.elapsedMs}ms)`,
      });
      items.push({
        name: '本机 ADB CLI',
        required: true,
        ok: this.adbAvailable,
        detail: this.adbAvailable
          ? '已检测到系统 adb，可发送播放控制指令'
          : '未安装 adb CLI（安装 android-tools-adb 后可直接控制电视）',
      });
      if (tcp.ok && this.adbAvailable) {
        const conn = await this.connectTv(cfg.tv);
        items.push({
          name: '电视 ADB 授权',
          required: true,
          ok: conn.ok,
          detail: conn.detail,
        });
        if (conn.ok) {
          try {
            const pkg = cfg.mpv_pkg || 'is.xyz.mpv';
            const { stdout } = await this._execAdb(['-s', conn.target, 'shell', `pm path ${pkg}`], 6000);
            const installed = Boolean(stdout && stdout.includes('package:'));
            items.push({
              name: `播放器 ${pkg}`,
              required: true,
              ok: installed,
              detail: installed ? '已安装（无需预先运行）' : `未安装：请在电视安装 ${pkg} 后重试`,
            });
          } catch (err) {
            items.push({
              name: `播放器 ${cfg.mpv_pkg || 'is.xyz.mpv'}`,
              required: true,
              ok: false,
              detail: err?.message || '检测播放器失败',
            });
          }
        }
      }
    }

    // 5. Library
    const liveCount = this.store.state.library.filter((i) => i.kind === 'LIVE').length;
    const playableCount = this.store.state.library.filter((i) => !isWebPageItem(i)).length;
    items.push({
      name: '内容库',
      required: false,
      ok: playableCount > 0,
      detail: `共 ${this.store.state.library.length} 条（可播 ${playableCount} 条，直播 ${liveCount} 个）`,
    });

    this.lastSelfTest = items;
    this.store.addTrace({
      area: 'selftest',
      action: 'run',
      status: items.every((i) => !i.required || i.ok) ? 'SUCCESS' : 'WARNING',
      summary: `自检完成：${items.filter((i) => i.ok).length} / ${items.length} 项通过`,
    });
    return items;
  }

  async checkMultipleTvs(rawList) {
    const addrs = String(rawList || '')
      .split(/[\r\n,;，；\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const results = [];
    for (const addr of addrs.slice(0, 20)) {
      const { host, port } = parseHostPort(addr, 5555);
      const tcp = await probeTcpPort(host, port, 2500);
      results.push({
        address: `${host}:${port}`,
        host,
        port,
        ok: tcp.ok,
        detail: tcp.reason,
        elapsedMs: tcp.elapsedMs,
      });
    }
    return results;
  }

  allowedLiveRooms() {
    const set = new Set();
    for (const r of this.store.state.config.rooms || []) set.add(Number(r));
    for (const it of this.store.state.library) {
      if (it.kind === 'LIVE' && it.roomId) set.add(Number(it.roomId));
    }
    for (const m of this.store.state.monitors) set.add(Number(m.roomId));
    return set;
  }
}
