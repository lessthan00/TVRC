import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedGoogleVideoHost,
  isAllowedYoutubeSegUrl,
  isValidYoutubeId,
  parseYoutubeUrl,
  rewriteHlsPlaylist,
} from '../lib/youtube.mjs';
import { isAllowedCoverHost, parseSource } from '../lib/bili.mjs';
import { expandPlayableItems } from '../lib/store.mjs';

test('parseYoutubeUrl handles videos, shorts, live, playlists, channels, and rejects credentials', () => {
  assert.deepEqual(parseYoutubeUrl('https://www.youtube.com/watch?v=kPK1TVtO-Pk'), {
    type: 'yt_video',
    videoId: 'kPK1TVtO-Pk',
    url: 'https://www.youtube.com/watch?v=kPK1TVtO-Pk',
  });
  assert.deepEqual(parseYoutubeUrl('https://youtu.be/dQw4w9WgXcQ?t=10'), {
    type: 'yt_video',
    videoId: 'dQw4w9WgXcQ',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  });
  assert.deepEqual(parseYoutubeUrl('https://www.youtube.com/@wujixuanshi'), {
    type: 'yt_channel',
    handle: '@wujixuanshi',
    url: 'https://www.youtube.com/@wujixuanshi/videos',
  });
  assert.deepEqual(parseYoutubeUrl('https://www.youtube.com/playlist?list=PL1234567890'), {
    type: 'yt_channel',
    listId: 'PL1234567890',
    url: 'https://www.youtube.com/playlist?list=PL1234567890',
  });
  assert.equal(parseYoutubeUrl('https://user:pass@www.youtube.com/@wujixuanshi'), null);
  assert.equal(parseSource('https://www.youtube.com/@wujixuanshi').type, 'yt_channel');
  assert.equal(parseSource('https://www.youtube.com/watch?v=kPK1TVtO-Pk').type, 'yt_video');
});

test('YouTube SSRF guards, cover host whitelist, HLS rewrite, and episode expansion', () => {
  assert.equal(isValidYoutubeId('kPK1TVtO-Pk'), true);
  assert.equal(isValidYoutubeId('../etc'), false);
  assert.equal(isAllowedGoogleVideoHost('rr1---sn-qja5mc-5v.googlevideo.com'), true);
  assert.equal(isAllowedGoogleVideoHost('evil-googlevideo.com'), false);
  assert.equal(isAllowedYoutubeSegUrl('https://rr1---sn-qja5mc-5v.googlevideo.com/videoplayback?id=1'), true);
  assert.equal(isAllowedYoutubeSegUrl('http://127.0.0.1:8108/api/state'), false);
  assert.equal(isAllowedYoutubeSegUrl('https://user:pass@rr1.googlevideo.com/x'), false);
  assert.equal(isAllowedCoverHost('i.ytimg.com'), true);

  const rewritten = rewriteHlsPlaylist('#EXTM3U\n#EXTINF:5.0,\nhttps://rr1.googlevideo.com/seg1?a=1&b=2\n', '/yt/seg');
  assert.ok(rewritten.includes('/yt/seg?u=https%3A%2F%2Frr1.googlevideo.com%2Fseg1%3Fa%3D1%26b%3D2'));

  const expanded = expandPlayableItems({
    id: 'yt-ch-wujixuanshi',
    kind: 'SERIES',
    title: '未明子',
    episodes: [
      { id: 'yt:kPK1TVtO-Pk', kind: 'VIDEO', title: 'V1', ytId: 'kPK1TVtO-Pk', sourceUrl: 'https://www.youtube.com/watch?v=kPK1TVtO-Pk' },
      { id: 'yt:cntqMX3v8xY', kind: 'VIDEO', title: 'V2', ytId: 'cntqMX3v8xY', sourceUrl: 'https://www.youtube.com/watch?v=cntqMX3v8xY' },
    ],
  });
  assert.equal(expanded.length, 2);
  assert.equal(expanded[0].id, 'yt-ch-wujixuanshi::yt:kPK1TVtO-Pk');
  assert.equal(expanded[1].id, 'yt-ch-wujixuanshi::yt:cntqMX3v8xY');
});
