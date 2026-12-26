'use strict';
// CENC 服务端解密回归：红果 SAMPLE-AES fMP4 SenPlayer 不认，
// 服务端须把加密 MP4 原地解密成明文 MP4 下发。
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { parseSampleAesPlaylist, decryptCencMp4, parseCencPlan, decryptSample, planRange } = require('../src/cenc');

function box(type, ...parts) {
  const body = Buffer.concat(parts.map(p => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };

// 构造最小 CENC MP4：1 条 encv 轨道、2 个样本、子样本加密（明文头+加密段）
function buildEncryptedMp4(key) {
  const samples = [
    { clear: Buffer.from([0, 0, 0, 1, 0x40]), plain: crypto.randomBytes(100), iv: crypto.randomBytes(8) },
    { clear: Buffer.from([0, 0, 0, 1, 0x02]), plain: crypto.randomBytes(57), iv: crypto.randomBytes(8) },
  ];
  const mdatBody = Buffer.concat(samples.map(s => {
    const iv = Buffer.alloc(16); s.iv.copy(iv);
    const enc = crypto.createCipheriv('aes-128-ctr', key, iv);
    const cipher = Buffer.concat([enc.update(s.plain), enc.final()]);
    return Buffer.concat([s.clear, cipher]);
  }));
  const ftyp = box('ftyp', Buffer.from('isom'), u32(0x200), Buffer.from('isomiso6'));
  const sinf = box('sinf',
    box('frma', Buffer.from('hvc1')),
    box('schm', u32(0), Buffer.from('cenc'), u32(0x10000)),
    box('schi', box('tenc', Buffer.from([0, 0, 0, 0, 0, 0, 1, 8]), crypto.randomBytes(16))));
  const entry = box('encv', Buffer.alloc(78), sinf, box('hvcC', Buffer.alloc(23)));
  const stsd = box('stsd', u32(0), u32(1), entry);
  const sizes = samples.map(s => s.clear.length + s.plain.length);
  const stsz = box('stsz', u32(0), u32(0), u32(2), u32(sizes[0]), u32(sizes[1]));
  const stsc = box('stsc', u32(0), u32(1), u32(1), u32(2), u32(1));
  // stco 偏移先占位，组装完 moov 后回填（mdat 在 moov 之后）
  const stco = box('stco', u32(0), u32(1), u32(0));
  const senc = box('senc', Buffer.from([0, 0, 0, 2]), u32(2),
    ...samples.map(s => Buffer.concat([s.iv, u16(1), u16(s.clear.length), u32(s.plain.length)])));
  const stbl = box('stbl', stsd, stsz, stsc, stco, senc);
  const moov = box('moov', box('trak', box('mdia', box('minf', stbl))));
  const pssh = box('pssh', Buffer.alloc(32));
  const mdat = box('mdat', mdatBody);
  const buf = Buffer.concat([ftyp, pssh, moov, mdat]);
  const mdatBodyOffset = ftyp.length + pssh.length + moov.length + 8;
  // 回填 stco：定位 stco 盒
  const stcoAt = buf.indexOf(Buffer.from('stco'));
  buf.writeUInt32BE(mdatBodyOffset, stcoAt + 4 + 8);
  const plainMdat = Buffer.concat(samples.map(s => Buffer.concat([s.clear, s.plain])));
  return { buf, plainMdat, mdatBodyOffset };
}

test('parseSampleAesPlaylist 提取密钥与远程媒体 URL', () => {
  const key = crypto.randomBytes(16);
  const playlist = [
    '#EXTM3U', '#EXT-X-VERSION:7',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:application/octet-stream;base64,' + key.toString('base64') + '=.mp4"',
    '#EXT-X-MAP:URI="data:video/mp4;base64,AAAA=.mp4"',
    '#EXTINF:0.909,', 'data:video/mp4;base64,BBBB=.mp4',
    '#EXT-X-BYTERANGE:236933@426550',
    'https://cdn.example.com/movie.mp4?sign=abc#.mp4',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const parsed = parseSampleAesPlaylist(playlist);
  assert.ok(parsed);
  assert.deepEqual(parsed.key, key);
  assert.equal(parsed.mediaUrl, 'https://cdn.example.com/movie.mp4?sign=abc');
  // 普通 HLS 不误判
  assert.equal(parseSampleAesPlaylist('#EXTM3U\n#EXTINF:4,\nseg.ts\n'), null);
  assert.equal(parseSampleAesPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n'), null);
});

test('decryptCencMp4 原地解密样本并恢复明文盒结构', () => {
  const key = crypto.randomBytes(16);
  const { buf, plainMdat, mdatBodyOffset } = buildEncryptedMp4(key);
  const sizeBefore = buf.length;
  decryptCencMp4(buf, key);
  assert.equal(buf.length, sizeBefore); // 盒大小不变，样本偏移有效
  assert.deepEqual(buf.subarray(mdatBodyOffset, mdatBodyOffset + plainMdat.length), plainMdat);
  const text = buf.toString('latin1');
  assert.ok(text.includes('hvc1') && !text.includes('encv'));
  assert.ok(!text.includes('sinf') && !text.includes('senc') && !text.includes('pssh'));
});

test('decryptCencMp4 非加密文件抛错（调用方回退播放列表）', () => {
  const plain = box('ftyp', Buffer.from('isom'), u32(0), Buffer.from('isom'));
  assert.throws(() => decryptCencMp4(Buffer.concat([plain, box('moov')]), crypto.randomBytes(16)));
});

test('parseCencPlan 头部未齐返回 null，moov 到齐即可流式解密样本', () => {
  const key = crypto.randomBytes(16);
  const { buf, plainMdat, mdatBodyOffset } = buildEncryptedMp4(key);
  // 只给 ftyp+pssh 一截：moov 未齐
  assert.equal(parseCencPlan(buf.subarray(0, 40), key), null);
  // 给到 moov 末尾（mdat 样本未下载）也能出计划
  const plan = parseCencPlan(buf.subarray(0, mdatBodyOffset - 8), key);
  assert.ok(plan && plan.samples.length === 2);
  // 模拟流式：样本字节后到，逐样本解密结果与整文件解密一致
  const work = Buffer.from(buf);
  for (const patch of plan.patches) patch.bytes.copy(work, patch.off);
  for (const sample of plan.samples) decryptSample(work, 0, sample, key);
  assert.deepEqual(work.subarray(mdatBodyOffset, mdatBodyOffset + plainMdat.length), plainMdat);
});

test('planRange 对齐样本边界，Range 落样本中间也能解密切片', () => {
  const key = crypto.randomBytes(16);
  const { buf, plainMdat, mdatBodyOffset } = buildEncryptedMp4(key);
  const plan = parseCencPlan(buf, key);
  // 请求落在第一个样本中间到第二个样本中间
  const start = mdatBodyOffset + 50;
  const end = mdatBodyOffset + plainMdat.length - 20;
  const { downloadStart, downloadEnd, samples } = planRange(plan, start, end);
  assert.equal(downloadStart, mdatBodyOffset, '下载起点应对齐到样本头');
  assert.equal(downloadEnd, mdatBodyOffset + plainMdat.length - 1, '下载终点应对齐到样本尾');
  assert.equal(samples.length, 2);
  const slice = Buffer.from(buf.subarray(downloadStart, downloadEnd + 1));
  for (const sample of samples) decryptSample(slice, downloadStart, sample, key);
  assert.deepEqual(slice.subarray(start - downloadStart, end - downloadStart + 1),
    plainMdat.subarray(start - mdatBodyOffset, end - mdatBodyOffset + 1));
  // 不重叠样本的区间不扩
  const head = planRange(plan, 0, 10);
  assert.equal(head.downloadStart, 0); assert.equal(head.downloadEnd, 10);
  assert.equal(head.samples.length, 0);
});
