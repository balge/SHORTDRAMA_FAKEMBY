'use strict';
// 播放线路清晰度识别与排序。
// 背景：红果模块把线路名写死成「· 1080」，但平台对游客身份实际只下发
// 720p 一档（video_model 里只有一条 720p），客户端看到的标注与实际不符。
// 这里从 m3u8 内嵌 init segment 解析真实宽高，纠正线路名并补元数据；
// 多线路时按真实清晰度降序，让客户端默认选中最高档。

function dimsFromInitSegment(init) {
  let best = null;
  let idx = 0;
  while (true) {
    idx = init.indexOf('tkhd', idx);
    if (idx < 4) break;
    const size = init.readUInt32BE(idx - 4);
    const end = idx - 4 + size;
    if (size >= 8 && end <= init.length && end - 8 >= idx) {
      const w = init.readUInt32BE(end - 8) >> 16;
      const h = init.readUInt32BE(end - 4) >> 16;
      if (w > 0 && h > 0 && (!best || w * h > best.width * best.height)) {
        best = { width: w, height: h };
      }
    }
    idx += 4;
  }
  return best;
}

function parseM3u8Info(text) {
  if (!text || !text.includes('#EXTM3U')) return {};
  const info = {};
  const res = /RESOLUTION=(\d+)x(\d+)/.exec(text);
  if (res) { info.width = Number(res[1]); info.height = Number(res[2]); }
  const map = /#EXT-X-MAP:URI="data:[^;,]+;base64,([^"]+)"/.exec(text);
  if (map) {
    try {
      const dims = dimsFromInitSegment(Buffer.from(map[1], 'base64'));
      if (dims) { info.width = dims.width; info.height = dims.height; }
    } catch { /* 解析失败不阻塞播放 */ }
  }
  const bw = /BANDWIDTH=(\d+)/.exec(text);
  if (bw) info.bitrate = Number(bw[1]);
  if (!info.bitrate) {
    // fMP4 分片播放列表：用 BYTERANGE 总字节数 / 总时长估算码率
    let total = 0;
    for (const m of text.matchAll(/#EXT-X-BYTERANGE:(\d+)@(\d+)/g)) {
      total = Math.max(total, Number(m[1]) + Number(m[2]));
    }
    let dur = 0;
    for (const m of text.matchAll(/#EXTINF:([\d.]+)/g)) dur += Number(m[1]);
    if (total > 0 && dur > 0) info.bitrate = Math.round(total * 8 / dur);
  }
  return info;
}

const QUALITY_NUMBERS = [2160, 1440, 1080, 720, 540, 480, 360, 240];

function qualityFromName(name) {
  const m = new RegExp('\\b(' + QUALITY_NUMBERS.join('|') + ')\\s*[pP]?\\b').exec(String(name || ''));
  return m ? Number(m[1]) : 0;
}

function qualityOf(stream) {
  if (stream.width && stream.height) return Math.min(stream.width, stream.height);
  return qualityFromName(stream.name);
}

// 线路名里的清晰度数字与实际不符时纠正（保留原有 p/P 后缀形态）
function fixNameQuality(name, actual) {
  if (!name || !actual) return name;
  const re = new RegExp('\\b(' + QUALITY_NUMBERS.join('|') + ')(\\s*[pP])?\\b');
  const m = re.exec(name);
  if (!m || Number(m[1]) === actual) return name;
  return name.replace(re, String(actual) + (m[2] || ''));
}

function enrichStream(stream) {
  const out = { ...stream };
  if (out.dataBody) {
    const info = parseM3u8Info(out.dataBody.toString('utf8'));
    if (info.width) out.width = info.width;
    if (info.height) out.height = info.height;
    if (info.bitrate) out.bitrate = info.bitrate;
  }
  const q = qualityOf(out);
  if (q) out.name = fixNameQuality(out.name, q);
  return out;
}

function sortStreams(streams) {
  return streams
    .map((s, i) => ({ s: enrichStream(s), i }))
    .sort((a, b) =>
      qualityOf(b.s) - qualityOf(a.s) ||
      (b.s.bitrate || 0) - (a.s.bitrate || 0) ||
      a.i - b.i)
    .map(x => x.s);
}

module.exports = { parseM3u8Info, qualityOf, qualityFromName, fixNameQuality, enrichStream, sortStreams };
