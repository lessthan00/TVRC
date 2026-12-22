import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactStreamUrl } from '../lib/bili.mjs';
import {
  createDefaultState,
  hashPin,
  migrateLegacyConfig,
  resumeKey,
  StateStore,
  validateConfig,
  verifyPin,
} from '../lib/store.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tvrc-store-test-'));
}

test('StateStore persists atomically and backs up corrupt JSON before resetting defaults', () => {
  const dir = makeTempDir();
  try {
    const s1 = new StateStore(dir);
    s1.state.config.tv = '192.168.1.99:5555';
    s1.save();
    assert.equal(fs.existsSync(path.join(dir, 'state.json.tmp')), false);

    const s2 = new StateStore(dir);
    assert.equal(s2.state.config.tv, '192.168.1.99:5555');

    fs.writeFileSync(path.join(dir, 'state.json'), '{not valid json', 'utf8');
    const s3 = new StateStore(dir);
    assert.equal(s3.state.config.port, 8100);
    const files = fs.readdirSync(dir);
    assert.ok(files.some((f) => f.startsWith('state.json.corrupt-')), 'corrupt backup should be created');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validateConfig checks exact boundaries and rejects illegal values', () => {
  const base = createDefaultState().config;
  assert.deepEqual(validateConfig(base), []);

  assert.deepEqual(
    validateConfig({
      ...base,
      switch_seconds: 30,
      status_seconds: 3,
      pick_count: 1,
      port: 1024,
      idle_timeout_minutes: 0,
      live_qn: 80,
      control_mode: 'demo',
      tv: '192.168.10.50:5555',
    }),
    []
  );
  assert.deepEqual(
    validateConfig({
      ...base,
      switch_seconds: 86400,
      status_seconds: 600,
      pick_count: 50,
      port: 65535,
      idle_timeout_minutes: 1440,
      live_qn: 10000,
      control_mode: 'adb',
    }),
    []
  );

  assert.ok(validateConfig({ ...base, switch_seconds: 29 }).length > 0);
  assert.ok(validateConfig({ ...base, switch_seconds: 86401 }).length > 0);
  assert.ok(validateConfig({ ...base, status_seconds: 2 }).length > 0);
  assert.ok(validateConfig({ ...base, status_seconds: 601 }).length > 0);
  assert.ok(validateConfig({ ...base, pick_count: 0 }).length > 0);
  assert.ok(validateConfig({ ...base, pick_count: 51 }).length > 0);
  assert.ok(validateConfig({ ...base, port: 8099 }).length > 0);
  assert.ok(validateConfig({ ...base, port: 1023 }).length > 0);
  assert.ok(validateConfig({ ...base, port: 65536 }).length > 0);
  assert.ok(validateConfig({ ...base, idle_timeout_minutes: -1 }).length > 0);
  assert.ok(validateConfig({ ...base, idle_timeout_minutes: 1441 }).length > 0);
  assert.ok(validateConfig({ ...base, live_qn: 999 }).length > 0);
  assert.ok(validateConfig({ ...base, control_mode: 'ssh' }).length > 0);
  assert.ok(validateConfig({ ...base, tv: '192.168.1.5:99999' }).length > 0);
  assert.ok(validateConfig({ ...base, tv: '192.168.1.5:0' }).length > 0);
  assert.ok(validateConfig({ ...base, tv: '192.168.1.5:notaport' }).length > 0);
  assert.ok(validateConfig({ ...base, tv: 'bad host with spaces' }).length > 0);
});

test('migrateLegacyConfig is idempotent and converts legacy Termux fields properly', () => {
  const legacyJson = JSON.stringify({
    port: 8099,
    control_port: 8888,
    setup_seen: false,
    switch_seconds: 5,
    status_seconds: 999,
    pick_count: 100,
    idle_timeout_minutes: -5,
    live_qn: 123,
    rooms: [21452505, '6', 6, -1, 0],
    tv: '192.168.1.20:5555',
  });
  const first = migrateLegacyConfig(legacyJson);
  assert.equal(first.ok, true);
  assert.equal(first.config.port, 8100);
  assert.equal(first.config.wizard_completed, false);
  assert.equal(first.config.switch_seconds, 30);
  assert.equal(first.config.status_seconds, 600);
  assert.equal(first.config.pick_count, 50);
  assert.equal(first.config.idle_timeout_minutes, 0);
  assert.equal(first.config.live_qn, 250);
  assert.deepEqual(first.config.rooms, [21452505, 6]);
  assert.ok(first.notes.some((n) => n.includes('8099')));
  assert.ok(first.notes.some((n) => n.includes('control_port')));

  const second = migrateLegacyConfig(first.config);
  assert.equal(second.ok, true);
  assert.deepEqual(second.config, first.config);

  const bad = migrateLegacyConfig('{broken');
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length > 0);
});

test('hashPin, verifyPin, redactStreamUrl, and resumeKey behave securely and consistently', () => {
  const { salt, hash } = hashPin('2468');
  assert.equal(verifyPin('2468', salt, hash), true);
  assert.equal(verifyPin('0000', salt, hash), false);
  assert.equal(verifyPin('2468', '', hash), false);
  assert.equal(verifyPin('2468', salt, 'not-hex'), false);

  const raw = 'fetch http://192.168.1.2:8100/0123456789abcdef0123456789abcdef/stream?foo=1 failed';
  assert.equal(redactStreamUrl(raw), 'fetch 已隐藏的媒体地址 failed');

  assert.equal(resumeKey({ id: 'v1', bvid: 'BV1xx411c7mD', cid: 101 }), 'BV1xx411c7mD:101');
  assert.equal(resumeKey({ id: 'v1', bvid: 'BV1xx411c7mD', cid: 202 }), 'BV1xx411c7mD:202');
  assert.equal(resumeKey({ id: 'local-1' }), 'local-1:0');
  assert.equal(resumeKey(null), '');
});
