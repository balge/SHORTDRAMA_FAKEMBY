'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseM3u8Info, qualityOf, fixNameQuality, sortStreams } = require('../src/quality');
const E = require('../src/emby');

function fakeInit(width, height) {
  // 最小 ftyp + moov/trak/tkhd，tkhd 末尾 8 字节为 16.16 定点宽高
  const tkhdBody = Buffer.alloc(84);
  tkhdBody.writeUInt32BE(width << 16, 76);
  tkhdBody.writeUInt32BE(height << 16, 80);
  const tkhd = Buffer.concat([Buffer.from([0, 0, 0, 92]), Buffer.from('tkhd'), tkhdBody]);
  const trak = Buffer.concat([Buffer.from([0, 0, 0, 100]), Buffer.from('trak'), tkhd]);
  const moov = Buffer.concat([Buffer.from([0, 0, 0, 108]), Buffer.from('moov'), trak]);
  const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('ftypisom'), Buffer.alloc(4)]);
  return Buffer.concat([ftyp, moov]);
}

function fakeM3u8(width, height) {
  return [
    '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:5',
    `#EXT-X-MAP:URI="data:video/mp4;base64,${fakeInit(width, height).toString('base64')}"`,
    '#EXTINF:5.0,', '#EXT-X-BYTERANGE:300000@1000', 'seg.mp4',
    '#EXTINF:5.0,', '#EXT-X-BYTERANGE:300000@301000', 'seg.mp4',
    '#EXT-X-ENDLIST',
  ].join('\n');
}

test('m3u8 内嵌 init segment 解析真实宽高与码率', () => {
  const info = parseM3u8Info(fakeM3u8(720, 1280));
  assert.strictEqual(info.width, 720);
  assert.strictEqual(info.height, 1280);
  assert.strictEqual(info.bitrate, Math.round(601000 * 8 / 10));
});

test('RESOLUTION 属性解析', () => {
  const info = parseM3u8Info('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1080x1920\nx.m3u8');
  assert.deepStrictEqual(info, { width: 1080, height: 1920, bitrate: 2000000 });
});

test('线路名清晰度标注纠正（红果写死 1080 实际 720）', () => {
  assert.strictEqual(fixNameQuality('红果漫剧 · 1080', 720), '红果漫剧 · 720');
  assert.strictEqual(fixNameQuality('抖音 1080P HEVC', 720), '抖音 720P HEVC');
  assert.strictEqual(fixNameQuality('红果漫剧 · 720', 720), '红果漫剧 · 720');
  assert.strictEqual(fixNameQuality('线路一', 720), '线路一');
});

test('多线路按真实清晰度降序，最高档第一', () => {
  const streams = sortStreams([
    { name: '平台 · 720', url: 'https://x/720.mp4' },
    { name: '平台 · 1080', url: 'async:data:application/vnd.apple.mpegurl;base64,x',
      dataBody: Buffer.from(fakeM3u8(720, 1280)) }, // 名为 1080 实为 720
    { name: '平台 · 1080', url: 'async:data:application/vnd.apple.mpegurl;base64,y',
      dataBody: Buffer.from(fakeM3u8(1080, 1920)) },
  ]);
  assert.strictEqual(qualityOf(streams[0]), 1080);
  assert.strictEqual(streams[0].width, 1080);
  assert.strictEqual(streams[1].name, '平台 · 720');
  assert.strictEqual(streams[2].name, '平台 · 720');
});

test('mediaSource 带真实宽高码率元数据', () => {
  const ms = E.mediaSource('item1',
    { name: '红果漫剧 · 720', url: 'x.m3u8', width: 720, height: 1280, bitrate: 488529 },
    0, { serverUrl: 'http://127.0.0.1:8097' });
  assert.strictEqual(ms.Bitrate, 488529);
  assert.strictEqual(ms.MediaStreams[0].Width, 720);
  assert.strictEqual(ms.MediaStreams[0].Height, 1280);
  assert.strictEqual(ms.MediaStreams[0].DisplayTitle, '720p');
});
