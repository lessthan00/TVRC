import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTvLocalUri,
  filterUnreachableArpEntries,
  isAllowedLocalPath,
  isRandomizedMac,
  lookupMacVendor,
  parseForegroundPackage,
  parseLocalMediaScanOutput,
  parseMediaSession,
  parseProcessAlive,
  resolveTvLocalPlaybackUrl,
  stripPngPrefix,
} from '../lib/tv_probe.mjs';

test('parseMediaSession handles multiple ROM formats, prefers playing session, and parses metadata/position/duration', () => {
  const dump1 = `
Sessions Stack - have 3 sessions:
  com.other.app/main (userId=0)
    active=true
    state=PlaybackState {state=3, position=9999}
  is.xyz.mpv/mpv-paused (userId=0)
    active=true
    state=PlaybackState {state=2, position=15000}
    metadata: size=2, description=旧视频, null
  is.xyz.mpv/mpv-playing (userId=0)
    active=true
    state=PlaybackState {state=3, position=42500}
    android.media.metadata.TITLE=直播测试标题
    android.media.metadata.DURATION=300000
`;
  const s1 = parseMediaSession(dump1, 'is.xyz.mpv');
  assert.ok(s1);
  assert.equal(s1.playing, true);
  assert.equal(s1.state, 3);
  assert.equal(s1.positionMs, 42500);
  assert.equal(s1.durationMs, 300000);
  assert.equal(s1.title, '直播测试标题');

  const dump2 = `
    package=is.xyz.mpv
    active: true
    state=6, position=-1
    metadata: description=电影片名, 副标题, null size=1
  `;
  const s2 = parseMediaSession(dump2, 'is.xyz.mpv');
  assert.ok(s2);
  assert.equal(s2.state, 6);
  assert.equal(s2.stateLabel, '缓冲中');
  assert.equal(s2.playing, false);
  assert.equal(s2.positionMs, null);
  assert.equal(s2.title, '电影片名, 副标题');

  assert.equal(parseMediaSession(dump1, 'missing.pkg'), null);
  assert.equal(parseMediaSession('', 'is.xyz.mpv'), null);
});

test('parseForegroundPackage and parseProcessAlive parse ROM outputs accurately', () => {
  assert.equal(
    parseForegroundPackage('  mCurrentFocus=Window{a1b2c3d u0 is.xyz.mpv/is.xyz.mpv.MPVActivity}'),
    'is.xyz.mpv'
  );
  assert.equal(
    parseForegroundPackage('  topResumedActivity=ActivityRecord{abc u0 com.mitv.tvhome/.MainActivity t1}'),
    'com.mitv.tvhome'
  );
  assert.equal(parseForegroundPackage('  mFocusedApp=AppWindowToken{xyz com.example.tv/.Player}'), 'com.example.tv');
  assert.equal(parseForegroundPackage('no match here'), '');

  assert.equal(parseProcessAlive('12345 67890\n', 'is.xyz.mpv'), true);
  // Android 6.0.1 toybox pidof bug returning dozens of unrelated system PIDs
  assert.equal(parseProcessAlive('1 2 3 5 7 8 9 10 11 12 13 14 16 17\n', 'is.xyz.mpv'), false);
  assert.equal(parseProcessAlive('u0_a99 1234 1 0 0 grep is.xyz.mpv\n', 'is.xyz.mpv'), false);
  assert.equal(parseProcessAlive('u0_a99 1234 1 0 0 is.xyz.mpv\n', 'is.xyz.mpv'), true);
  assert.equal(parseProcessAlive('u0_a99 1234 1 0 0 is.xyz.mpv.other\n', 'is.xyz.mpv'), false);
  assert.equal(parseProcessAlive('', 'is.xyz.mpv'), false);
});

test('parseMediaSession handles Xiaomi MiTV4C Android 6.0.1 dumpsys output and stripPngPrefix removes screencap debug text', () => {
  const mitvDump = `MEDIA SESSION SERVICE (dumpsys media_session)
1 Sessions:
mpv is.xyz.mpv/mpv
  ownerPid=9109, ownerUid=10031, userId=0
  package=is.xyz.mpv
  active=true
  state=PlaybackState {state=3, position=17000, buffered position=0, speed=1.0, updated=3449130, actions=262918, custom actions=[], active item id=-1, error=null}
  metadata:size=5, description=video?bvid=BV1GJ411x7h7&cid=137649199, null, null
`;
  const s = parseMediaSession(mitvDump, 'is.xyz.mpv');
  assert.ok(s);
  assert.equal(s.playing, true);
  assert.equal(s.state, 3);
  assert.equal(s.positionMs, 17000);
  assert.equal(s.title, 'video?bvid=BV1GJ411x7h7&cid=137649199');

  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  const raw = Buffer.concat([Buffer.from('argc: 2 \n'), pngMagic]);
  assert.deepEqual(stripPngPrefix(raw), pngMagic);
  assert.equal(stripPngPrefix(Buffer.from('not a png')), null);
});

test('parseLocalMediaScanOutput handles NUL-delimited UTF-8/spaces, diagnostics, and 300-item cap', () => {
  const records = [
    'VOLUME:public:8,1 mounted 1234-5678',
    'ROOT:/storage/1234-5678',
    'DENIED:/mnt/media_rw/locked',
    'SCAN_ERROR:/mnt/usb0',
    '/storage/1234-5678/./电影 合集/我的 视频 #1.mp4',
    '/storage/1234-5678/电影 合集/我的 视频 #1.mp4', // duplicate
    '/etc/passwd.mp4', // disallowed
    '/sdcard/Movies/测试?.mkv',
  ];
  const parsed = parseLocalMediaScanOutput(records.join('\0') + '\0', '192.168.10.50', 5555);
  assert.equal(parsed.diagnostics.length, 4);
  assert.deepEqual(parsed.diagnostics.map((d) => d.kind), ['VOLUME', 'ROOT', 'DENIED', 'SCAN_ERROR']);
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.files[0].name, '我的 视频 #1.mp4');
  assert.equal(parsed.files[0].tvAddress, '192.168.10.50:5555');
  assert.ok(parsed.files[0].url.startsWith('tv-local://192.168.10.50:5555/'));
  assert.ok(parsed.files[1].url.includes('%3F'));

  const many = Array.from({ length: 350 }, (_, i) => `/sdcard/Movies/v${i}.mp4`).join('\0') + '\0';
  assert.equal(parseLocalMediaScanOutput(many, '192.168.10.50', 5555).files.length, 300);
});

test('isAllowedLocalPath, buildTvLocalUri, and resolveTvLocalPlaybackUrl block traversal and cross-TV playback', () => {
  assert.equal(isAllowedLocalPath('/sdcard/Movies/a.mp4'), true);
  assert.equal(isAllowedLocalPath('/storage/ABCD-1234/sub/b.mkv'), true);
  assert.equal(isAllowedLocalPath('/storage/emulated/0/a.mp4'), false);
  assert.equal(isAllowedLocalPath('/sdcard/Movies/../Secret/a.mp4'), false);
  assert.equal(isAllowedLocalPath('/sdcard/Movies/script.sh'), false);
  assert.equal(isAllowedLocalPath('/mnt/usb0/clip.ts'), true);
  assert.equal(isAllowedLocalPath('relative/a.mp4'), false);

  const uri = buildTvLocalUri('192.168.10.50', 5555, '/sdcard/Movies/测试 #1.mp4');
  assert.equal(
    uri,
    'tv-local://192.168.10.50:5555/sdcard/Movies/%E6%B5%8B%E8%AF%95%20%231.mp4'
  );
  assert.deepEqual(
    resolveTvLocalPlaybackUrl(uri, '192.168.10.50', 5555),
    { url: 'file:///sdcard/Movies/%E6%B5%8B%E8%AF%95%20%231.mp4' }
  );
  const crossTv = resolveTvLocalPlaybackUrl(uri, '192.168.10.99', 5555);
  assert.ok(crossTv?.error?.includes('不一致'));
  const traversal = resolveTvLocalPlaybackUrl(
    'tv-local://192.168.10.50:5555/sdcard/Movies/..%2f..%2fetc/passwd.mp4',
    '192.168.10.50',
    5555
  );
  assert.ok(traversal?.error?.includes('不允许'));
  assert.equal(resolveTvLocalPlaybackUrl('https://example.com/a.mp4', '192.168.10.50', 5555), null);
});

test('isRandomizedMac and lookupMacVendor behave properly', () => {
  assert.equal(isRandomizedMac('02:11:22:33:44:55'), true);
  assert.equal(isRandomizedMac('DA:A1:19:00:00:01'), true);
  assert.equal(isRandomizedMac('00:11:22:33:44:55'), false);
  assert.equal(isRandomizedMac(''), false);
  assert.equal(lookupMacVendor('02:11:22:33:44:55'), '');
  assert.equal(lookupMacVendor('00:11'), '');
  assert.equal(typeof lookupMacVendor('FC:64:BA:11:22:33'), 'string');
});

test('filterUnreachableArpEntries excludes FAILED/INCOMPLETE ARP placeholders without MAC', () => {
  const entries = [
    { ip: '192.168.10.2', mac: '', state: 'FAILED' },
    { ip: '192.168.10.3', mac: '', state: 'INCOMPLETE' },
    { ip: '192.168.10.4', mac: 'AA:BB:CC:DD:EE:FF', state: 'FAILED' },
    { ip: '192.168.10.5', mac: '11:22:33:44:55:66', state: 'INCOMPLETE' },
    { ip: '192.168.10.6', mac: '22:33:44:55:66:77', state: 'REACHABLE' },
    { ip: '192.168.10.7', mac: '33:44:55:66:77:88', state: 'FAILED' },
  ];
  const res = filterUnreachableArpEntries(entries, new Set(['192.168.10.7']));
  assert.deepEqual(
    res.map((r) => r.ip),
    ['192.168.10.4', '192.168.10.5']
  );
});
