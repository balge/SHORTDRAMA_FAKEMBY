'use strict';
// CENC (aes-ctr) 服务端解密：红果模块把加密 MP4 转成 SAMPLE-AES fMP4 HLS
// （init/分片头内嵌 data:、媒体字节 EXT-X-BYTERANGE 指向远程加密 MP4、
// 密钥 data: 内嵌）。AVPlayer 认 SAMPLE-AES，但 SenPlayer 等 ffmpeg 系
// 播放器不认 fMP4 SAMPLE-AES，表现为分片连串小字节、播放失败。
// 本服务有密钥与远程文件地址，直接把加密 MP4 原地解密成明文 MP4 再
// Range 下发：样本字节 aes-128-ctr 解密，encv/enca 改回 frma 原格式、
// sinf/senc/pssh/saiz/saio 改名 free（保持盒大小，样本偏移全部不变）。
const crypto = require('crypto');

// 从 SAMPLE-AES 播放列表提取密钥与远程加密媒体 URL；不是该形态返回 null。
function parseSampleAesPlaylist(text) {
  if (!text || !text.includes('#EXTM3U')) return null;
  const keyLine = text.split(/\r?\n/).find(l => l.startsWith('#EXT-X-KEY') && /METHOD=SAMPLE-AES/.test(l));
  if (!keyLine) return null;
  const uri = (keyLine.match(/URI="([^"]+)"/) || [])[1] || '';
  const dm = /^data:[^;,]*(;base64)?,(.*)$/s.exec(uri);
  if (!dm || !dm[1]) return null;
  // 模块在 base64 后拼了 "=.mp4" 后缀骗播放器认扩展名，解码前剥掉
  const key = Buffer.from(dm[2].replace(/\.mp4$/, ''), 'base64');
  if (key.length !== 16) return null;
  let mediaUrl = null;
  let pendingByterange = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('#EXT-X-BYTERANGE')) pendingByterange = true;
    else if (t && !t.startsWith('#')) {
      if (pendingByterange && /^https?:\/\//i.test(t)) { mediaUrl = t.replace(/#.*$/, ''); break; }
      pendingByterange = false;
    }
  }
  if (!mediaUrl) return null;
  return { key, mediaUrl };
}

function boxes(buf, start, end) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    let hdr = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(p + 8)); hdr = 16; }
    else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) break;
    out.push({ type, start: p, size, body: p + hdr, end: p + size });
    p += size;
  }
  return out;
}
const find = (list, type) => list.find(b => b.type === type);
const rename = (buf, box, type) => buf.write(type, box.start + 4, 'latin1');

// 解析解密计划：盒改名补丁 + 样本加密段（偏移/IV/子样本段）。
// buf 只需包含完整 moov（流式下载时头部先到即可解析），样本字节可尚未下载。
// moov 未完整到达返回 null；结构不支持抛错。
function parseCencPlan(buf, key) {
  if (!Buffer.isBuffer(buf) || buf.length < 16 || !key || key.length !== 16) {
    throw new Error('cenc: bad input');
  }
  // 顶层盒扫描容忍末尾盒未下载完（只读声明大小）
  const top = [];
  let pos = 0;
  while (pos + 8 <= buf.length) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    let hdr = 8;
    if (size === 1) { if (pos + 16 > buf.length) break; size = Number(buf.readBigUInt64BE(pos + 8)); hdr = 16; }
    else if (size === 0) size = Infinity;
    if (size < hdr) break;
    top.push({ type, start: pos, size, body: pos + hdr, end: pos + size });
    if (pos + size > buf.length) break;
    pos += size;
  }
  const moov = find(top, 'moov');
  if (!moov) {
    // moov 还没出现且已下载部分不含它：头部未齐
    if (top.length && top[top.length - 1].end > buf.length) return null;
    throw new Error('cenc: no moov');
  }
  if (moov.end > buf.length) return null; // moov 未下载完
  const patches = [];
  const patchRename = box => patches.push({ off: box.start + 4, bytes: Buffer.from('free', 'latin1') });
  for (const b of top) if (b.type === 'pssh') patchRename(b);
  const samples = [];
  let tracks = 0;
  for (const trak of boxes(buf, moov.body, moov.end).filter(b => b.type === 'trak')) {
    const mdia = find(boxes(buf, trak.body, trak.end), 'mdia');
    const minf = mdia && find(boxes(buf, mdia.body, mdia.end), 'minf');
    const stbl = minf && find(boxes(buf, minf.body, minf.end), 'stbl');
    if (!stbl) continue;
    const st = boxes(buf, stbl.body, stbl.end);
    const stsd = find(st, 'stsd');
    const entry = stsd && boxes(buf, stsd.body + 8, stsd.end)[0];
    if (!entry || (entry.type !== 'encv' && entry.type !== 'enca')) continue;
    tracks++;
    const isVideo = entry.type === 'encv';
    const extras = boxes(buf, entry.body + (isVideo ? 78 : 28), entry.end);
    const sinf = find(extras, 'sinf');
    let ivSize = 8;
    let orig = isVideo ? 'avc1' : 'mp4a';
    if (sinf) {
      const sb = boxes(buf, sinf.body, sinf.end);
      const frma = find(sb, 'frma');
      if (frma) orig = buf.toString('latin1', frma.body, frma.body + 4);
      const schm = find(sb, 'schm');
      if (schm && buf.toString('latin1', schm.body + 4, schm.body + 8) !== 'cenc') {
        throw new Error('cenc: unsupported scheme');
      }
      const schi = find(sb, 'schi');
      const tenc = schi && find(boxes(buf, schi.body, schi.end), 'tenc');
      if (tenc) ivSize = buf[tenc.body + 7];
      patchRename(sinf);
    }
    patches.push({ off: entry.start + 4, bytes: Buffer.from(orig, 'latin1') });
    const stsz = find(st, 'stsz');
    const sampleSize = buf.readUInt32BE(stsz.body + 4);
    const count = buf.readUInt32BE(stsz.body + 8);
    const sizes = [];
    for (let i = 0; i < count; i++) sizes.push(sampleSize || buf.readUInt32BE(stsz.body + 12 + i * 4));
    const stsc = find(st, 'stsc');
    const scCount = buf.readUInt32BE(stsc.body + 4);
    const sc = [];
    for (let i = 0; i < scCount; i++) {
      const o = stsc.body + 8 + i * 12;
      sc.push({ first: buf.readUInt32BE(o), per: buf.readUInt32BE(o + 4) });
    }
    const stco = find(st, 'stco') || find(st, 'co64');
    const coCount = buf.readUInt32BE(stco.body + 4);
    const chunkOffsets = [];
    for (let i = 0; i < coCount; i++) {
      chunkOffsets.push(stco.type === 'co64'
        ? Number(buf.readBigUInt64BE(stco.body + 8 + i * 8))
        : buf.readUInt32BE(stco.body + 8 + i * 4));
    }
    const sampleOffsets = [];
    let idx = 0;
    for (let c = 0; c < chunkOffsets.length; c++) {
      let per = sc.length ? sc[0].per : 0;
      for (const e of sc) if (c + 1 >= e.first) per = e.per;
      let off = chunkOffsets[c];
      for (let sIdx = 0; sIdx < per && idx < count; sIdx++) {
        sampleOffsets.push(off);
        off += sizes[idx];
        idx++;
      }
    }
    const senc = find(st, 'senc');
    if (senc) {
      const flags = buf.readUInt32BE(senc.body) & 0xffffff;
      const scount = buf.readUInt32BE(senc.body + 4);
      let pp = senc.body + 8;
      for (let i = 0; i < scount && i < count; i++) {
        const iv = Buffer.alloc(16);
        buf.copy(iv, 0, pp, pp + ivSize);
        pp += ivSize;
        let subs = null;
        if (flags & 2) {
          const n = buf.readUInt16BE(pp);
          pp += 2;
          subs = [];
          for (let j = 0; j < n; j++) {
            subs.push({ clear: buf.readUInt16BE(pp), enc: buf.readUInt32BE(pp + 2) });
            pp += 6;
          }
        }
        const off = sampleOffsets[i];
        const size = sizes[i];
        if (off == null) throw new Error('cenc: sample out of range');
        const ranges = [];
        let rel = 0;
        if (subs) {
          for (const sub of subs) { rel += sub.clear; if (sub.enc) ranges.push([rel, sub.enc]); rel += sub.enc; }
        } else ranges.push([0, size]);
        if (ranges.some(r => r[1] > 0)) samples.push({ off, size, iv, ranges });
      }
      patchRename(senc);
    }
    for (const t of ['saiz', 'saio']) {
      for (const b of st.filter(x => x.type === t)) patchRename(b);
    }
  }
  if (!tracks || !samples.length) throw new Error('cenc: no encrypted samples');
  samples.sort((a, b) => a.off - b.off);
  return { patches, samples, moovEnd: moov.end };
}

// 按计划解密一个样本（buf 为包含该样本的缓冲区，base 为 buf[0] 的文件偏移）
function decryptSample(buf, base, sample, key) {
  const encLen = sample.ranges.reduce((a, r) => a + r[1], 0);
  if (!encLen) return;
  const encBuf = Buffer.alloc(encLen);
  let q = 0;
  for (const [o, l] of sample.ranges) { buf.copy(encBuf, q, sample.off + o - base, sample.off + o - base + l); q += l; }
  const dec = crypto.createDecipheriv('aes-128-ctr', key, sample.iv);
  const out = Buffer.concat([dec.update(encBuf), dec.final()]);
  q = 0;
  for (const [o, l] of sample.ranges) { out.copy(buf, sample.off + o - base, q, q + l); q += l; }
}

// 原地解密 CENC MP4（buf 会被修改并返回）。不支持的结构抛错，调用方回退原播放列表。
function decryptCencMp4(buf, key) {
  const plan = parseCencPlan(buf, key);
  if (!plan) throw new Error('cenc: no moov');
  for (const patch of plan.patches) patch.bytes.copy(buf, patch.off);
  for (const sample of plan.samples) {
    if (sample.off + sample.size > buf.length) throw new Error('cenc: sample out of range');
    decryptSample(buf, 0, sample, key);
  }
  return buf;
}

// Range 解密对齐：客户端 Range 落在样本中间时，下载区间须扩到样本边界
// （CTR 按样本/子样本解密，半个样本解不了），解密后再切回请求区间。
function planRange(plan, start, end) {
  let downloadStart = start;
  let downloadEnd = end;
  const samples = [];
  for (const sample of plan.samples) {
    const sEnd = sample.off + sample.size - 1;
    if (sEnd < start) continue;
    if (sample.off > end) break;
    samples.push(sample);
    downloadStart = Math.min(downloadStart, sample.off);
    downloadEnd = Math.max(downloadEnd, sEnd);
  }
  return { downloadStart, downloadEnd, samples };
}

module.exports = { parseSampleAesPlaylist, decryptCencMp4, parseCencPlan, decryptSample, planRange };
