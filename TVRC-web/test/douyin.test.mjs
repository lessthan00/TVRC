import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedDouyinMediaHost,
  isAllowedDouyinMediaUrl,
  isValidAwemeId,
  parseDouyinUrl,
} from '../lib/douyin.mjs';
import { isAllowedCoverHost, parseSource } from '../lib/bili.mjs';
import { expandPlayableItems } from '../lib/store.mjs';

test('parseDouyinUrl recognizes user profiles and long aweme video URLs and rejects credentials', () => {
  assert.deepEqual(
    parseDouyinUrl('https://www.douyin.com/user/MS4wLjABAAAA2Y1nnXRnvji0HNzWwo3Tk1h9DyZbtXmHV-VEhwJS5p0?from_tab_name=main'),
    {
      type: 'douyin_user',
      secUid: 'MS4wLjABAAAA2Y1nnXRnvji0HNzWwo3Tk1h9DyZbtXmHV-VEhwJS5p0',
      url: 'https://www.douyin.com/user/MS4wLjABAAAA2Y1nnXRnvji0HNzWwo3Tk1h9DyZbtXmHV-VEhwJS5p0',
    }
  );
  assert.deepEqual(
    parseDouyinUrl('https://www.douyin.com/video/7720209718219771179'),
    {
      type: 'douyin_video',
      awemeId: '7720209718219771179',
      url: 'https://www.douyin.com/video/7720209718219771179',
    }
  );
  assert.equal(parseDouyinUrl('https://user:pass@www.douyin.com/video/7720209718219771179'), null);
  assert.equal(parseSource('https://www.douyin.com/user/MS4wLjABAAAA2Y1nnXRnvji0HNzWwo3Tk1h9DyZbtXmHV-VEhwJS5p0').type, 'douyin_user');
  assert.equal(parseSource('https://www.douyin.com/video/7720209718219771179').type, 'douyin_video');
});

test('Douyin SSRF guards, cover host whitelist, and episode expansion', () => {
  assert.equal(isValidAwemeId('7720209718219771179'), true);
  assert.equal(isValidAwemeId('123456'), false);
  assert.equal(isAllowedDouyinMediaHost('v26-web.douyinvod.com'), true);
  assert.equal(isAllowedDouyinMediaHost('evil-douyinvod.com'), false);
  assert.equal(isAllowedDouyinMediaUrl('https://v26-web.douyinvod.com/abc/video.mp4'), true);
  assert.equal(isAllowedDouyinMediaUrl('http://127.0.0.1:8108/api/state'), false);
  assert.equal(isAllowedDouyinMediaUrl('https://user:pass@v26-web.douyinvod.com/a'), false);
  assert.equal(isAllowedCoverHost('p3-pc-sign.douyinpic.com'), true);
  assert.equal(isAllowedCoverHost('p3.byteimg.com'), true);

  const expanded = expandPlayableItems({
    id: 'dy-user-test',
    kind: 'SERIES',
    title: '未明子（抖音）',
    episodes: [
      { id: 'dy:7720209718219771179', kind: 'VIDEO', title: 'V1', dyId: '7720209718219771179', sourceUrl: 'https://www.douyin.com/video/7720209718219771179' },
      { id: 'dy:7719121211027885350', kind: 'VIDEO', title: 'V2', dyId: '7719121211027885350', sourceUrl: 'https://www.douyin.com/video/7719121211027885350' },
    ],
  });
  assert.equal(expanded.length, 2);
  assert.equal(expanded[0].id, 'dy-user-test::dy:7720209718219771179');
  assert.equal(expanded[1].id, 'dy-user-test::dy:7719121211027885350');
});
