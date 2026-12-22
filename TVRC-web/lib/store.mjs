import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectDirectMedia, LIVE_QN_CHOICES, redactStreamUrl } from './bili.mjs';

export const BUILD_ID = 'alpha.13-live-recovery-v2-web';
export const APP_VERSION = '3.0.0-alpha.13';

export const ERROR_CATALOG = {
  'E-ADB-01': {
    code: 'E-ADB-01',
    title: '连不上电视',
    cause: '电视没开机、没连同一个局域网，或调试端口未开启',
    action: '检查电视电源与网络，重开「开发者选项 → 网络调试」后重试；无实机时可在设备页切换「演示模式」体验全部交互',
  },
  'E-ADB-02': {
    code: 'E-ADB-02',
    title: '电视未授权 ADB',
    cause: '电视上的调试授权弹窗被拒绝，或授权记录被清空',
    action: '在电视上勾选「一律允许」并确定后重试',
  },
  'E-ADB-03': {
    code: 'E-ADB-03',
    title: '电视调试连接断开',
    cause: '电视休眠、Wi-Fi 抖动或其它设备抢占 ADB',
    action: '将电视设为不休眠并确认没有其它控制端同时连接',
  },
  'E-MPV-01': {
    code: 'E-MPV-01',
    title: '电视未安装播放器',
    cause: '电视缺少 mpv 或包名不是 is.xyz.mpv',
    action: '在电视上安装 mpv 后重新运行自检',
  },
  'E-MPV-02': {
    code: 'E-MPV-02',
    title: '播放器启动失败',
    cause: 'mpv 被系统限制后台启动，或 Activity 名称不匹配',
    action: '在电视手动打开一次 mpv，或核对设备设置里的 Activity 名',
  },
  'E-NET-01': {
    code: 'E-NET-01',
    title: 'B 站拒绝了取流请求',
    cause: '直链过期或请求头被 CDN 判定异常',
    action: '点击重试重新获取直链',
  },
  'E-NET-02': {
    code: 'E-NET-02',
    title: '取流超时',
    cause: '到 B 站 CDN 的网络较慢或被限速',
    action: '检查网络状况后重试，或降低直播画质档位',
  },
  'E-SRC-01': {
    code: 'E-SRC-01',
    title: '当前内容暂无可播流',
    cause: '直播间未开播、合集为空，或该条目是无法直播的普通网页',
    action: '确认对方是否开播，或更换为视频 / 直链 / 已开播直播间',
  },
  'E-SRC-02': {
    code: 'E-SRC-02',
    title: 'B 站接口报错',
    cause: '接口风控、参数异常或网络不可达',
    action: '稍后重试；可查看诊断记录中的详细信息',
  },
  'E-CFG-01': {
    code: 'E-CFG-01',
    title: '配置项不合法',
    cause: '部分配置超出允许范围',
    action: '检查设备页中的提示并修正后保存',
  },
  'E-SYS-99': {
    code: 'E-SYS-99',
    title: '内部错误',
    cause: '发生未预期异常',
    action: '导出诊断信息排查具体步骤',
  },
};

export function isWebPageItem(item) {
  return (
    item?.kind === 'VIDEO' &&
    !item.bvid &&
    String(item.id || '').startsWith('web-') &&
    !detectDirectMedia(item.sourceUrl || '')
  );
}

export function resumeKey(item) {
  if (!item) return '';
  return `${item.bvid || item.id}:${item.cid || 0}`;
}

export function expandPlayableItems(item) {
  if (!item || isWebPageItem(item)) return [];
  if (Array.isArray(item.episodes) && item.episodes.length > 0) {
    return item.episodes.map((part, idx) => ({
      ...part,
      id: `${item.id}::${part.ytId ? `yt:${part.ytId}` : part.dyId ? `dy:${part.dyId}` : `${part.bvid || part.id || idx}${part.cid ? `:${part.cid}` : ''}`}`,
      parentId: item.id,
      title: `${item.title} · ${part.title}`,
      cover: part.cover || item.cover || '',
    }));
  }
  if (item.kind === 'SERIES' && Array.isArray(item.bvids) && item.bvids.length > 0) {
    return item.bvids.map((bvid, idx) => ({
      id: `${item.id}::${bvid}`,
      parentId: item.id,
      kind: 'VIDEO',
      title: `${item.title} · P${idx + 1}`,
      subtitle: bvid,
      bvid,
      bvids: [],
      episodes: [],
      cover: item.cover || '',
      sourceUrl: `https://www.bilibili.com/video/${bvid}`,
    }));
  }
  return [item];
}

export function getLocalIpv4() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal) {
        candidates.push({ name, address: info.address });
      }
    }
  }
  const lan = candidates.find(
    (c) =>
      c.address.startsWith('192.168.') ||
      c.address.startsWith('10.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(c.address)
  );
  return (lan || candidates[0])?.address || '127.0.0.1';
}

export function createDefaultState() {
  return {
    config: {
      schemaVersion: 1,
      source: 'live',
      rooms: [],
      list_mid: null,
      list_id: null,
      pick_count: 5,
      switch_seconds: 1800,
      status_seconds: 15,
      port: 8100,
      tv: '',
      tv_list: [],
      public_host: '',
      mpv_pkg: 'is.xyz.mpv',
      mpv_activity: 'is.xyz.mpv/.MPVActivity',
      wizard_completed: true,
      idle_timeout_minutes: 0,
      live_qn: 250,
      control_mode: 'adb',
      idle_content_id: '',
      idle_content_ids: [],
      idle_random_favorite: false,
      auto_resume: true,
      repeat_playlist: false,
    },
    auth: {
      enabled: false,
      pinSalt: '',
      pinHash: '',
    },
    library: [
      {
        id: 'live-21452505',
        kind: 'LIVE',
        title: '七海Nana7mi（示例直播间）',
        subtitle: '房间号 21452505 · 可点击刷新获取实时开播状态',
        bvid: null,
        bvids: [],
        roomId: 21452505,
        mid: null,
        listId: null,
        cid: null,
        episodes: [],
        sourceUrl: 'https://live.bilibili.com/21452505',
        cover: '',
        addedAt: Date.now() - 3600 * 1000,
        lastPlayedAt: 0,
        durationMs: 0,
        favorite: true,
      },
      {
        id: 'live-6',
        kind: 'LIVE',
        title: '哔哩哔哩英雄联盟赛事（示例直播间）',
        subtitle: '房间号 6 · 官方赛事直播',
        bvid: null,
        bvids: [],
        roomId: 6,
        mid: null,
        listId: null,
        cid: null,
        episodes: [],
        sourceUrl: 'https://live.bilibili.com/6',
        cover: '',
        addedAt: Date.now() - 7200 * 1000,
        lastPlayedAt: 0,
        durationMs: 0,
        favorite: false,
      },
    ],
    schedules: [],
    monitors: [
      {
        roomId: 21452505,
        title: '七海Nana7mi（示例）',
        enabled: true,
        priority: 1,
        allowOverride: false,
        autoWake: true,
        lastLive: false,
        lastChangeAt: 0,
        lastCheckedAt: 0,
        online: 0,
      },
    ],
    records: [
      {
        at: Date.now(),
        kind: 'system',
        text: `TVRC Web 控制台已就绪（构建标识 ${BUILD_ID}）`,
      },
    ],
    traces: [],
    tvLocalMedia: [],
    resumeMap: {},
    savedPlayback: {
      queue: [],
      index: 0,
      repeat: false,
      trigger: 'manual',
      userStopped: false,
      active: false,
      updatedAt: 0,
    },
  };
}

/**
 * Port of tvrc.core.config.LegacyConfigMigrator:
 * Migrates v2 Termux config.json (or partial config object) to v3 schema idempotently.
 */
export function migrateLegacyConfig(input) {
  let raw;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      return {
        ok: false,
        config: createDefaultState().config,
        notes: [`原配置不是合法 JSON（${err?.message || '解析失败'}），已全部用默认值`],
        errors: ['JSON 解析失败'],
      };
    }
  } else if (input && typeof input === 'object') {
    raw = { ...input };
  } else {
    return {
      ok: false,
      config: createDefaultState().config,
      notes: ['输入为空或格式不合法'],
      errors: ['输入为空'],
    };
  }

  const def = createDefaultState().config;
  const notes = [];
  const coerce = (val, min, max, name, fallback) => {
    const n = Number(val);
    if (!Number.isFinite(n)) {
      notes.push(`${name} 无效 → ${fallback}`);
      return fallback;
    }
    const iv = Math.trunc(n);
    if (iv < min) {
      notes.push(`${name} ${iv} 超范围 → ${min}`);
      return min;
    }
    if (iv > max) {
      notes.push(`${name} ${iv} 超范围 → ${max}`);
      return max;
    }
    return iv;
  };

  let port = raw.port !== undefined ? Number(raw.port) : def.port;
  if (port === 8099) {
    notes.push('port 8099 → 8100（二代端口，避让）');
    port = 8100;
  } else if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    notes.push(`port ${raw.port} 不合法 → 8100`);
    port = 8100;
  }

  if (raw.control_port !== undefined) {
    notes.push(`已忽略二代 control_port=${raw.control_port}（Web 版使用 TVRC_PORT）`);
  }

  const wizardCompleted =
    typeof raw.wizard_completed === 'boolean'
      ? raw.wizard_completed
      : typeof raw.setup_seen === 'boolean'
        ? raw.setup_seen
        : def.wizard_completed;

  const rooms = Array.isArray(raw.rooms)
    ? [...new Set(raw.rooms.map(Number).filter((r) => Number.isInteger(r) && r > 0))]
    : [];

  const out = {
    ...def,
    source: raw.source === 'list' || raw.source === 'live' ? raw.source : def.source,
    rooms,
    list_mid: raw.list_mid !== undefined && raw.list_mid !== null ? Number(raw.list_mid) || null : def.list_mid,
    list_id: raw.list_id !== undefined && raw.list_id !== null ? Number(raw.list_id) || null : def.list_id,
    pick_count: coerce(raw.pick_count ?? def.pick_count, 1, 50, 'pick_count', def.pick_count),
    switch_seconds: coerce(raw.switch_seconds ?? def.switch_seconds, 30, 86400, 'switch_seconds', def.switch_seconds),
    status_seconds: coerce(raw.status_seconds ?? def.status_seconds, 3, 600, 'status_seconds', def.status_seconds),
    port,
    tv: String(raw.tv || '').trim(),
    public_host: String(raw.public_host || '').trim(),
    mpv_pkg: String(raw.mpv_pkg || def.mpv_pkg).trim() || def.mpv_pkg,
    mpv_activity: String(raw.mpv_activity || def.mpv_activity).trim() || def.mpv_activity,
    wizard_completed: wizardCompleted,
    idle_timeout_minutes: coerce(
      raw.idle_timeout_minutes ?? def.idle_timeout_minutes,
      0,
      1440,
      'idle_timeout_minutes',
      def.idle_timeout_minutes
    ),
    live_qn: LIVE_QN_CHOICES.some((c) => c.value === Number(raw.live_qn))
      ? Number(raw.live_qn)
      : def.live_qn,
    control_mode: raw.control_mode === 'demo' ? 'demo' : 'adb',
  };

  if (!out.tv) notes.push('tv 地址为空，需在设置中补充');
  if (out.source === 'live' && out.rooms.length === 0) notes.push('rooms 为空，需补充直播间或导入内容库');
  const errors = validateConfig(out);
  if (errors.length > 0) notes.push(`迁移后仍有待补项：${errors.join('；')}`);
  return { ok: errors.length === 0, config: out, notes, errors };
}

export function validateConfig(cfg) {
  const errors = [];
  const validQns = new Set(LIVE_QN_CHOICES.map((c) => c.value));
  const switchSec = Number(cfg.switch_seconds);
  const statusSec = Number(cfg.status_seconds);
  const pickCount = Number(cfg.pick_count);
  const idleMin = Number(cfg.idle_timeout_minutes);
  const port = Number(cfg.port);
  const qn = Number(cfg.live_qn);

  if (!Number.isInteger(switchSec) || switchSec < 30 || switchSec > 86400) {
    errors.push('换台间隔必须在 30 ~ 86400 秒之间');
  }
  if (!Number.isInteger(statusSec) || statusSec < 3 || statusSec > 600) {
    errors.push('状态探测/监控间隔必须在 3 ~ 600 秒之间');
  }
  if (!Number.isInteger(pickCount) || pickCount < 1 || pickCount > 50) {
    errors.push('单次抽取条数必须在 1 ~ 50 之间');
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 8099) {
    errors.push('媒体代理端口需为 1024 ~ 65535，且避开二代端口 8099');
  }
  if (!Number.isInteger(idleMin) || idleMin < 0 || idleMin > 1440) {
    errors.push('空闲自动停止必须在 0 ~ 1440 分钟之间（0 表示关闭）');
  }
  if (!validQns.has(qn)) {
    errors.push('直播画质 qn 仅支持 80 / 150 / 250 / 400 / 10000');
  }
  if (cfg.tv) {
    const rawTv = String(cfg.tv).trim();
    const { host, port: tvPort } = parseHostPort(rawTv, 5555);
    const colonIdx = rawTv.lastIndexOf(':');
    const portSuffix = colonIdx > 0 && colonIdx < rawTv.length - 1 ? rawTv.slice(colonIdx + 1).trim() : '';
    const badPortSuffix = portSuffix !== '' && (!/^\d+$/.test(portSuffix) || Number(portSuffix) < 1 || Number(portSuffix) > 65535);
    const validHost = /^[A-Za-z0-9.-]+$/.test(host) && !host.startsWith('.') && !host.endsWith('.');
    if (!host || !validHost || badPortSuffix || tvPort < 1 || tvPort > 65535) {
      errors.push('电视地址格式不合法，应为 IP 或 IP:端口（如 192.168.1.50:5555）');
    }
  }
  if (cfg.control_mode && !['adb', 'demo'].includes(cfg.control_mode)) {
    errors.push('控制模式仅支持 adb 或 demo');
  }
  return errors;
}

export function parseHostPort(raw, defaultPort = 5555) {
  const t = String(raw || '').trim();
  if (!t) return { host: '', port: defaultPort };
  const idx = t.lastIndexOf(':');
  if (idx <= 0 || idx === t.length - 1) return { host: t, port: defaultPort };
  const host = t.slice(0, idx).trim();
  const port = Number(t.slice(idx + 1).trim());
  if (!Number.isInteger(port)) return { host, port: defaultPort };
  return { host, port };
}

export function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return { salt, hash };
}

export function verifyPin(pin, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  const actual = crypto.scryptSync(String(pin), salt, 32);
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export class StateStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.statePath = path.join(dataDir, 'state.json');
    fs.mkdirSync(dataDir, { recursive: true });
    this.state = this._load();
  }

  _load() {
    if (!fs.existsSync(this.statePath)) {
      const initial = createDefaultState();
      this._persist(initial);
      return initial;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      const def = createDefaultState();
      const cfg = { ...def.config, ...(raw.config || {}) };
      if (!Array.isArray(cfg.idle_content_ids)) {
        cfg.idle_content_ids = cfg.idle_content_id ? [String(cfg.idle_content_id).trim()].filter(Boolean) : [];
      } else {
        cfg.idle_content_ids = [...new Set(cfg.idle_content_ids.map((x) => String(x || '').trim()).filter(Boolean))];
      }
      return {
        ...def,
        ...raw,
        config: cfg,
        auth: { ...def.auth, ...(raw.auth || {}) },
        library: Array.isArray(raw.library) ? raw.library : def.library,
        schedules: Array.isArray(raw.schedules) ? raw.schedules : [],
        monitors: Array.isArray(raw.monitors) ? raw.monitors : [],
        records: Array.isArray(raw.records) ? raw.records : [],
        traces: Array.isArray(raw.traces) ? raw.traces : [],
        tvLocalMedia: Array.isArray(raw.tvLocalMedia) ? raw.tvLocalMedia : [],
        resumeMap: raw.resumeMap && typeof raw.resumeMap === 'object' ? raw.resumeMap : {},
        savedPlayback:
          raw.savedPlayback && typeof raw.savedPlayback === 'object'
            ? { ...def.savedPlayback, ...raw.savedPlayback }
            : def.savedPlayback,
      };
    } catch {
      const backupPath = `${this.statePath}.corrupt-${Date.now()}`;
      try {
        fs.copyFileSync(this.statePath, backupPath);
      } catch {
        // ignore
      }
      const initial = createDefaultState();
      this._persist(initial);
      return initial;
    }
  }

  _persist(data = this.state) {
    const tmp = `${this.statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, this.statePath);
  }

  save() {
    this._persist(this.state);
  }

  addRecord(kind, text) {
    const entry = {
      at: Date.now(),
      kind: String(kind || 'info'),
      text: redactStreamUrl(String(text || '')),
    };
    this.state.records.unshift(entry);
    if (this.state.records.length > 200) this.state.records.length = 200;
    this.save();
    return entry;
  }

  addTrace({ area, action, status = 'INFO', summary, details = '', elapsedMs = null }) {
    const entry = {
      at: Date.now(),
      area: String(area || 'sys'),
      action: String(action || ''),
      status,
      summary: redactStreamUrl(String(summary || '')),
      details: redactStreamUrl(String(details || '')),
      elapsedMs: typeof elapsedMs === 'number' ? Math.round(elapsedMs) : null,
    };
    this.state.traces.unshift(entry);
    if (this.state.traces.length > 300) this.state.traces.length = 300;
    this.save();
    return entry;
  }

  upsertLibraryItem(item) {
    const idx = this.state.library.findIndex((it) => it.id === item.id);
    if (idx >= 0) {
      const prev = this.state.library[idx];
      this.state.library[idx] = {
        ...prev,
        ...item,
        addedAt: prev.addedAt || item.addedAt || Date.now(),
        favorite: typeof item.favorite === 'boolean' ? item.favorite : prev.favorite,
        lastPlayedAt: prev.lastPlayedAt || item.lastPlayedAt || 0,
      };
      this.save();
      return { item: this.state.library[idx], updated: true };
    }
    const created = {
      ...item,
      addedAt: item.addedAt || Date.now(),
      lastPlayedAt: item.lastPlayedAt || 0,
      favorite: Boolean(item.favorite),
    };
    this.state.library.unshift(created);
    this.save();
    return { item: created, updated: false };
  }

  getPublicState(playbackSnapshot, relayStats, roomLiveCache) {
    const cfg = { ...this.state.config };
    // Keep SSE/state snapshots lightweight even when library holds 2000+ episode channels.
    // Full episodes list is fetched on demand via GET /api/library/:id.
    const slimLibrary = this.state.library.map((item) => {
      const liveStatus =
        item.kind === 'LIVE' && item.roomId && roomLiveCache?.[item.roomId]
          ? roomLiveCache[item.roomId]
          : null;
      const epLen = Array.isArray(item.episodes) ? item.episodes.length : 0;
      const bvLen = Array.isArray(item.bvids) ? item.bvids.length : 0;
      const episodeCount = Math.max(epLen, bvLen);
      const { episodes: _eps, bvids: _bvs, ...rest } = item;
      return {
        ...rest,
        cover: item.cover || liveStatus?.cover || '',
        episodeCount,
        episodes: epLen <= 10 ? (item.episodes || []) : [],
        isWebPage: isWebPageItem(item),
        isCollection: item.kind === 'SERIES' || episodeCount > 1,
        liveStatus,
      };
    });

    const fullQueue = Array.isArray(playbackSnapshot?.queue) ? playbackSnapshot.queue : [];
    const queueTotal = fullQueue.length;
    const queueIndex = Number(playbackSnapshot?.index || 0);
    const MAX_QUEUE_SNAPSHOT = 60;
    let queueWindow = fullQueue;
    let queueWindowStart = 0;
    if (queueTotal > MAX_QUEUE_SNAPSHOT) {
      queueWindowStart = Math.max(0, Math.min(queueIndex - 15, queueTotal - MAX_QUEUE_SNAPSHOT));
      queueWindow = fullQueue.slice(queueWindowStart, queueWindowStart + MAX_QUEUE_SNAPSHOT);
    }

    return {
      meta: {
        version: APP_VERSION,
        buildId: BUILD_ID,
        localIp: getLocalIpv4(),
        serverTime: Date.now(),
      },
      auth: {
        enabled: Boolean(this.state.auth?.enabled),
      },
      config: cfg,
      library: slimLibrary,
      schedules: this.state.schedules,
      monitors: this.state.monitors,
      records: this.state.records.slice(0, 80),
      traces: this.state.traces.slice(0, 120),
      resumeMap: this.state.resumeMap || {},
      playback: {
        ...playbackSnapshot,
        queue: queueWindow,
        queueTotal,
        queueWindowStart,
      },
      relay: relayStats,
      errorCatalog: ERROR_CATALOG,
      liveQnChoices: LIVE_QN_CHOICES,
    };
  }

  buildDiagnosticsText(playbackSnapshot, relayStats, selfTestItems = []) {
    const lines = [];
    const cfg = this.state.config;
    lines.push('=== TVStationRemote (Web) 诊断包 ===');
    lines.push(`导出时间: ${new Date().toISOString()}`);
    lines.push(`应用版本: ${APP_VERSION}`);
    lines.push(`构建标识: ${BUILD_ID}`);
    lines.push(`本机局域网地址: ${getLocalIpv4()}`);
    lines.push(`运行模式: ${cfg.control_mode === 'adb' ? '实机 ADB 模式' : '演示/无电视模式'}`);
    lines.push(`电视目标: ${cfg.tv ? cfg.tv.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)/, '$1.$2.*.$4') : '未配置'}`);
    lines.push(`媒体代理端口: ${cfg.port}`);
    lines.push(`直播画质 qn: ${cfg.live_qn}`);
    lines.push(`换台间隔: ${cfg.switch_seconds}s | 探测间隔: ${cfg.status_seconds}s`);
    lines.push(`当前状态: ${playbackSnapshot.state} | 当前条目: ${playbackSnapshot.current?.title || '无'}`);
    lines.push(
      `中继统计: 请求 ${relayStats.totalRequests} 次 | 活跃 ${relayStats.activeStreams} 条 | 累计 ${(relayStats.totalBytes / 1024 / 1024).toFixed(2)} MB`
    );
    lines.push(
      `数据规模: 内容库 ${this.state.library.length} | 节目单 ${this.state.schedules.length} | 监控 ${this.state.monitors.length}`
    );
    if (selfTestItems.length > 0) {
      lines.push('');
      lines.push('--- 最近一次自检 ---');
      for (const it of selfTestItems) {
        lines.push(`[${it.ok ? 'OK' : it.required ? 'FAIL' : 'WARN'}] ${it.name}: ${it.detail}`);
      }
    }
    lines.push('');
    lines.push('--- 最近诊断轨迹 ---');
    for (const t of this.state.traces.slice(0, 60)) {
      const ts = new Date(t.at).toISOString();
      const ms = t.elapsedMs !== null ? ` (${t.elapsedMs}ms)` : '';
      lines.push(`${ts} [${t.area}/${t.action}] ${t.status}${ms} ${t.summary}${t.details ? ` | ${t.details}` : ''}`);
    }
    lines.push('');
    lines.push('--- 最近运行记录 ---');
    for (const r of this.state.records.slice(0, 60)) {
      lines.push(`${new Date(r.at).toISOString()} [${r.kind}] ${r.text}`);
    }
    return lines.join('\n');
  }
}
