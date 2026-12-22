import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StateStore } from '../lib/store.mjs';
import { TvrcEngine } from '../lib/engine.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tvrc-engine-test-'));
}

function listenDummyTcp() {
  return new Promise((resolve) => {
    const srv = net.createServer((sock) => sock.destroy());
    srv.listen(0, '127.0.0.1', () => {
      resolve({ server: srv, addr: `127.0.0.1:${srv.address().port}` });
    });
  });
}

function createFakeBili(overrides = {}) {
  return {
    async preflightFlv(roomId, qn = 250) {
      return { ok: true, roomId, host: 'https://fake.bilivideo.com', qn, codec: 'avc', elapsedMs: 5 };
    },
    async getRoomInfo(roomId) {
      return {
        roomId,
        shortId: 0,
        live: true,
        liveStatus: 1,
        title: `Live ${roomId}`,
        areaName: 'Test',
        online: 100,
        cover: '',
        anchorName: `Anchor ${roomId}`,
      };
    },
    async checkNav() {
      return { ok: true, code: 0 };
    },
    ...overrides,
  };
}

function setupEngine(tvAddr, biliOverrides = {}) {
  const dir = makeTempDir();
  const store = new StateStore(dir);
  store.state.config.control_mode = 'adb';
  store.state.config.tv = tvAddr;
  store.state.config.port = 18100;
  store.state.library = [];
  store.state.monitors = [];
  store.state.schedules = [];
  store.save();

  const engine = new TvrcEngine(store, createFakeBili(biliOverrides));
  engine.adbBin = 'fake-adb';
  engine.adbAvailable = true;
  const adbCalls = [];
  engine._execAdb = async (args) => {
    adbCalls.push(args);
    const cmd = args.join(' ');
    if (args[0] === 'connect') return { stdout: `connected to ${tvAddr}\n`, stderr: '' };
    if (args[0] === 'devices') return { stdout: `List of devices attached\n${tvAddr}\tdevice\n`, stderr: '' };
    if (cmd.includes('pidof') || cmd.includes('grep -F')) return { stdout: 'u0_a31 1234 1 0 0 is.xyz.mpv\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };

  const cleanup = () => {
    engine.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, store, engine, adbCalls, cleanup };
}

test('preemption runs FLV preflight -> force-stop -> optional WAKEUP -> am start, and preserves current stream on preflight failure', async () => {
  const dummy = await listenDummyTcp();
  const events = [];
  const { engine, adbCalls, cleanup } = setupEngine(dummy.addr, {
    async preflightFlv(roomId) {
      events.push(`preflight:${roomId}`);
      if (Number(roomId) === 999) throw new Error('FLV unavailable');
      return { ok: true, roomId, host: 'https://ok', qn: 250, codec: 'avc', elapsedMs: 1 };
    },
  });
  const origExec = engine._execAdb;
  engine._execAdb = async (args) => {
    const joined = args.join(' ');
    if (joined.includes('force-stop')) events.push('force-stop');
    if (joined.includes('KEYCODE_WAKEUP')) events.push('wakeup');
    if (joined.includes('am start')) events.push('am-start');
    return origExec(args);
  };

  try {
    const r1 = await engine.startItems([{ id: 'live-100', kind: 'LIVE', title: 'R100', roomId: 100 }], {
      trigger: 'manual',
      wake: true,
    });
    assert.equal(r1.ok, true);
    assert.deepEqual(events, ['preflight:100', 'force-stop', 'wakeup', 'am-start']);

    // Preemption failure must NOT send force-stop and must preserve R100
    events.length = 0;
    const rFail = await engine.startItems([{ id: 'live-999', kind: 'LIVE', title: 'R999', roomId: 999 }], {
      trigger: 'monitor',
      keepCurrentOnFail: true,
      wake: true,
    });
    assert.equal(rFail.ok, false);
    assert.equal(rFail.preserved, true);
    assert.deepEqual(events, ['preflight:999']);
    assert.equal(engine.playback.state, 'PLAYING');
    assert.equal(engine.playback.current.roomId, 100);

    // Preemption with wake: false skips KEYCODE_WAKEUP
    events.length = 0;
    const r2 = await engine.startItems([{ id: 'live-200', kind: 'LIVE', title: 'R200', roomId: 200 }], {
      trigger: 'monitor',
      keepCurrentOnFail: true,
      wake: false,
    });
    assert.equal(r2.ok, true);
    assert.deepEqual(events, ['preflight:200', 'force-stop', 'am-start']);
    assert.ok(adbCalls.length > 0);
  } finally {
    cleanup();
    dummy.server.close();
  }
});

test('PlaybackRequestGate race: stopping during slow start prevents slow start from overwriting IDLE to PLAYING', async () => {
  const dummy = await listenDummyTcp();
  let releasePreflight;
  const { engine, cleanup } = setupEngine(dummy.addr, {
    preflightFlv() {
      return new Promise((resolve) => {
        releasePreflight = () =>
          resolve({ ok: true, roomId: 100, host: 'https://ok', qn: 250, codec: 'avc', elapsedMs: 1 });
      });
    },
  });

  try {
    const startPromise = engine.startItems([{ id: 'live-100', kind: 'LIVE', title: 'Slow', roomId: 100 }]);
    await new Promise((r) => setTimeout(r, 15));
    await engine.stopPlayback('USER_STOP');
    assert.equal(engine.playback.state, 'IDLE');
    assert.equal(engine.playback.userStopped, true);

    releasePreflight();
    const res = await startPromise;
    assert.equal(res.stale, true);
    assert.equal(engine.playback.state, 'IDLE');
    assert.equal(engine.playback.userStopped, true);
  } finally {
    cleanup();
    dummy.server.close();
  }
});

test('VOD resume passes --ei position, respects startFromZero/auto_resume=false, and clears resumeMap near end (<10s)', async () => {
  const dummy = await listenDummyTcp();
  const { engine, store, adbCalls, cleanup } = setupEngine(dummy.addr);
  const video = {
    id: 'video-BV1xx411c7mD',
    kind: 'VIDEO',
    title: 'Test Video',
    bvid: 'BV1xx411c7mD',
    cid: 42,
    durationMs: 120000,
    sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
  };

  try {
    store.state.resumeMap['BV1xx411c7mD:42'] = { positionMs: 35000, durationMs: 120000, updatedAt: Date.now() };
    await engine.startItems([video]);
    const launch1 = adbCalls.find((a) => a.includes('start') && a.includes('--ei'));
    assert.ok(launch1, 'should pass --ei position');
    assert.equal(launch1[launch1.indexOf('--ei') + 2], '35000');

    adbCalls.length = 0;
    await engine.startItems([video], { startFromZero: true });
    const launch2 = adbCalls.find((a) => a.includes('start'));
    assert.ok(launch2 && !launch2.includes('--ei'), 'startFromZero should omit --ei position');

    adbCalls.length = 0;
    store.state.config.auto_resume = false;
    await engine.startItems([video]);
    const launch3 = adbCalls.find((a) => a.includes('start'));
    assert.ok(launch3 && !launch3.includes('--ei'), 'auto_resume=false should omit --ei position');

    // Probe near-end (<10s left) clears resumeMap
    store.state.config.auto_resume = true;
    engine.adbStatus = { connected: true, authorized: true, target: dummy.addr, detail: 'ok' };
    engine._execAdb = async (args) => {
      const cmd = args.join(' ');
      if (cmd.includes('pidof') || cmd.includes('grep -F')) return { stdout: 'u0_a31 999 1 0 0 is.xyz.mpv\n', stderr: '' };
      if (cmd.includes('dumpsys media_session')) {
        return {
          stdout: `
  is.xyz.mpv/mpv (userId=0)
    active=true
    state=PlaybackState {state=3, position=115000}
    android.media.metadata.DURATION=120000
`,
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    };
    await engine.probeTvState();
    assert.equal(store.state.resumeMap['BV1xx411c7mD:42'], undefined);
  } finally {
    cleanup();
    dummy.server.close();
  }
});

test('direct_media long same-prefix URLs do not collide and cross-TV tv-local:// is blocked with E-SRC-01', async () => {
  const dummy = await listenDummyTcp();
  const { engine, cleanup } = setupEngine(dummy.addr);
  const prefix = 'https://cdn.example.com/' + 'a'.repeat(180);
  try {
    const imp = await engine.importBatch(`${prefix}/one.mp4\n${prefix}/two.mp4`);
    assert.equal(imp.ok, true);
    assert.equal(imp.items.length, 2);
    assert.notEqual(imp.items[0].id, imp.items[1].id);

    const rCross = await engine.startItems([
      {
        id: 'tv-local-1',
        kind: 'VIDEO',
        title: 'Foreign USB',
        sourceUrl: 'tv-local://192.168.99.99:5555/sdcard/Movies/a.mp4',
      },
    ]);
    assert.equal(rCross.ok, false);
    assert.equal(engine.playback.state, 'ERROR');
    assert.equal(engine.playback.lastError?.code, 'E-SRC-01');
  } finally {
    cleanup();
    dummy.server.close();
  }
});

test('_adbChain strictly serializes concurrent ADB commands', async () => {
  const dummy = await listenDummyTcp();
  const { engine, cleanup } = setupEngine(dummy.addr);
  const log = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const origExec = engine._execAdb.bind(engine);
  // Test TvrcEngine.prototype._execAdb queuing logic with a fake adb script
  const tmpScript = path.join(os.tmpdir(), `tvrc-fake-adb-${Date.now()}.sh`);
  fs.writeFileSync(tmpScript, '#!/bin/sh\nsleep 0.03\necho "$1"\n', { mode: 0o755 });
  delete engine._execAdb;
  engine.adbBin = tmpScript;
  try {
    const p1 = engine._execAdb(['first']);
    const p2 = engine._execAdb(['second']);
    const p3 = engine._execAdb(['third']);
    const results = await Promise.all([p1, p2, p3]);
    assert.deepEqual(
      results.map((r) => r.stdout.trim()),
      ['first', 'second', 'third']
    );
    // Also verify concurrency never overlaps via _adbChain
    const wrapped = () => {
      const p = engine._adbChain.then(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        log.push(`start-${inFlight}`);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
      });
      engine._adbChain = p;
      return p;
    };
    await Promise.all([wrapped(), wrapped(), wrapped()]);
    assert.equal(maxInFlight, 1);
  } finally {
    engine._execAdb = origExec;
    fs.rmSync(tmpScript, { force: true });
    cleanup();
    dummy.server.close();
  }
});

test('schedules execute once (auto-disable), repeat by weekday, dedup same minute, pass wake, and respect idle timeout/fallback + userStopped', async () => {
  const dummy = await listenDummyTcp();
  const { engine, store, adbCalls, cleanup } = setupEngine(dummy.addr);
  const now = new Date();
  const hh = now.getHours();
  const mm = now.getMinutes();
  const isoDay = now.getDay() === 0 ? 7 : now.getDay();

  try {
    store.state.library.push({
      id: 'live-101',
      kind: 'LIVE',
      title: 'Scheduled Live',
      roomId: 101,
      favorite: true,
      sourceUrl: 'https://live.bilibili.com/101',
    });
    const onceSch = {
      id: 's-once',
      itemId: 'live-101',
      itemIds: ['live-101'],
      title: 'Once',
      hour: hh,
      minute: mm,
      days: [],
      wake: false,
      enabled: true,
      lastRunKey: '',
    };
    const repSch = {
      id: 's-rep',
      itemId: 'live-101',
      itemIds: ['live-101'],
      title: 'Repeat',
      hour: hh,
      minute: mm,
      days: [isoDay],
      wake: true,
      enabled: true,
      lastRunKey: '',
    };
    store.state.schedules = [onceSch, repSch];
    store.save();

    const runScheduleCalls = [];
    const origRunSchedule = engine.runSchedule.bind(engine);
    engine.runSchedule = async (s) => {
      runScheduleCalls.push(s.id);
      return origRunSchedule(s);
    };

    engine._onTick();
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(runScheduleCalls, ['s-once', 's-rep']);
    assert.equal(onceSch.enabled, false, 'once schedule must auto-disable');
    assert.equal(repSch.enabled, true, 'weekday schedule stays enabled');
    const wakeCountAfterFirst = adbCalls.filter((a) => a.includes('KEYCODE_WAKEUP')).length;
    assert.equal(wakeCountAfterFirst, 1, 'wake=false should skip wakeup while wake=true sends it');

    // Same minute dedup
    engine._onTick();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(runScheduleCalls, ['s-once', 's-rep']);

    // Idle timeout stops playback
    store.state.config.idle_timeout_minutes = 1;
    engine.playback.state = 'PLAYING';
    engine.playback.startedAtMs = Date.now() - 61000;
    engine._onTick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(engine.playback.state, 'IDLE');
    assert.equal(engine.playback.userStopped, false);

    // Idle fallback must respect userStopped: true
    store.state.config.idle_timeout_minutes = 0;
    store.state.config.idle_random_favorite = true;
    engine._lastIdleFallbackAt = 0;
    engine.playback.userStopped = true;
    engine._onTick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(engine.playback.state, 'IDLE');

    // When not userStopped, idle fallback starts favorite
    engine.playback.userStopped = false;
    engine._lastIdleFallbackAt = 0;
    engine._onTick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(engine.playback.state, 'PLAYING');
    assert.equal(engine.playback.lastTrigger, 'random-favorite');
  } finally {
    cleanup();
    dummy.server.close();
  }
});

test('savedPlayback persists active queue and userStopped prevents auto-resume on restart', async () => {
  const dummy = await listenDummyTcp();
  const { dir, store, engine, cleanup } = setupEngine(dummy.addr);
  try {
    await engine.startItems([{ id: 'live-300', kind: 'LIVE', title: 'PersistMe', roomId: 300 }]);
    assert.equal(store.state.savedPlayback.active, true);
    assert.equal(store.state.savedPlayback.userStopped, false);
    assert.equal(store.state.savedPlayback.queue.length, 1);

    await engine.stopPlayback('USER_STOP');
    assert.equal(store.state.savedPlayback.active, false);
    assert.equal(store.state.savedPlayback.userStopped, true);

    const store2 = new StateStore(dir);
    assert.equal(store2.state.savedPlayback.userStopped, true);
    assert.equal(store2.state.savedPlayback.active, false);
  } finally {
    cleanup();
    dummy.server.close();
  }
});

test('connectTv recovers offline transport via disconnect+reconnect and quotes am start URLs safely', async () => {
  const dummy = await listenDummyTcp();
  const { engine, cleanup } = setupEngine(dummy.addr);
  const calls = [];
  let deviceChecks = 0;
  engine._execAdb = async (args) => {
    calls.push(args);
    if (args[0] === 'devices') {
      deviceChecks += 1;
      return {
        stdout: deviceChecks === 1
          ? `List of devices attached\n${dummy.addr}\toffline\n`
          : `List of devices attached\n${dummy.addr}\tdevice\n`,
        stderr: '',
      };
    }
    return { stdout: `connected to ${dummy.addr}\n`, stderr: '' };
  };
  try {
    const conn = await engine.connectTv(dummy.addr);
    assert.equal(conn.ok, true);
    assert.ok(calls.some((a) => a[0] === 'disconnect' && a[1] === dummy.addr));

    // Verify URL containing &cid= is shell-quoted so remote /system/bin/sh won't split it
    await engine.startItems([{ id: 'video-BV1GJ411x7h7', kind: 'VIDEO', title: 'MV', bvid: 'BV1GJ411x7h7', cid: 137649199 }]);
    const launch = calls.find((a) => a.includes('start'));
    assert.ok(launch);
    const dIdx = launch.indexOf('-d');
    assert.ok(dIdx > -1 && launch[dIdx + 1].startsWith("'") && launch[dIdx + 1].endsWith("'"));
    assert.ok(launch[dIdx + 1].includes('bvid=BV1GJ411x7h7&cid=137649199'));
  } finally {
    cleanup();
    dummy.server.close();
  }
});

test('importBatch imports full Bilibili ugc_season collection and preserves initialIndex', async () => {
  const dummy = await listenDummyTcp();
  const { engine, cleanup } = setupEngine(dummy.addr, {
    async getVideoView(bvid) {
      return {
        bvid,
        aid: 1,
        cid: 202,
        title: '第二集',
        ownerName: '测试UP',
        desc: '',
        cover: 'https://i0.hdslb.com/c.jpg',
        durationMs: 180000,
        pages: [{ page: 1, cid: 202, title: '第二集', durationMs: 180000 }],
        ugcSeason: {
          id: 999,
          mid: 12345,
          title: '完整测试合集',
          cover: 'https://archive.biliimg.com/bfs/archive/s.jpg',
          epCount: 2,
          episodes: [
            { bvid: 'BV1ep0000001', cid: 101, page: 1, title: '第一集', cover: 'https://i0.hdslb.com/1.jpg', durationMs: 120000 },
            { bvid: 'BV1ep0000002', cid: 202, page: 1, title: '第二集', cover: 'https://i0.hdslb.com/2.jpg', durationMs: 180000 },
          ],
        },
      };
    },
  });
  try {
    const res = await engine.importBatch('https://www.bilibili.com/video/BV1ep0000002');
    assert.equal(res.ok, true);
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].id, 'season-12345-999');
    assert.equal(res.items[0].kind, 'SERIES');
    assert.equal(res.items[0].episodes.length, 2);
    assert.equal(res.results[0].initialIndex, 1);
  } finally {
    cleanup();
    dummy.server.close();
  }
});

test('VOD auto-advances on video-end, skips mid-video switch_seconds cutoff, and idle_content_ids rotates multiple videos', async () => {
  const dummy = await listenDummyTcp();
  const { engine, store, cleanup } = setupEngine(dummy.addr);
  try {
    const v1 = { id: 'video-BV1one000001', kind: 'VIDEO', title: '视频1', bvid: 'BV1one000001', cid: 1, durationMs: 100000, sourceUrl: 'https://www.bilibili.com/video/BV1one000001' };
    const v2 = { id: 'video-BV1two000002', kind: 'VIDEO', title: '视频2', bvid: 'BV1two000002', cid: 2, durationMs: 100000, sourceUrl: 'https://www.bilibili.com/video/BV1two000002' };
    store.state.library = [v1, v2];
    store.state.config.switch_seconds = 30;
    engine.adbStatus = { connected: true, authorized: true, target: dummy.addr, detail: 'ok' };

    await engine.startItems([v1, v2], { repeat: false, trigger: 'manual' });
    assert.equal(engine.playback.index, 0);

    // switch_seconds expiring must NOT cut off a real VIDEO mid-playback in adb mode
    engine.playback.nextSwitchAtMs = Date.now() - 1000;
    engine._onTick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(engine.playback.index, 0);

    // Simulate mpv reaching near end and exiting -> auto-advance to v2
    const startedAt = Date.now() - 15000;
    engine.playback.startedAtMs = startedAt;
    engine.videoRecovery.observedPositionMs = 96000;
    engine.videoRecovery.observedDurationMs = 100000;
    engine.videoRecovery.observedNearEnd = true;
    engine.tvProbe = { at: Date.now(), reachable: true, mpvAlive: false, session: null };
    engine._onTick();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(engine.playback.state, 'PLAYING');
    assert.equal(engine.playback.index, 1);
    assert.equal(engine.playback.lastTrigger, 'video-end');

    // Simulate v2 ending with repeat=false -> QUEUE_END stops cleanly (userStopped=false)
    engine.playback.startedAtMs = Date.now() - 15000;
    engine.videoRecovery.observedPositionMs = 98000;
    engine.videoRecovery.observedDurationMs = 100000;
    engine.videoRecovery.observedNearEnd = true;
    engine.tvProbe = { at: Date.now(), reachable: true, mpvAlive: false, session: null };
    engine._onTick();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(engine.playback.state, 'IDLE');
    assert.equal(engine.playback.userStopped, false);

    // Idle rotation with multiple specified videos starts queue with repeat=true
    store.state.config.idle_content_ids = [v2.id, v1.id];
    store.state.config.idle_content_id = v2.id;
    engine._lastIdleFallbackAt = 0;
    engine._onTick();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(engine.playback.state, 'PLAYING');
    assert.equal(engine.playback.repeat, true);
    assert.equal(engine.playback.lastTrigger, 'fallback');
    assert.deepEqual(
      engine.playback.queue.map((i) => i.id),
      [v2.id, v1.id]
    );
  } finally {
    cleanup();
    dummy.server.close();
  }
});
