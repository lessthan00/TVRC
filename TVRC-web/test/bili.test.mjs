import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  BiliClient,
  detectDirectMedia,
  detectLegacyWebSite,
  extractUrls,
  isAllowedCoverHost,
  isValidBvid,
  normalizeCoverUrl,
  parseDurationTextMs,
  parseSource,
  parseWbiKeys,
  pickBiliUrl,
  signWbiParams,
  splitBatchInputs,
} from '../lib/bili.mjs';

function makeJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('parseSource recognizes live, video, multi-P, season, series, medialist, up, short link, direct media, legacy web, and rejects invalid/credentialed URLs', () => {
  assert.deepEqual(parseSource('21452505'), { type: 'live', roomId: 21452505 });
  assert.deepEqual(parseSource('https://live.bilibili.com/blanc/6?visit_id=abc'), { type: 'live', roomId: 6 });
  assert.deepEqual(parseSource('https://b23.tv/abcDEF1'), { type: 'short_link', url: 'https://b23.tv/abcDEF1' });
  assert.deepEqual(parseSource('https://bili2233.cn/xyz123'), { type: 'short_link', url: 'https://bili2233.cn/xyz123' });
  assert.deepEqual(parseSource('BV1xx411c7mD'), { type: 'video', bvid: 'BV1xx411c7mD', page: 1 });
  assert.deepEqual(parseSource('https://www.bilibili.com/video/BV1xx411c7mD?p=3&t=42'), {
    type: 'video',
    bvid: 'BV1xx411c7mD',
    page: 3,
  });
  assert.deepEqual(parseSource('https://space.bilibili.com/12345/lists/67890?type=season'), {
    type: 'season',
    mid: 12345,
    seasonId: 67890,
  });
  assert.deepEqual(parseSource('https://space.bilibili.com/12345/lists/67890?type=series'), {
    type: 'series',
    mid: 12345,
    listId: 67890,
  });
  assert.deepEqual(parseSource('https://www.bilibili.com/list/12345?sid=99&business=space_collection'), {
    type: 'medialist',
    mid: 12345,
    listId: 99,
  });
  assert.deepEqual(parseSource('https://www.bilibili.com/medialist/play/12345?business_id=77&business=space_series'), {
    type: 'series',
    mid: 12345,
    listId: 77,
  });
  assert.deepEqual(parseSource('https://space.bilibili.com/12345/channel/collectiondetail?sid=5566'), {
    type: 'season',
    mid: 12345,
    seasonId: 5566,
  });
  assert.deepEqual(parseSource('https://space.bilibili.com/987654/video'), {
    type: 'up',
    mid: 987654,
  });
  assert.deepEqual(parseSource('https://cdn.example.com/path/demo.mp4?token=1'), {
    type: 'direct_media',
    url: 'https://cdn.example.com/path/demo.mp4?token=1',
  });
  assert.deepEqual(parseSource('https://www.douyin.com/video/123456'), {
    type: 'web_page',
    site: '抖音',
    url: 'https://www.douyin.com/video/123456',
  });
  assert.deepEqual(parseSource('https://www.youtube.com/watch?v=abc'), {
    type: 'web_page',
    site: 'YouTube',
    url: 'https://www.youtube.com/watch?v=abc',
  });
  // Credentialed URLs must be rejected
  assert.equal(detectDirectMedia('https://user:pass@cdn.example.com/video.mp4'), null);
  assert.equal(detectLegacyWebSite('https://user:pass@www.youtube.com/watch?v=1'), null);
  assert.deepEqual(parseSource('https://user:pass@cdn.example.com/video.mp4'), { type: 'unknown' });
  assert.deepEqual(parseSource('https://user:pass@live.bilibili.com/21452505'), { type: 'unknown' });
  assert.deepEqual(parseSource('https://user:pass@www.bilibili.com/video/BV1xx411c7mD'), { type: 'unknown' });
  assert.deepEqual(parseSource('https://user:pass@b23.tv/abcDEF1'), { type: 'unknown' });
  assert.deepEqual(parseSource('not-a-valid-source'), { type: 'unknown' });
  assert.deepEqual(parseSource('   \u200b  '), { type: 'unknown' });
});

test('extractUrls, pickBiliUrl, splitBatchInputs, and isValidBvid handle mixed share text and comments', () => {
  const share = '【标题】超赞视频\u200b https://b23.tv/abc123，还有 https://example.com/a.mp4。';
  assert.deepEqual(extractUrls(share), ['https://b23.tv/abc123', 'https://example.com/a.mp4']);
  assert.equal(pickBiliUrl('看看这个 https://example.com/x 和 https://www.bilibili.com/video/BV1xx411c7mD'), 'https://www.bilibili.com/video/BV1xx411c7mD');

  assert.deepEqual(
    splitBatchInputs('# 注释\n21452505\n\nBV1xx411c7mD\n  https://live.bilibili.com/6  '),
    ['21452505', 'BV1xx411c7mD', 'https://live.bilibili.com/6']
  );
  assert.deepEqual(
    splitBatchInputs('https://live.bilibili.com/6 和 https://b23.tv/xyz'),
    ['https://live.bilibili.com/6', 'https://b23.tv/xyz']
  );
  assert.equal(isValidBvid('BV1xx411c7mD'), true);
  assert.equal(isValidBvid('av170001'), false);
  assert.equal(isValidBvid('BV12'), false);
});

test('detectDirectMedia and detectLegacyWebSite enforce protocol/port/extension rules', () => {
  assert.equal(detectDirectMedia('http://192.168.1.2/a.m3u8'), 'http://192.168.1.2/a.m3u8');
  assert.equal(detectDirectMedia('https://example.com/file.MKV'), 'https://example.com/file.MKV');
  assert.equal(detectDirectMedia('ftp://example.com/file.mp4'), null);
  assert.equal(detectDirectMedia('https://example.com/page.html'), null);
  assert.equal(detectDirectMedia('https://example.com/noext'), null);

  assert.equal(detectLegacyWebSite('https://m.iqiyi.com/v_123.html'), '爱奇艺');
  assert.equal(detectLegacyWebSite('https://www.iq.com/play/abc'), '爱奇艺');
  assert.equal(detectLegacyWebSite('https://youtu.be/dQw4w9WgXcQ'), 'YouTube');
  assert.equal(detectLegacyWebSite('http://www.douyin.com/video/1'), null);
  assert.equal(detectLegacyWebSite('https://www.douyin.com:8443/video/1'), null);
  assert.equal(detectLegacyWebSite('https://evil-douyin.com/video/1'), null);
});

test('signWbiParams, parseWbiKeys, parseDurationTextMs, and normalizeCoverUrl match fixed vectors', () => {
  const nav = {
    data: {
      wbi_img: {
        img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
        sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
      },
    },
  };
  const keys = parseWbiKeys(nav);
  assert.deepEqual(keys, {
    imgKey: '7cd084941338484aae1ad9425b84077c',
    subKey: '4932caff0ff746eab6f01bf08b70ac45',
  });
  assert.equal(parseWbiKeys({ data: {} }), null);

  // Known WBI mixin key for the standard Bilibili doc vector
  const wts = 1702204169;
  const signed = signWbiParams({ foo: '114', bar: '514', baz: 1919810 }, keys.imgKey, keys.subKey, wts);
  const expectedQuery = 'bar=514&baz=1919810&foo=114&wts=1702204169';
  const expectedMixin = 'ea1db124af3c7062474693fa704f4ff8';
  const expectedRid = crypto.createHash('md5').update(`${expectedQuery}${expectedMixin}`).digest('hex');
  assert.equal(signed, `${expectedQuery}&w_rid=${expectedRid}`);

  assert.equal(parseDurationTextMs('03:05'), 185000);
  assert.equal(parseDurationTextMs('01:02:03'), 3723000);
  assert.equal(parseDurationTextMs(120), 120000);
  assert.equal(parseDurationTextMs('bad'), 0);
  assert.equal(parseDurationTextMs(''), 0);

  assert.equal(normalizeCoverUrl('//i0.hdslb.com/a.jpg'), 'https://i0.hdslb.com/a.jpg');
  assert.equal(normalizeCoverUrl('http://i0.hdslb.com/a.jpg'), 'https://i0.hdslb.com/a.jpg');
  assert.equal(normalizeCoverUrl(''), '');
});

test('isAllowedCoverHost prevents SSRF bypasses', () => {
  assert.equal(isAllowedCoverHost('i0.hdslb.com'), true);
  assert.equal(isAllowedCoverHost('hdslb.com'), true);
  assert.equal(isAllowedCoverHost('archive.biliimg.com'), true);
  assert.equal(isAllowedCoverHost('upos-sz-mirror.bilivideo.com'), true);
  assert.equal(isAllowedCoverHost('evil-hdslb.com'), false);
  assert.equal(isAllowedCoverHost('hdslb.com.evil.com'), false);
  assert.equal(isAllowedCoverHost('127.0.0.1'), false);
  assert.equal(isAllowedCoverHost('169.254.169.254'), false);
  assert.equal(isAllowedCoverHost('localhost'), false);
  assert.equal(isAllowedCoverHost('http://127.0.0.1/x.png'), false);
  assert.equal(isAllowedCoverHost(''), false);
});

test('BiliClient caches anchor names, prefers http_stream/flv/avc, validates FLV preflight header, and falls back from WBI to legacy', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let mode = 'normal';

  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/x/frontend/finger/spi')) {
      return makeJsonResponse({ code: 0, data: { b_3: 'b3val', b_4: 'b4val' } });
    }
    if (u.includes('/room/v1/Room/get_info')) {
      return makeJsonResponse({
        code: 0,
        data: {
          room_id: 21452505,
          short_id: 0,
          uid: 434334701,
          live_status: 1,
          title: '测试直播',
          area_name: '虚拟主播',
          online: 12345,
          user_cover: '//i0.hdslb.com/live.jpg',
        },
      });
    }
    if (u.includes('/live_user/v1/Master/info')) {
      return makeJsonResponse({ code: 0, data: { info: { uname: '测试主播' } } });
    }
    if (u.includes('/getRoomPlayInfo')) {
      return makeJsonResponse({
        code: 0,
        data: {
          playurl_info: {
            playurl: {
              stream: [
                {
                  protocol_name: 'http_hls',
                  format: [{ format_name: 'ts', codec: [{ codec_name: 'avc', base_url: '/hls', url_info: [{ host: 'https://hls.bilivideo.com', extra: '' }] }] }],
                },
                {
                  protocol_name: 'http_stream',
                  format: [
                    {
                      format_name: 'flv',
                      codec: [
                        { codec_name: 'hevc', current_qn: 250, base_url: '/hevc.flv', url_info: [{ host: 'https://hevc.bilivideo.com', extra: '?a=1' }] },
                        { codec_name: 'avc', current_qn: 250, base_url: '/avc.flv', url_info: [{ host: 'https://avc.bilivideo.com', extra: '?b=2' }] },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
      });
    }
    if (u.startsWith('https://avc.bilivideo.com/avc.flv')) {
      if (mode === 'bad-http') return new Response('forbidden', { status: 403 });
      if (mode === 'not-flv') {
        return new Response(new Uint8Array([0x4d, 0x50, 0x34, 0x01]), { status: 200 });
      }
      if (mode === 'timeout') {
        return await new Promise((_, reject) => setTimeout(() => reject(new Error('AbortError')), 120));
      }
      return new Response(new Uint8Array([0x46, 0x4c, 0x56, 0x01, 0x05]), { status: 200 });
    }
    if (u.includes('/x/web-interface/nav')) {
      return makeJsonResponse({
        code: 0,
        data: {
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
          },
        },
      });
    }
    if (u.includes('/x/v2/medialist/resource/list')) {
      if (mode !== 'medialist-ok') {
        return makeJsonResponse({ code: -400, message: 'fallback to wbi' });
      }
      const oid = new URL(u).searchParams.get('oid');
      const ps = new URL(u).searchParams.get('ps');
      if (oid === '0') {
        assert.equal(ps, '100', 'first medialist page should use ps=100');
        return makeJsonResponse({
          code: 0,
          data: {
            total_count: 2,
            has_more: true,
            media_list: [
              { id: 1001, bv_id: 'BV1ml1111111', title: 'ML视频1', cover: '//i0.hdslb.com/m1.jpg', duration: 95, upper: { name: '测试UP主' } },
            ],
          },
        });
      }
      assert.equal(oid, '1001');
      assert.equal(ps, '50', 'subsequent medialist pages must use ps<=50');
      return makeJsonResponse({
        code: 0,
        data: {
          total_count: 2,
          has_more: false,
          media_list: [
            { id: 1002, bv_id: 'BV1ml2222222', title: 'ML视频2', cover: 'https://i0.hdslb.com/m2.jpg', duration: 120, upper: { name: '测试UP主' } },
          ],
        },
      });
    }
    if (u.includes('/x/space/wbi/arc/search')) {
      if (mode === 'wbi-fail') return makeJsonResponse({ code: -352, message: 'risk control' });
      assert.match(u, /w_rid=[0-9a-f]{32}/);
      assert.match(u, /wts=\d+/);
      return makeJsonResponse({
        code: 0,
        data: {
          page: { count: 1 },
          list: { vlist: [{ bvid: 'BV1xx411c7mD', title: 'WBI视频', pic: '//i0.hdslb.com/w.jpg', length: '02:30' }] },
        },
      });
    }
    if (u.includes('/x/space/arc/search')) {
      return makeJsonResponse({
        code: 0,
        data: {
          page: { count: 1 },
          list: { vlist: [{ bvid: 'BV1yy411c7mE', title: 'Legacy视频', pic: 'http://i0.hdslb.com/l.jpg', length: '01:00:05' }] },
        },
      });
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  try {
    const client = new BiliClient();
    const info1 = await client.getRoomInfo(21452505);
    const info2 = await client.getRoomInfo(21452505);
    assert.equal(info1.anchorName, '测试主播');
    assert.equal(info2.anchorName, '测试主播');
    assert.equal(info1.cover, 'https://i0.hdslb.com/live.jpg');
    assert.equal(calls.filter((u) => u.includes('/Master/info')).length, 1, 'anchor name should be cached');

    const stream = await client.getFlvStream(21452505, 250);
    assert.equal(stream.codec, 'avc');
    assert.equal(stream.url, 'https://avc.bilivideo.com/avc.flv?b=2');

    const pf = await client.preflightFlv(21452505, 250, 2000);
    assert.equal(pf.ok, true);
    assert.equal(pf.codec, 'avc');

    mode = 'not-flv';
    await assert.rejects(() => client.preflightFlv(21452505, 250, 2000), /FLV/);

    mode = 'bad-http';
    await assert.rejects(() => client.preflightFlv(21452505, 250, 2000), /HTTP 403/);

    mode = 'timeout';
    await assert.rejects(() => client.preflightFlv(21452505, 250, 40));

    mode = 'medialist-ok';
    const mlRes = await client.getUpSpaceAll(23191782);
    assert.equal(mlRes.items.length, 2);
    assert.equal(mlRes.meta.name, '测试UP主');
    assert.equal(mlRes.items[0].bvid, 'BV1ml1111111');
    assert.equal(mlRes.items[0].durationMs, 95000);
    assert.equal(mlRes.items[1].bvid, 'BV1ml2222222');

    mode = 'normal';
    const wbiRes = await client.getUpSpaceAll(12345);
    assert.equal(wbiRes.items.length, 1);
    assert.equal(wbiRes.items[0].bvid, 'BV1xx411c7mD');
    assert.equal(wbiRes.items[0].durationMs, 150000);

    mode = 'wbi-fail';
    const legacyRes = await client.getUpSpaceAll(12345);
    assert.equal(legacyRes.items.length, 1);
    assert.equal(legacyRes.items[0].bvid, 'BV1yy411c7mE');
    assert.equal(legacyRes.items[0].durationMs, 3605000);
    assert.equal(legacyRes.items[0].cover, 'https://i0.hdslb.com/l.jpg');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('BiliClient.getVideoView parses ugc_season collections including multi-page episodes', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/x/web-interface/view')) {
      return makeJsonResponse({
        code: 0,
        data: {
          bvid: 'BV1season001',
          aid: 100,
          cid: 1001,
          title: '第一首',
          owner: { mid: 23191782, name: '未明子' },
          pic: 'http://i0.hdslb.com/p1.jpg',
          duration: 200,
          pages: [{ page: 1, cid: 1001, part: '第一首', duration: 200 }],
          ugc_season: {
            id: 1061567,
            mid: 23191782,
            title: '测试合集',
            cover: 'https://archive.biliimg.com/bfs/archive/season.jpg',
            ep_count: 2,
            sections: [
              {
                title: '正片',
                episodes: [
                  {
                    bvid: 'BV1season001',
                    cid: 1001,
                    title: '第一首',
                    arc: { pic: 'http://i0.hdslb.com/ep1.jpg', duration: 200 },
                    page: { cid: 1001, page: 1, part: '第一首', duration: 200 },
                    pages: [{ cid: 1001, page: 1, part: '第一首', duration: 200 }],
                  },
                  {
                    bvid: 'BV1season002',
                    cid: 2001,
                    title: '第二集多P',
                    arc: { pic: '//i0.hdslb.com/ep2.jpg', duration: 300 },
                    pages: [
                      { cid: 2001, page: 1, part: '上', duration: 120 },
                      { cid: 2002, page: 2, part: '下', duration: 180 },
                    ],
                  },
                ],
              },
            ],
          },
        },
      });
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };
  try {
    const client = new BiliClient();
    const view = await client.getVideoView('BV1season001');
    assert.ok(view.ugcSeason);
    assert.equal(view.ugcSeason.id, 1061567);
    assert.equal(view.ugcSeason.title, '测试合集');
    assert.equal(view.ugcSeason.episodes.length, 3);
    assert.equal(view.ugcSeason.episodes[0].bvid, 'BV1season001');
    assert.equal(view.ugcSeason.episodes[0].cover, 'https://i0.hdslb.com/ep1.jpg');
    assert.equal(view.ugcSeason.episodes[1].title, '第二集多P · P1 上');
    assert.equal(view.ugcSeason.episodes[2].cid, 2002);
    assert.equal(view.ugcSeason.episodes[2].page, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
