// Preload script for server integration tests: mocks upstream Bilibili API & CDN traffic
// so tests run deterministically offline while exercising real HTTP control + relay servers.
const recorded = [];
globalThis.__TVRC_TEST_FETCH_LOG__ = recorded;

const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const headers = Object.fromEntries(
    Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)])
  );
  // Let local test requests pass through untouched
  if (u.startsWith('http://127.0.0.1:')) {
    return origFetch(url, init);
  }
  recorded.push({ url: u, method: init.method || 'GET', headers });

  if (u.includes('/x/frontend/finger/spi')) {
    return new Response(JSON.stringify({ code: 0, data: { b_3: 'mockb3', b_4: 'mockb4' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (u.includes('/room/v1/Room/get_info')) {
    const roomId = Number(new URL(u).searchParams.get('room_id') || 0);
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          room_id: roomId,
          uid: 1000 + roomId,
          live_status: 1,
          title: `Mock Room ${roomId}`,
          area_name: 'Mock',
          online: 42,
          user_cover: 'https://i0.hdslb.com/mock-cover.jpg',
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (u.includes('/live_user/v1/Master/info')) {
    return new Response(JSON.stringify({ code: 0, data: { info: { uname: 'MockAnchor' } } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (u.includes('/getRoomPlayInfo')) {
    const roomId = Number(new URL(u).searchParams.get('room_id') || 0);
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          playurl_info: {
            playurl: {
              stream: [
                {
                  protocol_name: 'http_stream',
                  format: [
                    {
                      format_name: 'flv',
                      codec: [
                        {
                          codec_name: 'avc',
                          current_qn: 250,
                          base_url: `/live-${roomId}.flv`,
                          url_info: [{ host: 'https://mock-live.bilivideo.com', extra: '' }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (u.startsWith('https://mock-live.bilivideo.com/')) {
    // Assert live relay NEVER forwards Range header to upstream
    if (headers.range) {
      return new Response('FORBIDDEN_RANGE_ON_LIVE', { status: 400 });
    }
    const payload = Buffer.concat([Buffer.from('FLV\x01\x05'), Buffer.alloc(1024, 0x41)]);
    return new Response(payload, {
      status: 200,
      headers: { 'content-type': 'video/x-flv' },
    });
  }
  if (u.includes('/x/web-interface/view')) {
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          bvid: 'BV1xx411c7mD',
          aid: 1,
          cid: 12345,
          title: 'Mock Video',
          owner: { name: 'MockUP' },
          duration: 60,
          pages: [{ page: 1, cid: 12345, part: 'P1', duration: 60 }],
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (u.includes('/x/player/playurl')) {
    return new Response(
      JSON.stringify({
        code: 0,
        data: { durl: [{ url: 'https://mock-vod.bilivideo.com/sample.mp4' }] },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (u.startsWith('https://mock-vod.bilivideo.com/')) {
    const full = Buffer.alloc(100, 0x56);
    if (headers.range) {
      const m = headers.range.match(/bytes=(\d+)-(\d*)/);
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(Number(m[2]), full.length - 1) : full.length - 1;
      const slice = full.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-length': String(slice.length),
          'content-range': `bytes ${start}-${end}/${full.length}`,
        },
      });
    }
    return new Response(full, {
      status: 200,
      headers: {
        'content-type': 'video/mp4',
        'content-length': String(full.length),
      },
    });
  }
  if (u.startsWith('https://i0.hdslb.com/')) {
    return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  }
  return new Response('mock-not-found', { status: 404 });
};
