'use strict';
// 首页图片慢回归：库封面恒发 1920 PNG（930KB×17）、海报只内存缓存、
// maxWidth 不归一导致缓存碎片。覆盖分档/落盘/合并/限流/ETag。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { bucketWidth, ImageStore, sendImage } = require('../src/images');

test('宽度分档归一', () => {
  assert.equal(bucketWidth(400), 400);
  assert.equal(bucketWidth(401), 480);
  assert.equal(bucketWidth(480), 480);
  assert.equal(bucketWidth(481), 640);
  assert.equal(bucketWidth(0), 480);
  assert.equal(bucketWidth(9999), 1920);
  assert.equal(bucketWidth(undefined, 800), 800);
});

test('落盘缓存重启不丢 + 同图并发只回源一次', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdf-img-'));
  try {
    let calls = 0;
    const producer = async () => {
      calls++;
      await new Promise(r => setTimeout(r, 30));
      return { buf: Buffer.from('fake-jpeg-bytes'), ct: 'image/jpeg' };
    };
    const store1 = new ImageStore(dir);
    const [a, b, c] = await Promise.all([
      store1.get('poster|480|u1', producer),
      store1.get('poster|480|u1', producer),
      store1.get('poster|480|u1', producer),
    ]);
    assert.equal(calls, 1, '并发同图应合并为一次回源');
    assert.equal(a.buf.toString(), 'fake-jpeg-bytes');
    assert.equal(a.etag, b.etag);
    assert.equal(b.etag, c.etag);
    await new Promise(r => setTimeout(r, 50)); // 等落盘
    const store2 = new ImageStore(dir); // 模拟重启
    const hit = await store2.get('poster|480|u1', producer);
    assert.equal(calls, 1, '重启后应命中落盘缓存不再回源');
    assert.equal(hit.buf.toString(), 'fake-jpeg-bytes');
    assert.equal(store2.stats.diskHits, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('回源并发限流', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdf-img-'));
  try {
    const store = new ImageStore(dir, { concurrency: 2 });
    let running = 0, peak = 0;
    const producer = async () => {
      running++; peak = Math.max(peak, running);
      await new Promise(r => setTimeout(r, 20));
      running--;
      return { buf: Buffer.from('x'), ct: 'image/jpeg' };
    };
    await Promise.all(Array.from({ length: 8 }, (_, i) => store.get('k' + i, producer)));
    assert.ok(peak <= 2, '峰值并发 ' + peak + ' 应 <= 2');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sendImage 长缓存头 + ETag 304', () => {
  const img = { buf: Buffer.from('abc'), ct: 'image/jpeg', etag: '"deadbeef"' };
  const mkRes = () => ({
    headers: null, body: null,
    writeHead(code, headers) { this.code = code; this.headers = headers; },
    end(body) { this.body = body; },
  });
  const res1 = mkRes();
  sendImage({ headers: {} }, res1, img);
  assert.equal(res1.code, 200);
  assert.match(res1.headers['cache-control'], /max-age=604800/);
  assert.match(res1.headers['cache-control'], /immutable/);
  assert.equal(res1.headers.etag, '"deadbeef"');
  const res2 = mkRes();
  sendImage({ headers: { 'if-none-match': '"deadbeef"' } }, res2, img);
  assert.equal(res2.code, 304);
  assert.equal(res2.body, undefined);
});
