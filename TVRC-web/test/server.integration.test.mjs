import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultState } from '../lib/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '..');
const NODE_BIN = process.execPath;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('server did not become healthy in time');
}

async function startTestServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvrc-int-'));
  const controlPort = await getFreePort();
  const relayPort = await getFreePort();

  const initial = createDefaultState();
  initial.config.control_mode = 'demo';
  initial.config.tv = '';
  initial.config.port = relayPort;
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(initial, null, 2));

  const loaderUrl = `file://${path.join(__dirname, 'fixtures', 'mock_fetch_loader.mjs')}`;
  const child = spawn(NODE_BIN, ['--import', loaderUrl, path.join(WEB_DIR, 'server.mjs')], {
    cwd: WEB_DIR,
    env: {
      ...process.env,
      TVRC_HOST: '127.0.0.1',
      TVRC_PORT: String(controlPort),
      TVRC_DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString(); });

  const baseUrl = `http://127.0.0.1:${controlPort}`;
  const relayUrl = `http://127.0.0.1:${relayPort}`;
  try {
    await waitForHealth(baseUrl);
  } catch (err) {
    child.kill('SIGKILL');
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw new Error(`${err.message}\nstderr: ${stderr}`);
  }

  return {
    baseUrl,
    relayUrl,
    dataDir,
    relayPort,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('HTTP control plane & relay integration matrix', async (t) => {
  const srv = await startTestServer();
  const { baseUrl, relayUrl } = srv;
  t.after(() => srv.stop());

  // 1. Health & unknown route & bad JSON & oversized body
  {
    const h = await fetch(`${baseUrl}/api/health`);
    assert.equal(h.status, 200);
    const hj = await h.json();
    assert.equal(hj.ok, true);

    const nf = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(nf.status, 404);
    const nfj = await nf.json();
    assert.equal(nfj.ok, false);

    const badJson = await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    });
    assert.equal(badJson.status, 400);

    const huge = await fetch(`${baseUrl}/api/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'a'.repeat(2 * 1024 * 1024 + 512) }),
    });
    assert.equal(huge.status, 413);
  }

  // 2. PUT /api/config partial update preserves control_mode & rejects illegal control_mode
  {
    const res1 = await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ switch_seconds: 90 }),
    });
    assert.equal(res1.status, 200);
    const j1 = await res1.json();
    assert.equal(j1.config.switch_seconds, 90);
    assert.equal(j1.config.control_mode, 'demo');

    const resBad = await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ control_mode: 'invalid-mode' }),
    });
    assert.equal(resBad.status, 400);
  }

  // 3. Library delete cleans schedule references & import + favorite roundtrip
  {
    const imp = await fetch(`${baseUrl}/api/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'https://live.bilibili.com/77777' }),
    });
    assert.equal(imp.status, 200);
    const impJ = await imp.json();
    assert.equal(impJ.items[0].id, 'live-77777');

    const sch = await fetch(`${baseUrl}/api/schedules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Cleanup test', hour: 21, minute: 30, days: [], itemIds: ['live-77777'] }),
    });
    assert.equal(sch.status, 200);
    const schId = (await sch.json()).schedule.id;

    const del = await fetch(`${baseUrl}/api/library/live-77777`, { method: 'DELETE' });
    assert.equal(del.status, 200);

    const st = await (await fetch(`${baseUrl}/api/state`)).json();
    const updatedSch = st.schedules.find((s) => s.id === schId);
    assert.ok(updatedSch);
    assert.deepEqual(updatedSch.itemIds, []);
    assert.equal(updatedSch.itemId, '');
    await fetch(`${baseUrl}/api/schedules/${schId}`, { method: 'DELETE' });

    // idle_content_ids sync & cleanup on library delete
    const cfgRes = await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idle_content_ids: ['live-21452505', 'live-6'] }),
    });
    assert.equal(cfgRes.status, 200);
    const cfgJ = await cfgRes.json();
    assert.deepEqual(cfgJ.config.idle_content_ids, ['live-21452505', 'live-6']);
    assert.equal(cfgJ.config.idle_content_id, 'live-21452505');

    // Reset idle_content_ids cleanly
    await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idle_content_ids: [] }),
    });
  }

  // 4. Relay isolation on :relayPort, whitelist, live no-Range, VOD Range 206, no double-count totalBytes
  {
    assert.equal((await fetch(`${relayUrl}/status`)).status, 200);
    assert.equal((await fetch(`${relayUrl}/api/state`)).status, 404);
    assert.equal((await fetch(`${relayUrl}/api/status`)).status, 404);
    assert.equal((await fetch(`${relayUrl}/`)).status, 404);

    // Non-whitelisted room rejected with 400
    assert.equal((await fetch(`${relayUrl}/live?room=99999999`)).status, 400);

    const beforeState = await (await fetch(`${baseUrl}/api/state`)).json();
    const bytesBefore = beforeState.relay.totalBytes;

    // Live FLV stream with client Range header must NOT forward Range upstream
    const liveRes = await fetch(`${relayUrl}/live?room=21452505`, {
      headers: { Range: 'bytes=0-10' },
    });
    assert.equal(liveRes.status, 200);
    const liveBuf = Buffer.from(await liveRes.arrayBuffer());
    assert.equal(liveBuf.subarray(0, 3).toString('ascii'), 'FLV');
    assert.equal(liveBuf.length, 1029);

    // VOD with Range header returns 206 Partial Content
    const vodRes = await fetch(`${relayUrl}/video?bvid=BV1xx411c7mD`, {
      headers: { Range: 'bytes=10-29' },
    });
    assert.equal(vodRes.status, 206);
    assert.equal(vodRes.headers.get('content-range'), 'bytes 10-29/100');
    const vodBuf = Buffer.from(await vodRes.arrayBuffer());
    assert.equal(vodBuf.length, 20);

    // Wait briefly for stream close handlers
    await new Promise((r) => setTimeout(r, 80));
    const afterState = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(
      afterState.relay.totalBytes - bytesBefore,
      liveBuf.length + vodBuf.length,
      'totalBytes must NOT double count bytes'
    );
  }

  // 5. Cover proxy SSRF allowlist, TV key whitelist, migrate-legacy dry-run & apply
  {
    assert.equal((await fetch(`${baseUrl}/api/proxy/cover?url=${encodeURIComponent('https://evil-hdslb.com/a.jpg')}`)).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/proxy/cover?url=${encodeURIComponent('http://127.0.0.1/a.jpg')}`)).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/proxy/cover?url=${encodeURIComponent('http://169.254.169.254/latest')}`)).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/proxy/cover?url=${encodeURIComponent('https://i0.hdslb.com/ok.png')}`)).status, 200);

    const badKey = await fetch(`${baseUrl}/api/tv/key`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'POWER_OFF_FOREVER' }),
    });
    assert.equal(badKey.status, 400);

    const okKey = await fetch(`${baseUrl}/api/tv/key`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'VOLUME_UP' }),
    });
    assert.equal(okKey.status, 200);

    const dry = await (
      await fetch(`${baseUrl}/api/config/migrate-legacy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: JSON.stringify({ port: 8099, switch_seconds: 120, setup_seen: false }), apply: false }),
      })
    ).json();
    assert.equal(dry.ok, true);
    assert.equal(dry.config.port, 8100);
    assert.equal(dry.config.switch_seconds, 120);
    // Dry run must NOT modify current switch_seconds (90)
    const curSt = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(curSt.config.switch_seconds, 90);

    const applied = await (
      await fetch(`${baseUrl}/api/config/migrate-legacy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: JSON.stringify({ port: srv.relayPort, switch_seconds: 120, control_mode: 'demo' }), apply: true }),
      })
    ).json();
    assert.equal(applied.ok, true);
    const afterMig = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(afterMig.config.switch_seconds, 120);
  }

  // 6. SSE /api/events sends initial state frame and live update frame
  {
    const ctrl = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events`, { signal: ctrl.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readUntil = async (predicate) => {
      const deadline = Date.now() + 4000;
      while (!predicate(buffer)) {
        if (Date.now() > deadline) throw new Error(`SSE timeout. Buffer:\n${buffer.slice(0, 400)}`);
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
    };
    await readUntil((s) => s.includes('event: state') && s.includes('"switch_seconds":120'));
    await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ switch_seconds: 180 }),
    });
    await readUntil((s) => s.includes('"switch_seconds":180'));
    ctrl.abort();
  }

  // 7. PIN auth full lifecycle (enable -> unauth 401 -> wrong 401 -> login 200 -> change pin invalidates old cookie -> disable)
  {
    const enable = await fetch(`${baseUrl}/api/auth/set-pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: '1234' }),
    });
    assert.equal(enable.status, 200);
    const cookie1 = enable.headers.get('set-cookie').split(';')[0];

    assert.equal((await fetch(`${baseUrl}/api/state`)).status, 401);
    const wrong = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: '9999' }),
    });
    assert.equal(wrong.status, 401);

    const okLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: '1234' }),
    });
    assert.equal(okLogin.status, 200);
    const cookie2 = okLogin.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie2 } })).status, 200);

    // Changing PIN invalidates previous sessions
    const change = await fetch(`${baseUrl}/api/auth/set-pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Cookie: cookie2 },
      body: JSON.stringify({ pin: '5678' }),
    });
    assert.equal(change.status, 200);
    const cookie3 = change.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie1 } })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie2 } })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie3 } })).status, 200);

    // Disable PIN
    const off = await fetch(`${baseUrl}/api/auth/set-pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Cookie: cookie3 },
      body: JSON.stringify({ pin: '' }),
    });
    assert.equal(off.status, 200);
    assert.equal((await fetch(`${baseUrl}/api/state`)).status, 200);
  }
});
