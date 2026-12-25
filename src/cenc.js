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

// 原地解密 CENC MP4（buf 会被修改并返回）。不支持的结构抛错，调用方回退原播放列表。
function decryptCencMp4(buf, key) {
  if (!Buffer.isBuffer(buf) || buf.length < 16 || !key || key.length !== 16) {
    throw new Error('cenc: bad input');
  }
  const top = boxes(buf, 0, buf.length);
  const moov = find(top, 'moov');
  if (!moov) throw new Error('cenc: no moov');
  for (const b of top) if (b.type === 'pssh') rename(buf, b, 'free');
  let decrypted = 0;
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
    // VisualSampleEntry 固定字段 78 字节、AudioSampleEntry 28 字节后是子盒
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
      if (tenc) ivSize = buf[tenc.body + 7]; // vf(4)+reserved(1)+isProtected(1)+IVsize(1)
      rename(buf, sinf, 'free');
    }
    rename(buf, entry, orig);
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
      for (let s = 0; s < per && idx < count; s++) {
        sampleOffsets.push(off);
        off += sizes[idx];
        idx++;
      }
    }
    const senc = find(st, 'senc');
    if (senc) {
      const flags = buf.readUInt32BE(senc.body) & 0xffffff;
      const scount = buf.readUInt32BE(senc.body + 4);
      let p = senc.body + 8;
      for (let i = 0; i < scount && i < count; i++) {
        const iv = Buffer.alloc(16);
        buf.copy(iv, 0, p, p + ivSize);
        p += ivSize;
        let subs = null;
        if (flags & 2) {
          const n = buf.readUInt16BE(p);
          p += 2;
          subs = [];
          for (let j = 0; j < n; j++) {
            subs.push({ clear: buf.readUInt16BE(p), enc: buf.readUInt32BE(p + 2) });
            p += 6;
          }
        }
        const off = sampleOffsets[i];
        const size = sizes[i];
        if (off == null || off + size > buf.length) throw new Error('cenc: sample out of range');
        const ranges = [];
        let pos = 0;
        if (subs) {
          for (const s of subs) { pos += s.clear; if (s.enc) ranges.push([pos, s.enc]); pos += s.enc; }
        } else ranges.push([0, size]);
        const encLen = ranges.reduce((a, r) => a + r[1], 0);
        if (encLen) {
          // CENC: 加密段拼成连续 CTR 流（明文段不消耗 keystream）
          const encBuf = Buffer.alloc(encLen);
          let q = 0;
          for (const [o, l] of ranges) { buf.copy(encBuf, q, off + o, off + o + l); q += l; }
          const dec = crypto.createDecipheriv('aes-128-ctr', key, iv);
          const out = Buffer.concat([dec.update(encBuf), dec.final()]);
          q = 0;
          for (const [o, l] of ranges) { out.copy(buf, off + o, q, q + l); q += l; }
          decrypted++;
        }
      }
      rename(buf, senc, 'free');
    }
    for (const t of ['saiz', 'saio']) {
      for (const b of st.filter(x => x.type === t)) rename(buf, b, 'free');
    }
  }
  if (!tracks || !decrypted) throw new Error('cenc: no encrypted samples');
  return buf;
}

module.exports = { parseSampleAesPlaylist, decryptCencMp4 };
