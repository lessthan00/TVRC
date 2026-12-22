const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const TAB_TITLES = {
  playing: '正在播放',
  library: '内容库',
  schedule: '节目单',
  monitor: '监控',
};

const TRIGGER_LABELS = {
  manual: '手动播放',
  schedule: '节目单定时',
  monitor: '开播抢播',
  retry: '手动重试',
  scheduled: '自动切台',
  'video-end': '播完自动连播',
  fallback: '空闲轮播',
  'random-favorite': '随机收藏',
};

const WEEKDAY_NAMES = ['一', '二', '三', '四', '五', '六', '日'];

const ui = {
  tab: 'library',
  filter: '全部',
  search: '',
  scheduleSearch: '',
  scheduleFilter: '全部',
  dirSearch: new Map(),
  dirLimit: new Map(),
  expanded: new Set(),
  episodesCache: new Map(),
  state: null,
  es: null,
  configDirty: false,
  autoPrompted: false,
  selectedDays: new Set(),
  selectedSchItems: [],
  schPickerSearch: '',
  selectedPlItems: [],
  plPickerSearch: '',
  selectedIdleItems: [],
  idleSearch: '',
  idleDirty: false,
  tvFilter: 'all',
  tvFilterQuery: '',
  tvScanRunning: false,
  lastTvScan: null,
  stageMode: 'cover', // 'cover' | 'screen'
  autoScreenTimer: null,
  stageScreenBlobUrl: '',
  modalScreenBlobUrl: '',
  lastStageScreenAt: 0,
};

function esc(s = '') {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtDuration(ms = 0) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

function fmtCountdown(targetMs) {
  const sec = Math.max(0, Math.floor((targetMs - Date.now()) / 1000));
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}

function fmtOnline(n) {
  if (!n) return '';
  return n >= 10000 ? `${(n / 10000).toFixed(1)}万` : String(n);
}

function fmtBytes(b = 0) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(2)} MB`;
}

function fmtAgo(ms) {
  if (!ms) return '尚未探测';
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 5) return '刚刚';
  if (sec < 60) return `${sec} 秒前`;
  return `${Math.floor(sec / 60)} 分钟前`;
}

function resumeKeyOf(item) {
  if (!item) return '';
  return `${item.bvid || item.id}:${item.cid || 0}`;
}

function buildRelayUrl(cur) {
  if (!cur) return '';
  if (cur.sourceUrl?.startsWith('file://')) return cur.sourceUrl;
  const host = ui.state?.config?.public_host || ui.state?.meta?.localIp || location.hostname;
  const port = ui.state?.config?.port || 8100;
  if (cur.roomId) return `http://${host}:${port}/live?room=${cur.roomId}`;
  if (cur.bvid) return `http://${host}:${port}/video?bvid=${cur.bvid}${cur.cid ? `&cid=${cur.cid}` : ''}`;
  return cur.sourceUrl || '';
}

function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toastStack').appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制', 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('已复制', 'ok');
  }
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.authRequired) {
    showAuthGate();
    throw new Error('需要口令');
  }
  if (!res.ok) {
    const err = new Error(data.error || data.detail || (Array.isArray(data.errors) ? data.errors.join('；') : `请求失败 (${res.status})`));
    err.data = data;
    throw err;
  }
  return data;
}

function showAuthGate() {
  $('#authGate').classList.remove('hidden');
  setTimeout(() => $('#authPinInput')?.focus(), 50);
}

function hideAuthGate() {
  $('#authGate').classList.add('hidden');
  $('#authError').textContent = '';
  $('#authPinInput').value = '';
}

function renderDouyinCookieStatus(meta) {
  const badge = $('#dyCookieBadge');
  const msg = $('#dyCookieMsg');
  const clearBtn = $('#btnClearDyCookie');
  if (!badge || !msg) return;
  if (meta?.configured) {
    badge.textContent = meta.hasSessionKey ? `已配置 · ${meta.cookieCount} 项` : `游客态 · ${meta.cookieCount} 项`;
    badge.className = `badge ${meta.hasSessionKey ? 'badge-ok' : 'badge-warn'}`;
    msg.textContent = meta.message || `已解析 ${meta.cookieCount} 项`;
    clearBtn?.classList.remove('hidden');
  } else {
    badge.textContent = '未配置';
    badge.className = 'badge badge-subtle';
    msg.textContent = meta?.message || '上传 cookie.txt 后可导入抖音主页/视频（支持 Netscape / JSON / cURL / Cookie 头）';
    clearBtn?.classList.add('hidden');
  }
}

async function refreshDouyinCookieStatus() {
  const sec = $('#dyCookieSection');
  const div = $('#dyCookieDivider');
  try {
    const r = await api('/api/douyin/cookie/status');
    sec?.classList.remove('hidden');
    div?.classList.remove('hidden');
    renderDouyinCookieStatus(r);
  } catch (err) {
    // Hide Web-only Douyin Cookie section cleanly on Android App (endpoint returns 404)
    if (err?.status === 404 || String(err?.message || '').includes('404')) {
      sec?.classList.add('hidden');
      div?.classList.add('hidden');
    }
  }
}

function openDeviceModal() {
  if (ui.state && !ui.configDirty) syncConfigForm();
  renderCurrentTvBanner();
  refreshDouyinCookieStatus();
  $('#deviceModal').classList.remove('hidden');
  // Automatically scan LAN whenever Settings opens (zero need to know IP or port 5555!)
  if (!ui.tvScanRunning && (!ui.state?.adb?.authorized || !ui.lastTvScan)) {
    runLanTvScan().catch(() => {});
  }
}

function renderCurrentTvBanner() {
  const s = ui.state;
  const banner = $('#tvCurrentBanner');
  if (!banner || !s) return;
  const tv = s.config?.tv;
  if (!tv) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  const dot = $('#tvCurrentDot');
  dot.className = `tcb-dot ${s.adb?.authorized ? 'ok' : 'warn'}`;
  $('#tvCurrentAddr').textContent = tv;
  $('#tvCurrentDetail').textContent = s.adb?.authorized
    ? '已连接并授权'
    : (s.adb?.detail || '暂未连接，点击右侧重连或从下方重新选择');
}

function renderDiscoverRow(d) {
  const isAdb = d.category === 'adb';
  const isMedia = d.category === 'media';
  const isUnreach = d.category === 'unreachable';
  const title =
    d.name ||
    (d.vendor ? `${d.vendor} 设备` : d.isGateway ? '路由器 / 网关' : d.isRandomMac ? '随机 MAC 设备' : d.ip);
  const addrText = d.address || d.ip;
  const subParts = [`<span class="discover-mono">${esc(addrText)}</span>`];
  if (d.vendor && d.name) subParts.push(`<span>${esc(d.vendor)}</span>`);
  if (d.isRandomMac) subParts.push(`<span>随机MAC</span>`);
  if (d.model && d.model !== d.name) subParts.push(`<span>${esc(d.model)}</span>`);
  if (d.mac) subParts.push(`<span class="discover-mono">${esc(d.mac)}</span>`);
  if (d.latencyMs !== null && d.latencyMs !== undefined && !isUnreach) {
    subParts.push(`<span>${d.latencyMs}ms</span>`);
  }

  const tags = [];
  if (isAdb) {
    tags.push(`<span class="badge badge-ok">${esc(d.source || 'ADB')}</span>`);
    if (!d.isDefaultPort) tags.push(`<span class="badge badge-subtle">非默认端口</span>`);
  } else if (isMedia) {
    tags.push(`<span class="badge badge-accent">疑似电视</span>`);
  } else if (isUnreach) {
    tags.push(`<span class="discover-tag err">${esc(d.unreachableReason || '不可达')}</span>`);
    if (d.isSavedTv) tags.push(`<span class="discover-tag err">已保存</span>`);
  }
  for (const h of (d.hints || []).slice(0, 5)) {
    const cls = /cast|小米电视|airplay|roku/i.test(h) ? 'discover-tag media' : 'discover-tag';
    tags.push(`<span class="${cls}">${esc(h)}</span>`);
  }

  const btnHtml = isAdb
    ? `<button type="button" class="btn btn-sm btn-primary" data-connect-addr="${esc(d.address)}">连接</button>`
    : isUnreach
      ? `<button type="button" class="btn btn-sm btn-ghost" data-fill-ip="${esc(d.address || d.ip)}">填入</button>`
      : `<button type="button" class="btn btn-sm btn-ghost" data-fill-ip="${esc(d.ip)}">填地址</button>`;

  const rowCls = isAdb ? 'adb-ready' : isMedia ? 'is-media' : isUnreach ? 'is-unreachable' : '';
  return `
    <div class="discover-row ${rowCls}">
      <div class="discover-meta">
        <div class="discover-title-line">
          <span class="discover-name">${esc(title)}</span>
        </div>
        <div class="discover-sub">${subParts.join(' · ')}</div>
        ${tags.length ? `<div class="discover-tags">${tags.join('')}</div>` : ''}
      </div>
      ${btnHtml}
    </div>`;
}

function renderTvScanResults() {
  const r = ui.lastTvScan;
  const box = $('#tvScanList');
  const toolbar = $('#tvDiscoverToolbar');
  const title = $('#tvDiscoverTitle');
  if (!r || !box) return;

  const adbList = r.found || [];
  const mediaList = r.mediaDevices || [];
  const otherList = r.otherDevices || [];
  const unreachList = r.unreachableDevices || [];
  const totalReachable = adbList.length + mediaList.length + otherList.length;

  if (toolbar) toolbar.classList.remove('hidden');
  if (title) {
    const secStr = r.elapsedMs ? ` · ${(r.elapsedMs / 1000).toFixed(1)}s` : '';
    title.textContent = adbList.length
      ? `发现 ${adbList.length} 台可连接 · 在线 ${totalReachable} · 不可达 ${unreachList.length}${secStr}`
      : `在线 ${totalReachable} · 不可达 ${unreachList.length}（${r.subnet}）${secStr}`;
  }

  // Update chip labels with counts
  const chipCounts = {
    all: totalReachable + unreachList.length,
    adb: adbList.length,
    media: mediaList.length,
    other: otherList.length,
    unreachable: unreachList.length,
  };
  const chipNames = { all: '全部', adb: '可连接', media: '疑似电视', other: '在线', unreachable: '不可达' };
  $$('#tvFilterChips .chip').forEach((btn) => {
    const k = btn.dataset.tvFilter;
    btn.classList.toggle('active', k === ui.tvFilter);
    btn.textContent = `${chipNames[k]} ${chipCounts[k] ?? 0}`;
  });

  const q = (ui.tvFilterQuery || '').trim().toLowerCase();
  const matches = (d) => {
    if (!q) return true;
    const hay = `${d.ip} ${d.address || ''} ${d.name || ''} ${d.hostname || ''} ${d.vendor || ''} ${d.model || ''} ${d.mac || ''} ${(d.hints || []).join(' ')} ${d.unreachableReason || ''}`.toLowerCase();
    return hay.includes(q);
  };

  const fAdb = (ui.tvFilter === 'all' || ui.tvFilter === 'adb') ? adbList.filter(matches) : [];
  const fMedia = (ui.tvFilter === 'all' || ui.tvFilter === 'media') ? mediaList.filter(matches) : [];
  const fOther = (ui.tvFilter === 'all' || ui.tvFilter === 'other') ? otherList.filter(matches) : [];
  const fUnreach = (ui.tvFilter === 'all' || ui.tvFilter === 'unreachable') ? unreachList.filter(matches) : [];

  const parts = [];
  if (fAdb.length) {
    parts.push(`<div class="discover-group-label">可直连 ADB（${fAdb.length}）</div>`);
    parts.push(fAdb.map(renderDiscoverRow).join(''));
  } else if (ui.tvFilter === 'all' && !q) {
    parts.push(
      `<div class="discover-tip">暂未发现开启调试端口的电视（已检查 mDNS 无线调试与端口 ${(r.scannedPorts || [5555]).join(' / ')}）。请在电视「设置 → 开发者选项」打开「网络调试」或「无线调试」后点「重新扫描」。</div>`
    );
  }
  if (fMedia.length) {
    parts.push(`<div class="discover-group-label">疑似电视 / 投屏设备（${fMedia.length} · 尚未开调试）</div>`);
    parts.push(fMedia.map(renderDiscoverRow).join(''));
  }
  if (fOther.length) {
    parts.push(`<div class="discover-group-label">其他可达设备（${fOther.length}）</div>`);
    parts.push(fOther.map(renderDiscoverRow).join(''));
  }
  if (fUnreach.length) {
    parts.push(`<div class="discover-group-label err">不可达 / 离线地址（${fUnreach.length}）</div>`);
    parts.push(fUnreach.map(renderDiscoverRow).join(''));
  }

  if (!parts.length) {
    parts.push(`<div class="discover-tip">${q ? '无匹配设备' : '当前筛选分组为空'}</div>`);
  }
  box.innerHTML = parts.join('');
}

async function runLanTvScan() {
  if (ui.tvScanRunning) return;
  ui.tvScanRunning = true;
  const box = $('#tvScanList');
  const btn = $('#btnScanTv');
  const title = $('#tvDiscoverTitle');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '扫描中...';
  }
  if (title) title.textContent = '正在扫描局域网设备...';
  if (box) {
    box.innerHTML = '<div class="discover-tip">正在并行探测 mDNS、ADB 多端口、SSDP 电视名称、厂商(OUI)、主机名与连通性...</div>';
  }
  try {
    ui.lastTvScan = await api('/api/tv/scan', { method: 'POST' });
    renderTvScanResults();
  } catch (err) {
    if (title) title.textContent = '局域网自动发现';
    if (box) box.innerHTML = `<div class="discover-tip">扫描失败：${esc(err.message)}</div>`;
  } finally {
    ui.tvScanRunning = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = '重新扫描';
    }
  }
}

async function connectTvAddress(addr) {
  const msg = $('#tvConnMsg');
  msg.classList.remove('hidden', 'ok', 'err');
  msg.textContent = `正在连接 ${addr}...`;
  try {
    const r = await api('/api/tv/connect', {
      method: 'POST',
      body: JSON.stringify({ address: addr, save: true }),
    });
    ui.configDirty = false;
    $('#tvAddrInput').value = addr;
    msg.classList.add('ok');
    msg.textContent = r.detail ? `${r.detail}（已自动保存）` : `已连接 ${addr} 并自动保存`;
    toast(`已连接 ${addr}`, 'ok');
    renderCurrentTvBanner();
  } catch (err) {
    msg.classList.add('err');
    msg.textContent = err.message;
  }
}

function closeDeviceModal() {
  $('#deviceModal').classList.add('hidden');
}

function closeAllModals() {
  for (const id of ['deviceModal', 'scheduleModal', 'monitorModal', 'localMediaModal', 'screenModal', 'playlistModal']) {
    document.getElementById(id)?.classList.add('hidden');
  }
}

function setTab(tab) {
  if (!TAB_TITLES[tab]) tab = 'library';
  ui.tab = tab;
  if (location.hash !== `#${tab}`) {
    history.replaceState(null, '', `#${tab}`);
  }
  $('#pageTitle').textContent = TAB_TITLES[tab];
  $$('.tab-panel').forEach((el) => el.classList.toggle('active', el.id === `tab-${tab}`));
  $$('#sidebarNav .nav-item, #bottomNav .bnav-item').forEach((el) =>
    el.classList.toggle('active', el.dataset.tab === tab)
  );
  if (tab === 'playing' && ui.stageMode === 'screen') {
    refreshStageScreenshot().catch(() => {});
  }
  if (tab !== 'playing' && ui.autoScreenTimer) {
    stopAutoStageScreen();
  }
  renderNowPlaying();
}

function stopAutoStageScreen() {
  if (ui.autoScreenTimer) {
    clearInterval(ui.autoScreenTimer);
    ui.autoScreenTimer = null;
  }
  $('#btnStageAutoScreen')?.classList.remove('active');
}

async function refreshStageScreenshot() {
  const hint = $('#npScreenHint');
  const img = $('#npScreenImg');
  if (!ui.state?.config?.tv || ui.state?.config?.control_mode === 'demo') {
    img.classList.add('hidden');
    hint.classList.remove('hidden');
    hint.textContent = ui.state?.config?.control_mode === 'demo' ? '当前为演示模拟模式，无法抓取实机电视画面' : '尚未连接电视，请先在左下角「设置」填入电视地址';
    return;
  }
  hint.classList.remove('hidden');
  hint.textContent = '抓取电视画面中...';
  try {
    const res = await fetch(`/api/tv/screenshot?t=${Date.now()}`, { credentials: 'same-origin' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || '抓图失败');
    }
    const blob = await res.blob();
    if (ui.stageScreenBlobUrl) URL.revokeObjectURL(ui.stageScreenBlobUrl);
    ui.stageScreenBlobUrl = URL.createObjectURL(blob);
    img.src = ui.stageScreenBlobUrl;
    img.classList.remove('hidden');
    $('#npCoverImg').classList.add('hidden');
    $('#npStagePlaceholder').classList.add('hidden');
    ui.lastStageScreenAt = Date.now();
    hint.textContent = `电视画面 · 抓取于 ${fmtTime(ui.lastStageScreenAt)}`;
  } catch (err) {
    img.classList.add('hidden');
    hint.textContent = `抓图失败：${err.message}`;
  }
}

function setStageMode(mode) {
  ui.stageMode = mode;
  $('#btnStageCover').classList.toggle('active', mode === 'cover');
  $('#btnStageScreen').classList.toggle('active', mode === 'screen');
  $('#btnStageRefreshScreen').classList.toggle('hidden', mode !== 'screen');
  $('#btnStageAutoScreen').classList.toggle('hidden', mode !== 'screen');
  if (mode === 'screen') {
    refreshStageScreenshot().catch(() => {});
  } else {
    stopAutoStageScreen();
    $('#npScreenImg').classList.add('hidden');
    $('#npScreenHint').classList.add('hidden');
    renderNowPlayingPage();
  }
}

function renderAll() {
  const s = ui.state;
  if (!s) return;

  const dot = $('#settingsDot');
  if (dot) {
    if (s.config.control_mode === 'demo') {
      dot.className = 'settings-dot warn';
      dot.title = '演示模式';
    } else if (s.adb?.authorized) {
      dot.className = 'settings-dot ok';
      dot.title = s.adb.target || '已连接电视';
    } else if (s.config.tv) {
      dot.className = 'settings-dot warn';
      dot.title = '电视未就绪';
    } else {
      dot.className = 'settings-dot';
      dot.title = '未连接电视';
    }
  }

  // Auto-popup device modal once on initial load when TV is unconfigured (and not in demo mode)
  if (!ui.autoPrompted && !s.config.tv && s.config.control_mode !== 'demo') {
    ui.autoPrompted = true;
    openDeviceModal();
  }

  $('#btnLogout').classList.toggle('hidden', !s.auth?.enabled);
  $('#pinStatusBadge').textContent = s.auth?.enabled ? '已开启' : '未开启';
  $('#pinStatusBadge').className = `badge ${s.auth?.enabled ? 'badge-ok' : 'badge-subtle'}`;
  $('#diagBuildMeta').textContent = `${s.meta.buildId} · ${s.meta.localIp}:${s.config.port}`;

  renderNowPlaying();
  renderLibrary();
  renderSchedules();
  renderMonitors();
  renderRelay();
  renderDiagnostics();
  renderCurrentTvBanner();
  syncContinuousForm();
  if (!ui.configDirty) syncConfigForm();
}

function renderNowPlaying() {
  const pb = ui.state?.playback;
  if (!pb) return;
  const isIdle = pb.state === 'IDLE';
  const isPlaying = pb.state === 'PLAYING';
  const isError = pb.state === 'ERROR';
  const isStarting = pb.state === 'STARTING' || pb.state === 'SWITCHING';
  const stateCls = isPlaying ? 'playing' : isError ? 'error' : isStarting ? 'starting' : 'idle';
  const stateLabel = isPlaying ? '播放中' : isError ? '异常' : isStarting ? (pb.state === 'SWITCHING' ? '切台中' : '启动中') : '空闲';

  // Desktop sidebar state (under TVRC brand)
  const spState = $('#sidebarPbState');
  if (spState) spState.className = `nav-state ${stateCls}`;
  const spText = $('#sidebarPbText');
  if (spText) spText.textContent = stateLabel;
  $('#navPlayingDot')?.classList.toggle('hidden', !isPlaying);

  // Mobile header inline state (next to TVRC brand)
  const mState = $('#mobilePbState');
  if (mState) mState.className = `mobile-state ${stateCls}`;
  const mText = $('#mobilePbText');
  if (mText) mText.textContent = stateLabel;

  // Hide compact sidebar/mobile bars when idle OR when user is already on the dedicated Now Playing page
  const hideMini = isIdle || ui.tab === 'playing';
  const sp = $('#sidebarPlayer');
  if (sp) {
    sp.classList.toggle('hidden', hideMini);
    sp.classList.remove('playing', 'error');
    if (isPlaying) sp.classList.add('playing');
    if (isError) sp.classList.add('error');
  }
  const mp = $('#mobilePlayer');
  if (mp) mp.classList.toggle('hidden', hideMini);

  const qLen = pb.queue?.length || 0;
  $('#btnPrev')?.classList.toggle('hidden', qLen < 2);
  $('#btnNext')?.classList.toggle('hidden', qLen < 2);
  $('#btnStop')?.classList.toggle('hidden', isIdle);
  $('#btnRetry')?.classList.toggle('hidden', !isError);
  $('#mpBtnStop')?.classList.toggle('hidden', isIdle);
  $('#mpBtnRetry')?.classList.toggle('hidden', !isError);

  if (!isIdle) {
    const title = isError && pb.lastError ? pb.lastError.title : pb.current?.title || '';
    const probeText = ui.state?.tvProbe?.statusText || '';
    const sub = isPlaying
      ? [probeText, qLen > 1 ? `${pb.index + 1}/${qLen} · ${fmtCountdown(pb.nextSwitchAtMs)}` : ''].filter(Boolean).join(' · ')
      : isError && pb.lastError
        ? (pb.lastError.detail || '')
        : stateLabel;

    if ($('#spTitle')) $('#spTitle').textContent = title;
    if ($('#spSub')) $('#spSub').textContent = sub;
    if ($('#mpTitle')) $('#mpTitle').textContent = title;
    if ($('#mpSub')) $('#mpSub').textContent = sub;
  }

  renderNowPlayingPage();
}

function renderNowPlayingPage() {
  const s = ui.state;
  const pb = s?.playback;
  if (!s || !pb) return;

  const isIdle = pb.state === 'IDLE';
  const isPlaying = pb.state === 'PLAYING';
  const isError = pb.state === 'ERROR';
  const isStarting = pb.state === 'STARTING' || pb.state === 'SWITCHING';
  const cur = pb.current;
  const probe = s.tvProbe || {};
  const qLen = pb.queue?.length || 0;
  const isDemoMode = s.config.control_mode === 'demo';
  const isUnconfigured = !s.config.tv && !isDemoMode;
  const isDemo = isDemoMode || isUnconfigured;

  // Status pill on stage
  const pill = $('#npStatusPill');
  let pillCls = 'idle';
  let pillText = '空闲';
  if (isPlaying) {
    pillCls = 'playing';
    pillText = probe.statusText || (isDemo ? '演示播放中' : '播放中');
  } else if (isError) {
    pillCls = 'error';
    pillText = '播放异常';
  } else if (isStarting) {
    pillCls = 'starting';
    pillText = pb.state === 'SWITCHING' ? '切台中' : '启动中';
  } else if (probe.foregroundPkg && probe.mpvInForeground) {
    pillCls = 'playing';
    pillText = `mpv 在前台`;
  }
  pill.className = `badge np-status-pill ${pillCls}`;
  $('#npStatusPillText').textContent = pillText;

  // Cover / Placeholder on stage (when not viewing TV screenshot)
  if (ui.stageMode !== 'screen') {
    const coverSrc = cur?.cover ? `/api/proxy/cover?url=${encodeURIComponent(cur.cover)}` : '';
    const coverImg = $('#npCoverImg');
    const ph = $('#npStagePlaceholder');
    if (!isIdle && coverSrc) {
      if (coverImg.getAttribute('src') !== coverSrc) coverImg.src = coverSrc;
      coverImg.classList.remove('hidden');
      ph.classList.add('hidden');
    } else {
      coverImg.classList.add('hidden');
      ph.classList.remove('hidden');
      $('#npPlaceholderText').textContent = isIdle
        ? (probe.foregroundPkg ? `电视当前前台：${probe.foregroundPkg}` : '当前电视空闲')
        : (cur?.title || '正在准备画面');
    }
  }

  // Title & subtitle
  if (isIdle) {
    $('#npHeroTitle').textContent = '未在播放';
    $('#npHeroSub').textContent = isDemoMode
      ? '当前为演示模式；可在「设置」填写电视地址切换实机控制'
      : isUnconfigured
        ? '尚未配置电视地址；请先在「设置」中填写电视 IP 连接实机'
        : (probe.foregroundPkg ? `TVRC 未在播放 · 电视前台应用：${probe.foregroundPkg}` : '从内容库选择内容开始播放，或点下方快速开始');
    $('#npSourceLink').classList.add('hidden');
  } else {
    $('#npHeroTitle').textContent = cur?.title || (isError ? pb.lastError?.title || '播放出错' : '');
    const kindLabel = cur?.kind === 'LIVE' ? '直播' : cur?.sourceUrl?.startsWith('file://') ? '电视本地' : '视频';
    const trigLabel = TRIGGER_LABELS[pb.lastTrigger] || '';
    const extraParts = [
      kindLabel,
      trigLabel,
      cur?.roomId ? `房间 ${cur.roomId}` : '',
      cur?.bvid || '',
      isDemo ? '演示模拟' : '',
    ].filter(Boolean);
    $('#npHeroSub').textContent = extraParts.join(' · ');
    const link = $('#npSourceLink');
    if (cur?.sourceUrl && /^https?:\/\//.test(cur.sourceUrl)) {
      link.href = cur.sourceUrl;
      link.classList.remove('hidden');
    } else {
      link.classList.add('hidden');
    }
  }

  // Video progress bar (from live MediaSession or saved resumeMap)
  const progWrap = $('#npProgressWrap');
  const savedResume = cur && cur.kind === 'VIDEO' ? s.resumeMap?.[resumeKeyOf(cur)] : null;
  const posMs = probe.session?.positionMs ?? savedResume?.positionMs ?? 0;
  const durMs = probe.session?.durationMs || savedResume?.durationMs || cur?.durationMs || 0;
  if (!isIdle && cur?.kind === 'VIDEO' && (posMs > 0 || durMs > 0)) {
    progWrap.classList.remove('hidden');
    const pct = durMs > 0 ? Math.min(100, Math.max(0, (posMs / durMs) * 100)) : 0;
    $('#npProgressFill').style.width = `${pct}%`;
    $('#npProgressText').textContent = durMs > 0 ? `${fmtDuration(posMs)} / ${fmtDuration(durMs)}` : `已播放 ${fmtDuration(posMs)}`;
    $('#btnRestartFromZero').classList.toggle('hidden', !(savedResume?.positionMs > 5000 || posMs > 5000));
  } else {
    progWrap.classList.add('hidden');
  }

  // Error box
  const errBox = $('#npErrorBox');
  if (isError && pb.lastError) {
    errBox.classList.remove('hidden');
    $('#npErrorTitle').textContent = `${pb.lastError.code || ''} ${pb.lastError.title || '播放异常'}`.trim();
    $('#npErrorDetail').textContent = pb.lastError.detail || pb.lastError.cause || '';
    $('#npErrorAction').textContent = pb.lastError.action ? `建议：${pb.lastError.action}` : '';
  } else {
    errBox.classList.add('hidden');
  }

  // Primary controls
  $('#npBtnPrev').classList.toggle('hidden', isIdle || qLen < 2);
  $('#npBtnStop').classList.toggle('hidden', isIdle);
  $('#npBtnRetry').classList.toggle('hidden', !isError && !cur);
  $('#npBtnNext').classList.toggle('hidden', isIdle || qLen < 2);
  const repBtn = $('#npBtnRepeat');
  repBtn.classList.toggle('hidden', isIdle || qLen < 1);
  repBtn.textContent = pb.repeat ? '循环：开' : '循环：关';
  repBtn.classList.toggle('active-toggle', Boolean(pb.repeat));
  $('#npBtnCopyRelay').classList.toggle('hidden', isIdle || !cur);

  $('#npBtnRandomFav').classList.toggle('hidden', !isIdle);
  $('#npBtnStartPlaylist').classList.toggle('hidden', !isIdle);
  $('#npBtnGoLibrary').classList.toggle('hidden', !isIdle);

  $('#npRemoteMode').textContent = isDemoMode
    ? '演示模拟'
    : isUnconfigured
      ? '未配置电视'
      : (s.adb?.authorized ? `已连 ${s.adb.target}` : '未连接电视');

  // Real TV Probe card
  $('#npProbeAge').textContent = probe.at ? fmtAgo(probe.at) : '尚未探测';
  const adbEl = $('#npProbeAdb');
  if (isDemoMode) {
    adbEl.textContent = '演示模式';
    adbEl.className = 'probe-val warn';
  } else if (isUnconfigured) {
    adbEl.textContent = '未配置';
    adbEl.className = 'probe-val warn';
  } else if (s.adb?.authorized) {
    adbEl.textContent = '已授权';
    adbEl.className = 'probe-val ok';
  } else {
    adbEl.textContent = s.adb?.connected ? '待授权' : '未连接';
    adbEl.className = 'probe-val err';
  }

  const aliveEl = $('#npProbeAlive');
  if (probe.mpvAlive === true) {
    aliveEl.textContent = '运行中';
    aliveEl.className = 'probe-val ok';
  } else if (probe.mpvAlive === false) {
    aliveEl.textContent = '已退出';
    aliveEl.className = `probe-val ${isPlaying ? 'err' : ''}`;
  } else {
    aliveEl.textContent = '—';
    aliveEl.className = 'probe-val';
  }

  const fgEl = $('#npProbeFg');
  if (probe.foregroundPkg) {
    fgEl.textContent = probe.mpvInForeground ? 'mpv（前台）' : probe.foregroundPkg;
    fgEl.className = `probe-val ${probe.mpvInForeground ? 'ok' : isPlaying ? 'warn' : ''}`;
  } else {
    fgEl.textContent = '—';
    fgEl.className = 'probe-val';
  }

  const sessEl = $('#npProbeSession');
  if (probe.session) {
    sessEl.textContent = probe.session.stateLabel || '已上报';
    sessEl.className = `probe-val ${probe.session.playing ? 'ok' : probe.session.state === 6 ? 'warn' : ''}`;
  } else {
    sessEl.textContent = probe.at ? '无会话' : '—';
    sessEl.className = 'probe-val';
  }

  const extraLines = [];
  if (probe.session?.title) extraLines.push(`电视上报标题：${probe.session.title}`);
  if (s.relay) {
    extraLines.push(`中继拉流：活跃 ${s.relay.activeStreams} · 累计 ${fmtBytes(s.relay.totalBytes)}`);
  }
  if (cur?.kind === 'LIVE' && pb.livePreflight && Number(pb.livePreflight.roomId) === Number(cur.roomId)) {
    const pf = pb.livePreflight;
    extraLines.push(`FLV 预检：通过 (${pf.qn}p · ${pf.codec} · ${pf.elapsedMs}ms)`);
  }
  $('#npProbeExtra').innerHTML = extraLines.map((l) => `<div>${esc(l)}</div>`).join('');

  // Queue / Quick Pick card
  const qEl = $('#npQueueList');
  const totalQ = Number(pb.queueTotal || qLen);
  const qStart = Number(pb.queueWindowStart || 0);
  if (!isIdle && qLen > 0) {
    $('#npQueueTitle').textContent = `播放队列 (${totalQ})`;
    $('#npQueueMeta').textContent =
      totalQ > 1 && isPlaying && pb.nextSwitchAtMs > 0 ? `下次切换 ${fmtCountdown(pb.nextSwitchAtMs)}` : (pb.repeat ? '循环中' : '');
    qEl.innerHTML = pb.queue
      .map((item, idx) => {
        const realIdx = qStart + idx;
        const active = realIdx === pb.index;
        return `<button type="button" class="queue-row ${active ? 'active' : ''}" data-q-idx="${realIdx}">
          <span class="queue-idx">${active ? '▶' : realIdx + 1}</span>
          <span class="queue-name">${esc(item.title)}</span>
          <span class="muted" style="font-size:11px">${item.kind === 'LIVE' ? '直播' : '视频'}</span>
        </button>`;
      })
      .join('');
    if (totalQ > pb.queue.length) {
      qEl.innerHTML += `<div class="muted" style="font-size:11px;padding:6px 8px;text-align:center">已仅加载当前附近 ${pb.queue.length} / ${totalQ} 项</div>`;
    }
  } else {
    const quickItems = (s.library || []).filter((i) => !i.isWebPage).slice(0, 6);
    $('#npQueueTitle').textContent = '快速开播';
    $('#npQueueMeta').textContent = quickItems.length ? `${quickItems.length} 项` : '';
    qEl.innerHTML = quickItems.length
      ? quickItems
          .map(
            (item) => `<button type="button" class="queue-row" data-quick-id="${esc(item.id)}">
            <span class="queue-idx">${item.kind === 'LIVE' ? '●' : '▸'}</span>
            <span class="queue-name">${esc(item.title)}</span>
            <span class="muted" style="font-size:11px">${item.kind === 'LIVE' && item.liveStatus?.live ? '直播中' : item.kind === 'LIVE' ? '直播' : '视频'}</span>
          </button>`
          )
          .join('')
      : '<div class="muted" style="font-size:12px;padding:8px">内容库为空</div>';
  }
}

function renderLibrary() {
  const s = ui.state;
  if (!s) return;
  const items = s.library || [];
  $$('#libraryFilters .chip').forEach((btn) => btn.classList.toggle('active', btn.dataset.filter === ui.filter));

  const q = ui.search.trim().toLowerCase();
  const filtered = items.filter((it) => {
    if (ui.filter === '视频' && (it.kind !== 'VIDEO' || it.isCollection)) return false;
    if (ui.filter === '合集' && !it.isCollection) return false;
    if (ui.filter === '直播' && it.kind !== 'LIVE') return false;
    if (ui.filter === '收藏' && !it.favorite) return false;
    if (!q) return true;
    return `${it.title} ${it.subtitle} ${it.bvid || ''} ${it.roomId || ''}`.toLowerCase().includes(q);
  });

  const grid = $('#libraryGrid');
  if (!filtered.length) {
    grid.innerHTML = `<div class="empty-state">${items.length ? '无匹配内容' : '暂无内容'}</div>`;
    return;
  }

  const currentId = s.playback?.current?.parentId || s.playback?.current?.id;
  const currentEpKey = s.playback?.current?.id || '';
  const activeEl = document.activeElement;
  const focusedDirId = activeEl?.classList?.contains('dir-search') ? activeEl.dataset.dirId : '';
  const focusedDirPos = focusedDirId ? activeEl.selectionStart : null;
  const savedScrolls = new Map();
  grid.querySelectorAll('.episode-drawer[data-drawer-id]').forEach((d) => {
    savedScrolls.set(d.dataset.drawerId, d.scrollTop);
  });

  grid.innerHTML = filtered
    .map((it) => {
      const coverSrc = it.cover ? `/api/proxy/cover?url=${encodeURIComponent(it.cover)}` : '';
      const isCurrent = s.playback?.state === 'PLAYING' && currentId === it.id;
      const liveInfo = it.liveStatus;
      const isExpanded = ui.expanded.has(it.id);
      const resumeInfo = it.kind === 'VIDEO' ? s.resumeMap?.[resumeKeyOf(it)] : null;

      let badges = '';
      if (it.kind === 'LIVE' && liveInfo?.live) {
        badges += `<span class="badge badge-ok"><span class="pulse-dot"></span>直播中 ${fmtOnline(liveInfo.online)}</span>`;
      }
      if (resumeInfo?.positionMs > 5000) {
        badges += `<span class="badge badge-subtle">续播 ${fmtDuration(resumeInfo.positionMs)}</span>`;
      }
      if (it.isWebPage) badges += `<span class="badge badge-warn">网页</span>`;
      if (isCurrent) badges += `<span class="badge badge-accent">播放中</span>`;

      const epCount = Math.max(Number(it.episodeCount || 0), Array.isArray(it.episodes) ? it.episodes.length : 0);
      const cachedEps = ui.episodesCache.get(it.id);
      const displayEps = cachedEps?.length ? cachedEps : (Array.isArray(it.episodes) ? it.episodes : []);
      const dirQ = (ui.dirSearch.get(it.id) || '').trim().toLowerCase();
      const filteredEps = dirQ
        ? displayEps.filter((ep) => `${ep.title || ''} ${ep.subtitle || ''} ${ep.bvid || ''}`.toLowerCase().includes(dirQ))
        : displayEps;
      const dirLim = Number(ui.dirLimit.get(it.id) || 120);
      const shownEps = filteredEps.slice(0, dirLim);
      const hasMoreEps = filteredEps.length > shownEps.length;
      const drawerHtml =
        isExpanded && epCount > 1
          ? displayEps.length
            ? `<div class="episode-drawer" data-drawer-id="${esc(it.id)}">${
                displayEps.length > 5
                  ? `<div class="dir-toolbar"><input type="search" class="dir-search" data-dir-id="${esc(it.id)}" value="${esc(ui.dirSearch.get(it.id) || '')}" placeholder="搜索目录（共 ${displayEps.length} 集）" /></div>`
                  : ''
              }<div class="ep-list">${
                shownEps.length
                  ? shownEps
                      .map((ep, idx) => {
                        const isCurEp =
                          isCurrent &&
                          (currentEpKey === `${it.id}::${ep.id}` ||
                            currentEpKey === `${it.id}::${ep.bvid}:${ep.cid}` ||
                            (ep.bvid && s.playback?.current?.bvid === ep.bvid && (!ep.cid || Number(s.playback?.current?.cid) === Number(ep.cid))));
                        return `
              <div class="ep-row ${isCurEp ? 'is-current-ep' : ''}">
                <span class="ep-title" title="${esc(ep.title)}">${isCurEp ? '▶ ' : ''}${esc(ep.title)}</span>
                <button class="btn btn-sm btn-ghost" data-action="play-ep" data-id="${esc(it.id)}" data-ep="${esc(ep.id)}" type="button">${isCurEp ? '重播' : '播放'}</button>
              </div>`;
                      })
                      .join('')
                  : `<div class="muted" style="font-size:12px;padding:6px">无匹配分集</div>`
              }${
                hasMoreEps
                  ? `<button type="button" class="btn btn-sm btn-ghost dir-more-btn" data-action="dir-more" data-id="${esc(it.id)}">显示更多（${shownEps.length} / ${filteredEps.length}）</button>`
                  : ''
              }</div></div>`
            : `<div class="episode-drawer" data-drawer-id="${esc(it.id)}"><div class="muted" style="font-size:12px;padding:8px">正在加载目录…</div></div>`
          : '';

      return `
        <article class="media-card ${isCurrent ? 'is-current' : ''}">
          <div class="media-top">
            <div class="media-thumb">
              ${
                coverSrc
                  ? `<img src="${coverSrc}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()" />`
                  : `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M10 9.5l5 2.5-5 2.5z"/></svg>`
              }
            </div>
            <div class="media-info">
              <h3 class="media-title" title="${esc(it.title)}">${esc(it.title)}</h3>
              <div class="media-sub">${esc(it.subtitle || '')}</div>
              ${badges ? `<div class="media-badges">${badges}</div>` : ''}
            </div>
          </div>
          <div class="media-actions">
            ${
              it.isWebPage
                ? `<button class="btn btn-sm btn-secondary btn-play" data-action="copy" data-url="${esc(it.sourceUrl)}" type="button">复制链接</button>`
                : `<button class="btn btn-sm btn-primary btn-play" data-action="play" data-id="${esc(it.id)}" type="button">播放</button>`
            }
            ${epCount > 1 ? `<button class="btn btn-sm btn-ghost" data-action="expand" data-id="${esc(it.id)}" type="button">${isExpanded ? '收起目录' : `展开目录 (${epCount})`}</button>` : ''}
            <button class="icon-btn fav ${it.favorite ? 'active' : ''}" data-action="fav" data-id="${esc(it.id)}" title="收藏" type="button">
              <svg viewBox="0 0 24 24" fill="${it.favorite ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.9"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
            </button>
            <button class="icon-btn" data-action="del" data-id="${esc(it.id)}" title="删除" type="button">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>
            </button>
          </div>
          ${drawerHtml}
        </article>`;
    })
    .join('');

  savedScrolls.forEach((top, drawerId) => {
    const d = [...grid.querySelectorAll('.episode-drawer[data-drawer-id]')].find((el) => el.dataset.drawerId === drawerId);
    if (d) d.scrollTop = top;
  });
  if (focusedDirId) {
    const inp = [...grid.querySelectorAll('.dir-search[data-dir-id]')].find((el) => el.dataset.dirId === focusedDirId);
    if (inp) {
      inp.focus();
      if (focusedDirPos != null) inp.setSelectionRange(focusedDirPos, focusedDirPos);
    }
  }
}

function renderSchedules() {
  const s = ui.state;
  if (!s) return;
  $$('#scheduleFilters .chip').forEach((btn) => btn.classList.toggle('active', btn.dataset.schFilter === ui.scheduleFilter));
  const list = $('#scheduleList');
  const q = (ui.scheduleSearch || '').trim().toLowerCase();
  const filtered = (s.schedules || []).filter((sch) => {
    const isTemp = !Array.isArray(sch.days) || sch.days.length === 0;
    if (ui.scheduleFilter === '已开启' && !sch.enabled) return false;
    if (ui.scheduleFilter === '已关闭' && sch.enabled) return false;
    if (ui.scheduleFilter === '临时' && !isTemp) return false;
    if (!q) return true;
    const ids = Array.isArray(sch.itemIds) && sch.itemIds.length ? sch.itemIds : [sch.itemId].filter(Boolean);
    const itemTitles = ids.map((id) => s.library.find((x) => x.id === id)?.title || '').join(' ');
    const timeStr = `${String(sch.hour).padStart(2, '0')}:${String(sch.minute).padStart(2, '0')}`;
    const daysStr = isTemp ? '临时 仅一次' : sch.days.length === 7 ? '每天' : `周${sch.days.map((d) => WEEKDAY_NAMES[d - 1]).join('')}`;
    const stateStr = sch.enabled ? '已开启 打开' : '已关闭 关闭';
    return `${sch.title || ''} ${timeStr} ${daysStr} ${stateStr} ${itemTitles}`.toLowerCase().includes(q);
  });

  if (!filtered.length) {
    list.innerHTML = `<div class="empty-state">${s.schedules.length ? '无匹配节目单' : '暂无节目单'}</div>`;
  } else {
    list.innerHTML = filtered
      .map((sch) => {
        const isTemp = !Array.isArray(sch.days) || sch.days.length === 0;
        const days = !isTemp
          ? sch.days.length === 7 ? '每天' : `周${sch.days.map((d) => WEEKDAY_NAMES[d - 1]).join('')}`
          : '临时';
        const ids = Array.isArray(sch.itemIds) && sch.itemIds.length ? sch.itemIds : [sch.itemId].filter(Boolean);
        const preview =
          ids.length > 1
            ? `<div class="schedule-items-preview">${ids
                .slice(0, 4)
                .map((id, idx) => `${idx + 1}. ${esc(s.library.find((x) => x.id === id)?.title || '（已删除）')}`)
                .join(' · ')}${ids.length > 4 ? ` · 共 ${ids.length} 项` : ''}</div>`
            : ids.length === 0
              ? `<div class="schedule-items-preview" style="color:var(--warn)">关联内容已删除</div>`
              : '';
        return `
          <div class="schedule-card ${sch.enabled ? '' : 'disabled'}">
            <div class="schedule-time">${String(sch.hour).padStart(2, '0')}:${String(sch.minute).padStart(2, '0')}</div>
            <div class="schedule-body">
              <div class="schedule-title">${esc(sch.title)}</div>
              <div class="schedule-meta">
                <span class="badge ${isTemp ? 'badge-warn' : 'badge-subtle'}">${esc(days)}</span>
                ${sch.wake ? '<span class="badge badge-subtle">唤醒</span>' : ''}
                ${ids.length > 1 ? `<span class="badge badge-subtle">${ids.length} 项</span>` : ''}
              </div>
              ${preview}
            </div>
            <div class="card-controls">
              <button class="btn btn-sm btn-ghost" data-sch="run" data-id="${esc(sch.id)}" type="button">执行</button>
              <button class="btn btn-sm btn-ghost" data-sch="edit" data-id="${esc(sch.id)}" type="button">编辑</button>
              <button class="icon-btn" data-sch="del" data-id="${esc(sch.id)}" title="删除" type="button">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>
              </button>
              <label class="switch-wrap" title="${sch.enabled ? '关闭节目单' : '打开节目单'}">
                <input type="checkbox" class="switch" data-sch="toggle" data-id="${esc(sch.id)}" ${sch.enabled ? 'checked' : ''} />
                <span>${sch.enabled ? '已开' : '已关'}</span>
              </label>
            </div>
          </div>`;
      })
      .join('');
  }
  const recs = s.records.filter((r) => r.kind === 'schedule' || r.kind === 'play' || r.kind === 'switch').slice(0, 15);
  $('#scheduleRecords').innerHTML = recs.length
    ? recs.map((r) => `<div class="timeline-row"><span class="tl-time">${fmtTime(r.at)}</span><span>${esc(r.text)}</span></div>`).join('')
    : '<span class="muted" style="font-size:12px">暂无记录</span>';
}

function getConfiguredIdleIds(cfg) {
  if (Array.isArray(cfg?.idle_content_ids) && cfg.idle_content_ids.length > 0) {
    return cfg.idle_content_ids.filter(Boolean);
  }
  return cfg?.idle_content_id ? [cfg.idle_content_id] : [];
}

function renderIdlePicker() {
  const countEl = $('#idleSelectedCount');
  if (countEl) countEl.textContent = `已选 ${ui.selectedIdleItems.length} 项`;
  renderOrderPicker('#idleSelectedOrder', '#idleItemPicker', ui.selectedIdleItems, 'data-idle-ord', 'data-idle-pick', ui.idleSearch, 'data-idle-rm');
  const sumEl = $('#continuousSummary');
  if (sumEl) {
    const savedCount = getConfiguredIdleIds(ui.state?.config).length;
    sumEl.textContent = savedCount > 0 ? `连续播放与空闲策略 · 空闲轮播 ${savedCount} 项` : '连续播放与空闲策略';
  }
}

function syncContinuousForm() {
  const s = ui.state;
  if (!s) return;
  const ar = $('#cfgAutoResume');
  const rf = $('#cfgIdleRandomFav');
  if (!ar || !rf) return;
  if (!ui.idleDirty) {
    ar.checked = s.config.auto_resume !== false;
    rf.checked = Boolean(s.config.idle_random_favorite);
    ui.selectedIdleItems = [...getConfiguredIdleIds(s.config)];
  }
  if (document.activeElement !== $('#idleSearchInput')) {
    renderIdlePicker();
  }
}

function renderMonitors() {
  const s = ui.state;
  if (!s) return;
  const list = $('#monitorList');
  if (!s.monitors.length) {
    list.innerHTML = `<div class="empty-state">暂无监控</div>`;
  } else {
    list.innerHTML = s.monitors
      .map(
        (m) => `
      <div class="monitor-card ${m.enabled ? '' : 'disabled'}">
        <div class="monitor-body">
          <div class="monitor-title">${esc(m.title)}</div>
          <div class="monitor-meta">
            <span>${m.roomId}</span>
            ${m.lastLive ? `<span class="badge badge-ok"><span class="pulse-dot"></span>直播中 ${fmtOnline(m.online)}</span>` : `<span class="badge badge-subtle">未开播</span>`}
            ${m.priority > 0 ? `<span class="badge badge-accent">抢播</span>` : ''}
            ${m.allowOverride ? `<span class="badge badge-warn">覆盖停止</span>` : ''}
            ${m.autoWake !== false ? `<span class="badge badge-subtle">唤醒</span>` : ''}
          </div>
        </div>
        <div class="card-controls">
          <button class="btn btn-sm btn-primary" data-mon="play" data-room="${m.roomId}" type="button">播放</button>
          <button class="btn btn-sm btn-ghost" data-mon="edit" data-room="${m.roomId}" type="button">选项</button>
          <button class="icon-btn" data-mon="del" data-room="${m.roomId}" title="删除" type="button">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>
          </button>
          <label class="muted" style="display:flex;align-items:center;gap:5px;font-size:12px;cursor:pointer" title="启用监控">
            <input type="checkbox" class="switch" data-mon="enabled" data-room="${m.roomId}" ${m.enabled ? 'checked' : ''} />启用
          </label>
        </div>
      </div>`
      )
      .join('');
  }
  const recs = s.records.filter((r) => r.kind === 'monitor').slice(0, 15);
  $('#monitorRecords').innerHTML = recs.length
    ? recs.map((r) => `<div class="timeline-row"><span class="tl-time">${fmtTime(r.at)}</span><span>${esc(r.text)}</span></div>`).join('')
    : '<span class="muted" style="font-size:12px">暂无动态</span>';
}

function renderRelay() {
  const r = ui.state?.relay;
  if (!r) return;
  $('#relayActive').textContent = r.activeStreams;
  $('#relayRequests').textContent = r.totalRequests;
  $('#relayBytes').textContent = fmtBytes(r.totalBytes);
}

function renderDiagnostics() {
  const traces = ui.state?.traces || [];
  $('#traceList').innerHTML = traces.length
    ? traces
        .slice(0, 40)
        .map((t) => `<div class="trace-row"><span class="tl-time">${fmtTime(t.at)}</span><span>${esc(t.summary)}${t.details ? ` · <span class="muted">${esc(t.details)}</span>` : ''}</span></div>`)
        .join('')
    : '<span class="muted" style="font-size:12px">暂无日志</span>';
}

function syncConfigForm() {
  const cfg = ui.state?.config;
  if (!cfg) return;
  const f = $('#configForm');
  for (const key of ['tv', 'public_host', 'live_qn', 'port', 'switch_seconds', 'status_seconds', 'idle_timeout_minutes', 'mpv_pkg', 'mpv_activity', 'control_mode']) {
    if (f.elements[key]) f.elements[key].value = cfg[key] ?? '';
  }
}

function openScheduleModal(existing = null) {
  $('#scheduleModalTitle').textContent = existing ? '编辑节目单' : '新建节目单';
  $('#schEditId').value = existing?.id || '';
  $('#schTitle').value = existing?.title || '';
  $('#schTime').value = existing ? `${String(existing.hour).padStart(2, '0')}:${String(existing.minute).padStart(2, '0')}` : '20:00';
  $('#schWake').checked = existing ? Boolean(existing.wake) : true;
  ui.selectedDays = new Set(existing?.days || []);
  ui.selectedSchItems = existing ? [...(existing.itemIds?.length ? existing.itemIds : [existing.itemId]).filter(Boolean)] : [];
  ui.schPickerSearch = '';
  if ($('#schPickerSearch')) $('#schPickerSearch').value = '';
  renderSchDays();
  renderOrderPicker('#schSelectedOrder', '#schItemPicker', ui.selectedSchItems, 'data-ord', 'data-pick-id', ui.schPickerSearch, 'data-sch-rm');
  $('#scheduleModal').classList.remove('hidden');
}

function openPlaylistModal() {
  ui.selectedPlItems = [];
  ui.plPickerSearch = '';
  if ($('#plPickerSearch')) $('#plPickerSearch').value = '';
  $('#plRepeat').checked = false;
  renderOrderPicker('#plSelectedOrder', '#plItemPicker', ui.selectedPlItems, 'data-pl-ord', 'data-pl-pick', ui.plPickerSearch, 'data-pl-rm');
  $('#playlistModal').classList.remove('hidden');
}

function renderOrderPicker(orderSel, pickerSel, selectedArr, ordAttr, pickAttr, searchQuery = '', rmAttr = '') {
  const lib = ui.state?.library || [];
  const playable = lib.filter((i) => !i.isWebPage);
  const q = String(searchQuery || '').trim().toLowerCase();
  const filtered = q
    ? playable.filter((it) => `${it.title || ''} ${it.subtitle || ''} ${it.bvid || ''} ${it.roomId || ''}`.toLowerCase().includes(q))
    : playable;
  const orderEl = $(orderSel);
  if (orderEl) {
    orderEl.classList.toggle('hidden', selectedArr.length < 1);
    orderEl.innerHTML = selectedArr
      .map((id, idx) => {
        const it = lib.find((x) => x.id === id);
        return `<div class="order-row"><span class="muted">${idx + 1}.</span><span class="o-title">${esc(it?.title || id)}</span><button type="button" class="order-btn" ${ordAttr}="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''}>↑</button><button type="button" class="order-btn" ${ordAttr}="down" data-idx="${idx}" ${idx === selectedArr.length - 1 ? 'disabled' : ''}>↓</button>${rmAttr ? `<button type="button" class="order-btn del" ${rmAttr}="${idx}" title="移除">×</button>` : ''}</div>`;
      })
      .join('');
  }
  const pickerEl = $(pickerSel);
  if (!pickerEl) return;
  pickerEl.innerHTML = filtered.length
    ? filtered
        .map((it) => {
          const epCount = Math.max(Number(it.episodeCount || 0), Array.isArray(it.episodes) ? it.episodes.length : 0);
          const tag = it.kind === 'LIVE' ? '直播' : epCount > 1 ? `合集 · ${epCount}集` : '视频';
          return `
      <label class="picker-row">
        <input type="checkbox" ${pickAttr}="${esc(it.id)}" ${selectedArr.includes(it.id) ? 'checked' : ''} />
        <span class="p-title" title="${esc(it.title)}">${esc(it.title)}</span>
        <span class="picker-badge">${tag}</span>
      </label>`;
        })
        .join('')
    : `<span class="muted" style="font-size:12px;padding:6px;display:block">${playable.length ? '无匹配内容' : '请先导入内容'}</span>`;
}

function renderSchDays() {
  $$('#schDays .day-pill').forEach((btn) => btn.classList.toggle('selected', ui.selectedDays.has(Number(btn.dataset.day))));
  const sorted = [...ui.selectedDays].sort((a, b) => a - b);
  $('#btnSchTemp')?.classList.toggle('active', sorted.length === 0);
  $('#btnSchDaily')?.classList.toggle('active', sorted.length === 7);
  $('#schDaysHint').textContent =
    sorted.length === 0
      ? '类型：临时（执行一次后自动关闭）'
      : sorted.length === 7
        ? '类型：每天重复'
        : `类型：每周${sorted.map((d) => WEEKDAY_NAMES[d - 1]).join(' ')}重复`;
}

let lastScannedLocalFiles = [];
async function openLocalMedia() {
  $('#localMediaModal').classList.remove('hidden');
  $('#localMediaStatus').textContent = '正在通过 ADB 扫描电视本地与 U 盘...';
  $('#localMediaList').innerHTML = '';
  try {
    const r = await api('/api/tv/local-media', { method: 'POST' });
    lastScannedLocalFiles = r.files || [];
    const diagText = (r.diagnostics || []).map((d) => `${d.kind}:${d.detail}`).slice(0, 4).join(' · ');
    $('#localMediaStatus').textContent = lastScannedLocalFiles.length
      ? `找到 ${lastScannedLocalFiles.length} 个视频`
      : `未发现视频${diagText ? ` (${diagText})` : ''}`;
    $('#localMediaList').innerHTML = lastScannedLocalFiles
      .map((f, idx) => `<label class="picker-row"><input type="checkbox" data-local-idx="${idx}" /><span class="p-title">${esc(f.name)}</span><span class="muted" style="font-size:11px">${esc(f.root)}</span></label>`)
      .join('');
  } catch (err) {
    $('#localMediaStatus').textContent = err.message;
  }
}

async function openTvScreen() {
  $('#screenModal').classList.remove('hidden');
  $('#screenStatus').textContent = '抓取中...';
  $('#screenImg').classList.add('hidden');
  try {
    const res = await fetch(`/api/tv/screenshot?t=${Date.now()}`, { credentials: 'same-origin' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || '抓取失败');
    }
    const blob = await res.blob();
    if (ui.modalScreenBlobUrl) URL.revokeObjectURL(ui.modalScreenBlobUrl);
    ui.modalScreenBlobUrl = URL.createObjectURL(blob);
    $('#screenImg').src = ui.modalScreenBlobUrl;
    $('#screenImg').classList.remove('hidden');
    $('#screenStatus').textContent = '';
  } catch (err) {
    $('#screenStatus').textContent = err.message;
  }
}

function connectSse() {
  if (ui.es) ui.es.close();
  const es = new EventSource('/api/events');
  ui.es = es;
  es.addEventListener('state', (ev) => {
    try {
      ui.state = JSON.parse(ev.data);
      hideAuthGate();
      renderAll();
    } catch {
      // ignore
    }
  });
}

async function doImport(autoPlay = false) {
  const text = $('#importInput').value.trim();
  if (!text) return;
  const fb = $('#importFeedback');
  fb.classList.remove('hidden');
  fb.textContent = '解析中...';
  $('#btnImport').disabled = true;
  $('#btnImportPlay').disabled = true;
  try {
    const res = await api('/api/import', { method: 'POST', body: JSON.stringify({ text }) });
    $('#importInput').value = '';
    const failed = (res.results || []).filter((r) => !r.ok);
    if (failed.length > 0) {
      fb.textContent = `成功 ${res.items?.length || 0} 条，失败 ${failed.length} 条：\n` +
        failed.slice(0, 5).map((f) => `• ${f.input}: ${f.error}`).join('\n');
    } else {
      fb.classList.add('hidden');
    }
    toast(`已导入 ${res.items?.length || 0} 条`, 'ok');
    if (autoPlay && res.items?.length) {
      const firstPlayable = res.items.find((it) => !it.isWebPage);
      if (firstPlayable) {
        const matchedRes = (res.results || []).find((r) => r.ok && r.id === firstPlayable.id);
        await api('/api/playback/start', {
          method: 'POST',
          body: JSON.stringify({
            itemId: firstPlayable.id,
            index: Number(matchedRes?.initialIndex || 0),
          }),
        });
        setTab('playing');
      } else {
        toast('导入内容均为普通网页，无法直接播放', 'err');
      }
    }
  } catch (err) {
    const failed = (err.data?.results || []).filter((r) => !r.ok);
    if (failed.length > 0) {
      fb.textContent = `导入失败 ${failed.length} 条：\n` +
        failed.slice(0, 5).map((f) => `• ${f.input}: ${f.error}`).join('\n');
    } else {
      fb.textContent = err.message;
    }
  } finally {
    $('#btnImport').disabled = false;
    $('#btnImportPlay').disabled = false;
  }
}

function bindEvents() {
  $$('#sidebarNav .nav-item[data-tab], #bottomNav .bnav-item[data-tab]').forEach((btn) =>
    btn.addEventListener('click', () => setTab(btn.dataset.tab))
  );
  $('#spOpenPlaying')?.addEventListener('click', () => setTab('playing'));
  $('#mpOpenPlaying')?.addEventListener('click', () => setTab('playing'));
  $('#npBtnGoLibrary')?.addEventListener('click', () => setTab('library'));

  $('#authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ pin: $('#authPinInput').value }) });
      hideAuthGate();
      await bootstrap();
    } catch (err) {
      $('#authError').textContent = err.message;
    }
  });
  $('#btnLogout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' });
    showAuthGate();
  });

  // Mini player & Now Playing actions
  const doStop = () => api('/api/playback/stop', { method: 'POST' }).catch((e) => toast(e.message, 'err'));
  const doNext = () => api('/api/playback/next', { method: 'POST' }).catch((e) => toast(e.message, 'err'));
  const doPrev = () => api('/api/playback/prev', { method: 'POST' }).catch((e) => toast(e.message, 'err'));
  const doRetry = () => api('/api/playback/retry', { method: 'POST' }).catch((e) => toast(e.message, 'err'));
  const doProbe = async () => {
    try {
      const r = await api('/api/tv/probe', { method: 'POST' });
      toast(r.probe?.statusText || '已探测', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  };
  const doCopyRelay = () => {
    const url = buildRelayUrl(ui.state?.playback?.current);
    if (url) copyText(url);
  };

  $('#btnStop')?.addEventListener('click', doStop);
  $('#npBtnStop')?.addEventListener('click', doStop);
  $('#mpBtnStop')?.addEventListener('click', doStop);
  $('#btnNext')?.addEventListener('click', doNext);
  $('#npBtnNext')?.addEventListener('click', doNext);
  $('#btnPrev')?.addEventListener('click', doPrev);
  $('#npBtnPrev')?.addEventListener('click', doPrev);
  $('#btnRetry')?.addEventListener('click', doRetry);
  $('#npBtnRetry')?.addEventListener('click', doRetry);
  $('#mpBtnRetry')?.addEventListener('click', doRetry);
  $('#btnProbeNow')?.addEventListener('click', doProbe);
  $('#npBtnProbe')?.addEventListener('click', doProbe);
  $('#btnCopyRelay')?.addEventListener('click', doCopyRelay);
  $('#npBtnCopyRelay')?.addEventListener('click', doCopyRelay);

  $('#npBtnRepeat')?.addEventListener('click', async () => {
    const next = !ui.state?.playback?.repeat;
    await api('/api/playback/repeat', { method: 'PUT', body: JSON.stringify({ repeat: next }) }).catch((e) => toast(e.message, 'err'));
  });
  $('#npBtnRandomFav')?.addEventListener('click', async () => {
    try {
      await api('/api/playback/random-favorite', { method: 'POST' });
      toast('已开始随机收藏播放', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  $('#btnRestartFromZero')?.addEventListener('click', async () => {
    const cur = ui.state?.playback?.current;
    if (!cur) return;
    try {
      await api(`/api/playback/resume?key=${encodeURIComponent(resumeKeyOf(cur))}`, { method: 'DELETE' });
      await api('/api/playback/start', { method: 'POST', body: JSON.stringify({ items: [cur], startFromZero: true }) });
      toast('已从头开始播放', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Now Playing stage switches
  $('#btnStageCover')?.addEventListener('click', () => setStageMode('cover'));
  $('#btnStageScreen')?.addEventListener('click', () => setStageMode('screen'));
  $('#btnStageRefreshScreen')?.addEventListener('click', () => refreshStageScreenshot().catch(() => {}));
  $('#btnStageAutoScreen')?.addEventListener('click', () => {
    if (ui.autoScreenTimer) {
      stopAutoStageScreen();
    } else {
      refreshStageScreenshot().catch(() => {});
      ui.autoScreenTimer = setInterval(() => refreshStageScreenshot().catch(() => {}), 5000);
      $('#btnStageAutoScreen').classList.add('active');
    }
  });

  // Now Playing remote keys
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tv-key]');
    if (!btn) return;
    const key = btn.dataset.tvKey;
    api('/api/tv/key', { method: 'POST', body: JSON.stringify({ key }) })
      .then((r) => toast(r.demo ? `演示按键：${key}` : `已发送 ${btn.textContent}`, 'ok'))
      .catch((err) => toast(err.message, 'err'));
  });

  // Now Playing queue & quick start
  $('#npQueueList')?.addEventListener('click', (e) => {
    const qBtn = e.target.closest('[data-q-idx]');
    if (qBtn) {
      api('/api/playback/jump', { method: 'POST', body: JSON.stringify({ index: Number(qBtn.dataset.qIdx) }) })
        .catch((err) => toast(err.message, 'err'));
      return;
    }
    const quickBtn = e.target.closest('[data-quick-id]');
    if (quickBtn) {
      api('/api/playback/start', { method: 'POST', body: JSON.stringify({ itemId: quickBtn.dataset.quickId }) })
        .catch((err) => toast(err.message, 'err'));
    }
  });

  // Screenshot modal
  $('#btnTvScreen')?.addEventListener('click', openTvScreen);
  $('#mpBtnScreen')?.addEventListener('click', openTvScreen);
  $('#btnRefreshScreen')?.addEventListener('click', openTvScreen);
  $('#btnCloseScreenModal')?.addEventListener('click', () => $('#screenModal').classList.add('hidden'));
  $('#btnDoneScreen')?.addEventListener('click', () => $('#screenModal').classList.add('hidden'));

  // Local media modal
  $('#btnScanLocalMedia')?.addEventListener('click', openLocalMedia);
  $('#btnCloseLocalMedia')?.addEventListener('click', () => $('#localMediaModal').classList.add('hidden'));
  $('#btnCancelLocalMedia')?.addEventListener('click', () => $('#localMediaModal').classList.add('hidden'));
  $('#btnImportLocalMedia')?.addEventListener('click', async () => {
    const idxs = [...document.querySelectorAll('#localMediaList input:checked')].map((el) => Number(el.dataset.localIdx));
    const files = idxs.map((i) => lastScannedLocalFiles[i]).filter(Boolean);
    if (!files.length) return toast('请先勾选视频', 'err');
    try {
      await api('/api/library/import-local', { method: 'POST', body: JSON.stringify({ files }) });
      $('#localMediaModal').classList.add('hidden');
      toast(`已导入 ${files.length} 个本地视频`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Playlist modal (顺序/循环播放)
  $('#btnStartPlaylist')?.addEventListener('click', openPlaylistModal);
  $('#npBtnStartPlaylist')?.addEventListener('click', openPlaylistModal);
  $('#btnClosePlaylistModal')?.addEventListener('click', () => $('#playlistModal').classList.add('hidden'));
  $('#btnCancelPlaylistModal')?.addEventListener('click', () => $('#playlistModal').classList.add('hidden'));
  $('#plPickerSearch')?.addEventListener('input', (e) => {
    ui.plPickerSearch = e.target.value;
    renderOrderPicker('#plSelectedOrder', '#plItemPicker', ui.selectedPlItems, 'data-pl-ord', 'data-pl-pick', ui.plPickerSearch, 'data-pl-rm');
  });
  $('#plSelectedOrder')?.addEventListener('click', (e) => {
    const rmBtn = e.target.closest('[data-pl-rm]');
    if (rmBtn) {
      ui.selectedPlItems.splice(Number(rmBtn.dataset.plRm), 1);
      renderOrderPicker('#plSelectedOrder', '#plItemPicker', ui.selectedPlItems, 'data-pl-ord', 'data-pl-pick', ui.plPickerSearch, 'data-pl-rm');
      return;
    }
    const btn = e.target.closest('[data-pl-ord]');
    if (!btn) return;
    const idx = Number(btn.dataset.idx);
    const swap = btn.dataset.plOrd === 'up' ? idx - 1 : idx + 1;
    if (swap < 0 || swap >= ui.selectedPlItems.length) return;
    [ui.selectedPlItems[idx], ui.selectedPlItems[swap]] = [ui.selectedPlItems[swap], ui.selectedPlItems[idx]];
    renderOrderPicker('#plSelectedOrder', '#plItemPicker', ui.selectedPlItems, 'data-pl-ord', 'data-pl-pick', ui.plPickerSearch, 'data-pl-rm');
  });
  $('#plItemPicker')?.addEventListener('change', (e) => {
    const id = e.target.dataset.plPick;
    if (!id) return;
    if (e.target.checked) { if (!ui.selectedPlItems.includes(id)) ui.selectedPlItems.push(id); }
    else ui.selectedPlItems = ui.selectedPlItems.filter((x) => x !== id);
    renderOrderPicker('#plSelectedOrder', '#plItemPicker', ui.selectedPlItems, 'data-pl-ord', 'data-pl-pick', ui.plPickerSearch, 'data-pl-rm');
  });
  $('#btnStartPlaylistConfirm')?.addEventListener('click', async () => {
    if (!ui.selectedPlItems.length) return toast('请至少选择一条内容', 'err');
    try {
      await api('/api/playback/start', {
        method: 'POST',
        body: JSON.stringify({ itemIds: ui.selectedPlItems, repeat: $('#plRepeat').checked }),
      });
      $('#playlistModal').classList.add('hidden');
      setTab('playing');
      toast(`已开始播放 ${ui.selectedPlItems.length} 项`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Favorites playlist
  $('#btnPlayFavorites')?.addEventListener('click', async () => {
    const favs = (ui.state?.library || []).filter((i) => i.favorite && !i.isWebPage);
    if (!favs.length) return toast('请先收藏可播内容', 'err');
    try {
      await api('/api/playback/start', { method: 'POST', body: JSON.stringify({ itemIds: favs.map((i) => i.id), repeat: true }) });
      setTab('playing');
      toast(`开始连播 ${favs.length} 条收藏`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Schedule search & filter
  $('#scheduleSearch')?.addEventListener('input', (e) => {
    ui.scheduleSearch = e.target.value;
    renderSchedules();
  });
  $('#scheduleFilters')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip[data-sch-filter]');
    if (!btn) return;
    ui.scheduleFilter = btn.dataset.schFilter;
    renderSchedules();
  });

  // Continuous playback policy & searchable idle rotation list
  $('#cfgAutoResume')?.addEventListener('change', () => { ui.idleDirty = true; });
  $('#cfgIdleRandomFav')?.addEventListener('change', () => { ui.idleDirty = true; });
  $('#idleSearchInput')?.addEventListener('input', (e) => {
    ui.idleSearch = e.target.value;
    renderIdlePicker();
  });
  $('#idleSelectedOrder')?.addEventListener('click', (e) => {
    const rmBtn = e.target.closest('[data-idle-rm]');
    if (rmBtn) {
      ui.idleDirty = true;
      ui.selectedIdleItems.splice(Number(rmBtn.dataset.idleRm), 1);
      renderIdlePicker();
      return;
    }
    const btn = e.target.closest('[data-idle-ord]');
    if (!btn) return;
    const idx = Number(btn.dataset.idx);
    const swap = btn.dataset.idleOrd === 'up' ? idx - 1 : idx + 1;
    if (swap < 0 || swap >= ui.selectedIdleItems.length) return;
    ui.idleDirty = true;
    [ui.selectedIdleItems[idx], ui.selectedIdleItems[swap]] = [ui.selectedIdleItems[swap], ui.selectedIdleItems[idx]];
    renderIdlePicker();
  });
  $('#idleItemPicker')?.addEventListener('change', (e) => {
    const id = e.target.dataset.idlePick;
    if (!id) return;
    ui.idleDirty = true;
    if (e.target.checked) {
      if (!ui.selectedIdleItems.includes(id)) ui.selectedIdleItems.push(id);
    } else {
      ui.selectedIdleItems = ui.selectedIdleItems.filter((x) => x !== id);
    }
    renderIdlePicker();
  });
  $('#btnPlayIdleNow')?.addEventListener('click', async () => {
    if (!ui.selectedIdleItems.length) return toast('请先选择空闲轮流播放的视频', 'err');
    try {
      await api('/api/playback/start', {
        method: 'POST',
        body: JSON.stringify({ itemIds: ui.selectedIdleItems, repeat: true }),
      });
      setTab('playing');
      toast(`已开始轮播 ${ui.selectedIdleItems.length} 项`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  $('#btnSaveContinuous')?.addEventListener('click', async () => {
    try {
      await api('/api/config', {
        method: 'PUT',
        body: JSON.stringify({
          auto_resume: $('#cfgAutoResume').checked,
          idle_random_favorite: $('#cfgIdleRandomFav').checked,
          idle_content_ids: ui.selectedIdleItems,
          idle_content_id: ui.selectedIdleItems[0] || '',
        }),
      });
      ui.idleDirty = false;
      toast('已保存连续播放策略', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // TV auto-discovery & one-click connect
  $('#btnScanTv')?.addEventListener('click', () => runLanTvScan().catch(() => {}));
  $('#tvFilterChips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tv-filter]');
    if (!btn) return;
    ui.tvFilter = btn.dataset.tvFilter;
    renderTvScanResults();
  });
  $('#tvFilterQuery')?.addEventListener('input', (e) => {
    ui.tvFilterQuery = e.target.value;
    renderTvScanResults();
  });
  $('#btnReconnectTv')?.addEventListener('click', () => {
    const addr = ui.state?.config?.tv;
    if (addr) connectTvAddress(addr);
  });
  $('#tvScanList')?.addEventListener('click', (e) => {
    const connBtn = e.target.closest('[data-connect-addr]');
    if (connBtn) {
      connectTvAddress(connBtn.dataset.connectAddr);
      return;
    }
    const fillBtn = e.target.closest('[data-fill-ip]');
    if (fillBtn) {
      const ip = fillBtn.dataset.fillIp;
      $('#tvAddrInput').value = ip;
      const drawer = $('#manualTvDrawer');
      if (drawer) drawer.open = true;
      ui.configDirty = true;
      toast(`已填入 ${ip}，可补充端口或直接点连接`, 'ok');
    }
  });

  // Import
  $('#btnImport').addEventListener('click', () => doImport(false));
  $('#btnImportPlay').addEventListener('click', () => doImport(true));
  $('#importInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doImport(false); });
  $('#importFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 1024 * 1024) return toast('文件超过 1MB', 'err');
    const txt = await file.text();
    e.target.value = '';
    try {
      const res = await api('/api/import', { method: 'POST', body: JSON.stringify({ text: txt }) });
      toast(`已导入 ${res.items?.length || 0} 条`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#librarySearch').addEventListener('input', (e) => { ui.search = e.target.value; renderLibrary(); });
  $('#libraryFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (btn) { ui.filter = btn.dataset.filter; renderLibrary(); }
  });

  $('#libraryGrid').addEventListener('input', (e) => {
    const inp = e.target.closest('.dir-search[data-dir-id]');
    if (!inp) return;
    ui.dirSearch.set(inp.dataset.dirId, inp.value);
    renderLibrary();
  });

  $('#libraryGrid').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const { action, id } = btn.dataset;
    try {
      if (action === 'play') {
        await api('/api/playback/start', { method: 'POST', body: JSON.stringify({ itemId: id }) });
        toast('已开始播放', 'ok');
      } else if (action === 'play-ep') {
        await api('/api/playback/start', { method: 'POST', body: JSON.stringify({ itemId: id, episodeId: btn.dataset.ep }) });
        toast('已开始连播该目录', 'ok');
      } else if (action === 'dir-more') {
        ui.dirLimit.set(id, Number(ui.dirLimit.get(id) || 120) + 120);
        renderLibrary();
      } else if (action === 'fav') {
        await api(`/api/library/${encodeURIComponent(id)}/favorite`, { method: 'POST' });
      } else if (action === 'expand') {
        if (ui.expanded.has(id)) {
          ui.expanded.delete(id);
          renderLibrary();
        } else {
          ui.expanded.add(id);
          renderLibrary();
          const item = (ui.state?.library || []).find((x) => x.id === id);
          if (item && (!item.episodes || item.episodes.length === 0) && !ui.episodesCache.has(id)) {
            api(`/api/library/${encodeURIComponent(id)}`)
              .then((r) => {
                if (Array.isArray(r?.item?.episodes)) {
                  ui.episodesCache.set(id, r.item.episodes);
                  renderLibrary();
                }
              })
              .catch(() => {});
          }
        }
      } else if (action === 'copy') {
        await copyText(btn.dataset.url || '');
      } else if (action === 'del') {
        await api(`/api/library/${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast('已删除', 'ok');
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Schedule modal
  $('#btnAddSchedule').addEventListener('click', () => openScheduleModal(null));
  $('#btnCloseScheduleModal').addEventListener('click', () => $('#scheduleModal').classList.add('hidden'));
  $('#btnCancelScheduleModal').addEventListener('click', () => $('#scheduleModal').classList.add('hidden'));
  $('#schDays').addEventListener('click', (e) => {
    const btn = e.target.closest('.day-pill');
    if (!btn) return;
    const d = Number(btn.dataset.day);
    ui.selectedDays.has(d) ? ui.selectedDays.delete(d) : ui.selectedDays.add(d);
    renderSchDays();
  });
  $('#btnSchTemp')?.addEventListener('click', () => {
    ui.selectedDays.clear();
    renderSchDays();
  });
  $('#btnSchDaily')?.addEventListener('click', () => {
    ui.selectedDays = new Set([1, 2, 3, 4, 5, 6, 7]);
    renderSchDays();
  });
  $('#schPickerSearch')?.addEventListener('input', (e) => {
    ui.schPickerSearch = e.target.value;
    renderOrderPicker('#schSelectedOrder', '#schItemPicker', ui.selectedSchItems, 'data-ord', 'data-pick-id', ui.schPickerSearch, 'data-sch-rm');
  });
  $('#schSelectedOrder')?.addEventListener('click', (e) => {
    const rmBtn = e.target.closest('[data-sch-rm]');
    if (rmBtn) {
      ui.selectedSchItems.splice(Number(rmBtn.dataset.schRm), 1);
      renderOrderPicker('#schSelectedOrder', '#schItemPicker', ui.selectedSchItems, 'data-ord', 'data-pick-id', ui.schPickerSearch, 'data-sch-rm');
      return;
    }
    const btn = e.target.closest('[data-ord]');
    if (!btn) return;
    const idx = Number(btn.dataset.idx);
    const swap = btn.dataset.ord === 'up' ? idx - 1 : idx + 1;
    if (swap < 0 || swap >= ui.selectedSchItems.length) return;
    [ui.selectedSchItems[idx], ui.selectedSchItems[swap]] = [ui.selectedSchItems[swap], ui.selectedSchItems[idx]];
    renderOrderPicker('#schSelectedOrder', '#schItemPicker', ui.selectedSchItems, 'data-ord', 'data-pick-id', ui.schPickerSearch, 'data-sch-rm');
  });
  $('#schItemPicker').addEventListener('change', (e) => {
    const id = e.target.dataset.pickId;
    if (!id) return;
    if (e.target.checked) { if (!ui.selectedSchItems.includes(id)) ui.selectedSchItems.push(id); }
    else ui.selectedSchItems = ui.selectedSchItems.filter((x) => x !== id);
    renderOrderPicker('#schSelectedOrder', '#schItemPicker', ui.selectedSchItems, 'data-ord', 'data-pick-id', ui.schPickerSearch, 'data-sch-rm');
  });
  $('#scheduleForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const [hh, mm] = ($('#schTime').value || '20:00').split(':').map(Number);
    const payload = {
      title: $('#schTitle').value.trim(),
      hour: hh,
      minute: mm,
      days: [...ui.selectedDays].sort((a, b) => a - b),
      wake: $('#schWake').checked,
      itemIds: ui.selectedSchItems,
    };
    const editId = $('#schEditId').value;
    try {
      if (editId) await api(`/api/schedules/${encodeURIComponent(editId)}`, { method: 'PUT', body: JSON.stringify(payload) });
      else await api('/api/schedules', { method: 'POST', body: JSON.stringify(payload) });
      $('#scheduleModal').classList.add('hidden');
      toast('已保存', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  $('#scheduleList').addEventListener('click', async (e) => {
    const el = e.target.closest('[data-sch]');
    if (!el || el.dataset.sch === 'toggle') return;
    const { sch: action, id } = el.dataset;
    try {
      if (action === 'run') await api(`/api/schedules/${encodeURIComponent(id)}/run`, { method: 'POST' });
      else if (action === 'edit') {
        const s = ui.state?.schedules.find((x) => x.id === id);
        if (s) openScheduleModal(s);
      } else if (action === 'del') {
        await api(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast('已删除', 'ok');
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  $('#scheduleList').addEventListener('change', (e) => {
    const el = e.target.closest('[data-sch="toggle"]');
    if (el) api(`/api/schedules/${encodeURIComponent(el.dataset.id)}/toggle`, { method: 'POST', body: JSON.stringify({ enabled: el.checked }) }).catch((err) => toast(err.message, 'err'));
  });

  // Monitors
  $('#btnAddMonitor').addEventListener('click', async () => {
    const room = $('#monitorRoomInput').value.trim();
    if (!room) return;
    try {
      await api('/api/monitors', { method: 'POST', body: JSON.stringify({ room }) });
      $('#monitorRoomInput').value = '';
      toast('已添加', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  $('#btnCheckMonitors').addEventListener('click', () =>
    api('/api/monitors/check-now', { method: 'POST' }).then(() => toast('已刷新', 'ok')).catch((e) => toast(e.message, 'err'))
  );
  $('#monitorList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-mon]');
    if (!btn || btn.type === 'checkbox') return;
    const roomId = Number(btn.dataset.room);
    if (btn.dataset.mon === 'del') {
      await api(`/api/monitors/${roomId}`, { method: 'DELETE' });
      toast('已删除', 'ok');
    } else if (btn.dataset.mon === 'edit') {
      const m = ui.state?.monitors.find((x) => Number(x.roomId) === roomId);
      if (!m) return;
      $('#monEditRoom').value = roomId;
      $('#monitorModalTitle').textContent = m.title || `监控 ${roomId}`;
      $('#monPriority').checked = m.priority > 0;
      $('#monOverride').checked = Boolean(m.allowOverride);
      $('#monWake').checked = m.autoWake !== false;
      $('#monitorModal').classList.remove('hidden');
    } else if (btn.dataset.mon === 'play') {
      const m = ui.state?.monitors.find((x) => Number(x.roomId) === roomId);
      api('/api/playback/start', {
        method: 'POST',
        body: JSON.stringify({ items: [{ id: `live-${roomId}`, kind: 'LIVE', title: m?.title || `直播间 ${roomId}`, roomId, sourceUrl: `https://live.bilibili.com/${roomId}` }] }),
      }).then(() => setTab('playing')).catch((err) => toast(err.message, 'err'));
    }
  });
  $('#btnCloseMonitorModal')?.addEventListener('click', () => $('#monitorModal').classList.add('hidden'));
  $('#btnCancelMonitorModal')?.addEventListener('click', () => $('#monitorModal').classList.add('hidden'));
  $('#btnSaveMonitorModal')?.addEventListener('click', async () => {
    const roomId = Number($('#monEditRoom').value);
    try {
      await api(`/api/monitors/${roomId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          priority: $('#monPriority').checked ? 1 : 0,
          allowOverride: $('#monOverride').checked,
          autoWake: $('#monWake').checked,
        }),
      });
      $('#monitorModal').classList.add('hidden');
      toast('已保存', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
  $('#monitorList').addEventListener('change', (e) => {
    const el = e.target;
    if (!el.dataset.mon) return;
    const roomId = Number(el.dataset.room);
    const patch = el.dataset.mon === 'enabled' ? { enabled: el.checked } : { priority: el.checked ? 1 : 0 };
    api(`/api/monitors/${roomId}`, { method: 'PATCH', body: JSON.stringify(patch) }).catch((err) => toast(err.message, 'err'));
  });

  // Settings modal & backdrop closing for ALL modals
  $('#btnOpenSettings')?.addEventListener('click', (e) => { e.preventDefault(); openDeviceModal(); });
  $('#btnOpenSettingsMobile')?.addEventListener('click', (e) => { e.preventDefault(); openDeviceModal(); });
  $('#btnCloseDeviceModal')?.addEventListener('click', closeDeviceModal);
  $('#btnCancelDeviceModal')?.addEventListener('click', closeDeviceModal);
  $$('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });

  // Device config form
  $('#configForm').addEventListener('input', () => { ui.configDirty = true; });
  $('#configForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const payload = {
      control_mode: f.elements.control_mode.value,
      tv: f.elements.tv.value.trim(),
      public_host: f.elements.public_host.value.trim(),
      live_qn: Number(f.elements.live_qn.value),
      port: Number(f.elements.port.value),
      switch_seconds: Number(f.elements.switch_seconds.value),
      status_seconds: Number(f.elements.status_seconds.value),
      idle_timeout_minutes: Number(f.elements.idle_timeout_minutes.value),
      mpv_pkg: f.elements.mpv_pkg.value.trim(),
      mpv_activity: f.elements.mpv_activity.value.trim(),
    };
    try {
      await api('/api/config', { method: 'PUT', body: JSON.stringify(payload) });
      ui.configDirty = false;
      closeDeviceModal();
      toast('已保存', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#btnConnectTv').addEventListener('click', async () => {
    const addr = $('#configForm').elements.tv.value.trim();
    if (!addr) return toast('请先输入电视地址', 'err');
    await connectTvAddress(addr);
  });

  $('#btnRunSelfTest').addEventListener('click', async () => {
    const box = $('#selfTestBox');
    box.classList.remove('hidden');
    box.textContent = '检测中...';
    try {
      const r = await api('/api/selftest', { method: 'POST' });
      box.innerHTML = r.items
        .map((it) => `<div class="selftest-item ${it.ok ? 'ok' : it.required ? 'fail' : 'warn'}"><span class="st-dot"></span><div><strong>${esc(it.name)}</strong><div class="muted">${esc(it.detail)}</div></div></div>`)
        .join('');
    } catch (err) {
      box.textContent = err.message;
    }
  });

  $('#btnCheckMultiTv').addEventListener('click', async () => {
    const box = $('#multiTvResults');
    box.classList.remove('hidden');
    box.textContent = '检测中...';
    try {
      const r = await api('/api/tvs/check', { method: 'POST', body: JSON.stringify({ addresses: $('#multiTvInput').value }) });
      box.innerHTML = r.results.length
        ? r.results.map((it) => `<div class="selftest-item ${it.ok ? 'ok' : 'fail'}"><span class="st-dot"></span><div><strong>${esc(it.address)}</strong><div class="muted">${esc(it.detail)}</div></div></div>`).join('')
        : '<span class="muted">无地址</span>';
    } catch (err) {
      box.textContent = err.message;
    }
  });

  $('#btnSavePin').addEventListener('click', async () => {
    try {
      const r = await api('/api/auth/set-pin', { method: 'POST', body: JSON.stringify({ pin: $('#pinInput').value.trim() }) });
      $('#pinInput').value = '';
      toast(r.enabled ? '已开启口令' : '已关闭口令', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  const submitDyCookie = async (content, filename = '') => {
    const r = await api('/api/douyin/cookie', {
      method: 'POST',
      body: JSON.stringify({ content, filename }),
    });
    renderDouyinCookieStatus(r);
    toast(r.message || '抖音 Cookie 已解析并保存', r.hasSessionKey ? 'ok' : 'warn');
  };

  $('#btnUploadDyCookie')?.addEventListener('click', () => {
    $('#dyCookieFile')?.click();
  });

  $('#dyCookieFile')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      await submitDyCookie(text, file.name);
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      e.target.value = '';
    }
  });

  $('#btnSaveDyCookie')?.addEventListener('click', async () => {
    const raw = $('#dyCookieText')?.value.trim() || '';
    if (!raw) return toast('请先粘贴 Cookie 内容或上传 cookie.txt', 'err');
    try {
      await submitDyCookie(raw, 'pasted');
      $('#dyCookieText').value = '';
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#btnClearDyCookie')?.addEventListener('click', async () => {
    try {
      const r = await api('/api/douyin/cookie', { method: 'DELETE' });
      renderDouyinCookieStatus(r);
      toast('已清除抖音 Cookie', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#btnMigrateLegacy')?.addEventListener('click', async () => {
    const raw = $('#legacyConfigInput').value.trim();
    const out = $('#legacyMigrateResult');
    if (!raw) return toast('请先粘贴旧版 config.json', 'err');
    out.classList.remove('hidden', 'ok', 'err');
    out.textContent = '迁移中...';
    try {
      const r = await api('/api/config/migrate-legacy', {
        method: 'POST',
        body: JSON.stringify({ text: raw, apply: true }),
      });
      if (!r.ok) {
        out.classList.add('err');
        out.textContent = (r.notes || r.errors || ['迁移失败']).join('；');
        return;
      }
      ui.configDirty = false;
      out.classList.add('ok');
      out.textContent = r.notes?.length ? `已应用：${r.notes.join('；')}` : '已迁移并应用（无异常项）';
      toast('旧版配置已迁移', 'ok');
    } catch (err) {
      out.classList.add('err');
      out.textContent = err.message;
    }
  });

  $('#btnCopyDiag').addEventListener('click', async () => {
    const res = await fetch('/api/diagnostics/export', { credentials: 'same-origin' });
    if (res.ok) copyText(await res.text());
  });
  $('#btnClearDiag').addEventListener('click', async () => {
    await api('/api/diagnostics/clear', { method: 'POST' });
    toast('已清空', 'ok');
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllModals();
  });

  setInterval(() => {
    if (ui.state?.playback?.state === 'PLAYING' || ui.tab === 'playing') {
      renderNowPlaying();
    }
  }, 1000);
}

async function bootstrap() {
  const initialHash = location.hash.replace('#', '');
  if (TAB_TITLES[initialHash]) setTab(initialHash);
  try {
    const auth = await fetch('/api/auth/status', { credentials: 'same-origin' }).then((r) => r.json());
    if (auth.enabled && !auth.authenticated) return showAuthGate();
    ui.state = await api('/api/state');
    renderAll();
    connectSse();
  } catch (err) {
    toast(err.message, 'err');
  }
}

bindEvents();
bootstrap();

// Register PWA service worker only in normal browser contexts (not Android WebView bundled assets)
if (
  'serviceWorker' in navigator &&
  (location.protocol === 'https:' || location.hostname === '127.0.0.1' || location.hostname === 'localhost') &&
  !location.hostname.endsWith('.androidplatform.net') &&
  !window.__TVRC_ANDROID__
) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
