import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clearDouyinCookies,
  getDouyinCookieFilePath,
  parseDouyinCookieText,
  readDouyinCookieStatus,
  saveDouyinCookies,
} from '../lib/douyin_cookie.mjs';

test('parseDouyinCookieText supports Netscape cookies.txt, JSON array, storage_state, curl, HTTP header, and plain header', () => {
  const netscape = [
    '# Netscape HTTP Cookie File',
    '#HttpOnly_.douyin.com\tTRUE\t/\tTRUE\t1893456000\tsessionid\tabc123',
    '.douyin.com\tTRUE\t/\tTRUE\t1893456000\tttwid\tttw999',
    '.example.com\tTRUE\t/\tTRUE\t1893456000\tforeign\tignore_me',
  ].join('\n');
  const r1 = parseDouyinCookieText(netscape);
  assert.equal(r1.ok, true);
  assert.equal(r1.format, 'netscape');
  assert.equal(r1.cookies.length, 2);
  assert.equal(r1.cookies.find((c) => c.name === 'sessionid').httpOnly, true);
  assert.equal(r1.meta.hasSessionKey, true);

  const jsonArr = JSON.stringify([
    { name: 'sessionid', value: 'v1', domain: '.douyin.com', sameSite: 'no_restriction', expirationDate: 1893456000 },
    { name: 'other', value: 'x', domain: '.google.com' },
  ]);
  const r2 = parseDouyinCookieText(jsonArr);
  assert.equal(r2.ok, true);
  assert.equal(r2.format, 'json-array');
  assert.equal(r2.cookies.length, 1);
  assert.equal(r2.cookies[0].sameSite, 'None');

  const storageState = JSON.stringify({
    cookies: [
      { name: 'odin_tt', value: 'o1', domain: '.douyin.com' },
      { name: 'ttwid', value: 't1', domain: '.douyin.com' },
    ],
  });
  const r3 = parseDouyinCookieText(storageState);
  assert.equal(r3.ok, true);
  assert.equal(r3.format, 'storage-state');
  assert.equal(r3.meta.hasSessionKey, false);
  assert.equal(r3.meta.hasAuthKeys, true);

  const curl = `curl 'https://www.douyin.com/' -H 'User-Agent: test' -H 'Cookie: sessionid=s1; ttwid=t2'`;
  const r4 = parseDouyinCookieText(curl);
  assert.equal(r4.ok, true);
  assert.equal(r4.format, 'curl');
  assert.equal(r4.cookies.length, 2);

  const curlB = `curl 'https://www.douyin.com/' -b 'sid_tt=ss1; odin_tt=od1'`;
  const r5 = parseDouyinCookieText(curlB);
  assert.equal(r5.ok, true);
  assert.equal(r5.format, 'curl');
  assert.equal(r5.meta.hasSessionKey, true);

  const httpHdr = 'GET / HTTP/1.1\nHost: www.douyin.com\nCookie: ttwid=t9; s_v_web_id=verify_1\n';
  const r6 = parseDouyinCookieText(httpHdr);
  assert.equal(r6.ok, true);
  assert.equal(r6.format, 'http-header');
  assert.equal(r6.cookies.length, 2);

  const plain = 'Cookie: sessionid="quoted_val"; ttwid=t3';
  const r7 = parseDouyinCookieText(plain);
  assert.equal(r7.ok, true);
  assert.equal(r7.cookies.find((c) => c.name === 'sessionid').value, 'quoted_val');

  assert.equal(parseDouyinCookieText('').ok, false);
  assert.equal(parseDouyinCookieText('not valid at all').ok, false);
  assert.equal(parseDouyinCookieText('a'.repeat(2 * 1024 * 1024 + 10)).ok, false);
});

test('saveDouyinCookies writes 0600 JSON, readDouyinCookieStatus redacts values, clearDouyinCookies deletes file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvrc-dy-cookie-'));
  try {
    assert.equal(readDouyinCookieStatus(dir).configured, false);
    const parsed = parseDouyinCookieText('sessionid=SUPER_SECRET_VALUE; ttwid=t1');
    const saved = saveDouyinCookies(dir, parsed);
    assert.equal(saved.configured, true);
    assert.equal(saved.cookieCount, 2);
    assert.equal(JSON.stringify(saved).includes('SUPER_SECRET_VALUE'), false);

    const fp = getDouyinCookieFilePath(dir);
    assert.equal(fs.statSync(fp).mode & 0o777, 0o600);

    const status = readDouyinCookieStatus(dir);
    assert.equal(status.configured, true);
    assert.equal(JSON.stringify(status).includes('SUPER_SECRET_VALUE'), false);

    const cleared = clearDouyinCookies(dir);
    assert.equal(cleared.configured, false);
    assert.equal(fs.existsSync(fp), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
