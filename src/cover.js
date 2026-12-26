'use strict';
// 生成式封面：PNG 输出（Emby 客户端不支持 SVG 封面展示）。
// 书架风格对齐 balge/emby-virtual-proxy 的 style_shelf_1：1920×1080 横版，
// 背景图全幅高斯虚化 + 均匀黑色遮罩 0.3 + 左上纯白标题（中文大字/英文小字大写）
// + 底栏五张等宽 2:3 圆角海报。用 sharp 合成；红果/抖音海报是 HEIC（HEVC），
// sharp 预编译 libheif 无 HEVC 解码器，用 heic-convert（libheif wasm）转 JPEG 后嵌入。
const crypto = require('crypto');
const sharp = require('sharp');

const PALETTES = [
  ['#7c2d12', '#ea580c'], ['#1e3a8a', '#2563eb'], ['#581c87', '#9333ea'],
  ['#831843', '#db2777'], ['#134e4a', '#0d9488'], ['#713f12', '#ca8a04'],
  ['#312e81', '#4f46e5'], ['#7f1d1d', '#dc2626'], ['#14532d', '#16a34a'],
  ['#164e63', '#0891b2'],
];
// 封面字体：中文站酷小薇体（ZCOOL XiaoWei，OFL 1.1，GB2312 子集，
// assets/fonts/multi_1_zh.ttf + OFL-ZCOOLXiaoWei.txt）+ 英文 Overt（multi_1_en.ttf）
// 2026-12-26 用户选定（文艺风）；只有 Regular 字重，子集外生僻字走 WenQuanYi 兜底
const ZH_FONT = "'ZCOOL XiaoWei','站酷小薇体 常规','Noto Sans CJK SC','PingFang SC','Microsoft YaHei','WenQuanYi Zen Hei',serif";
const EN_FONT = "'Overt','Noto Sans CJK SC','PingFang SC','Microsoft YaHei',sans-serif";
const FONT = ZH_FONT;

const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

// 按文件魔数嗅探图片类型（有些平台 CDN 返回 application/octet-stream，不能只信 content-type）
function sniffImageType(buf) {
  if (!buf || buf.length < 8) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12);
    if (/^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|mif2|msf1)$/.test(brand)) return 'image/heic';
    if (/^(avif|avis)$/.test(brand)) return 'image/avif';
  }
  if (buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  return '';
}

// 海报归一化：HEIC 转 JPEG（签名 URL 改后缀会 403，只能本地转码），其余原样交给 sharp
async function normalizePoster(buf) {
  if (!buf || !buf.length) return null;
  if (sniffImageType(buf) === 'image/heic') {
    const convert = require('heic-convert');
    const out = await convert({ buffer: buf, format: 'JPEG', quality: 0.88 });
    return Buffer.from(out);
  }
  return buf;
}

function wrapLines(text, maxWidth = 12, maxLines = 3) {
  const chars = [...String(text || '')];
  const lines = [];
  let line = '', width = 0;
  for (const ch of chars) {
    const w = /[\u1100-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1;
    if (width + w > maxWidth && line) { lines.push(line); line = ''; width = 0; }
    line += ch; width += w;
    if (lines.length === maxLines) break;
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (!lines.length) lines.push('短剧');
  return lines;
}

const paletteOf = (title, subtitle) => {
  const hash = crypto.createHash('sha1').update(String(title) + '|' + subtitle).digest();
  return PALETTES[hash[0] % PALETTES.length];
};

// 竖版占位封面 PNG 600×900（条目/题材无海报时回退，保证不空封面）
async function placeholderPng(title, subtitle = '') {
  const name = String(title || '短剧').trim() || '短剧';
  const [dark, light] = paletteOf(name, subtitle);
  const lines = wrapLines(name);
  const fontSize = lines.some(l => [...l].length > 6) ? 64 : 78;
  const lineHeight = fontSize * 1.35;
  const startY = 450 - (lines.length - 1) * lineHeight / 2;
  const text = lines.map((l, i) =>
    `<text x="300" y="${Math.round(startY + i * lineHeight)}" font-size="${fontSize}" font-weight="400" fill="#ffffff" text-anchor="middle" font-family="${FONT}">${esc(l)}</text>`
  ).join('');
  const sub = subtitle
    ? `<text x="300" y="820" font-size="34" fill="rgba(255,255,255,0.85)" text-anchor="middle" font-family="${FONT}">${esc(subtitle)}</text>`
    : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900" viewBox="0 0 600 900">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="${light}"/><stop offset="1" stop-color="${dark}"/></linearGradient></defs>` +
    `<rect width="600" height="900" fill="url(#g)"/>` +
    `<circle cx="520" cy="110" r="190" fill="rgba(255,255,255,0.10)"/>` +
    `<circle cx="60" cy="800" r="150" fill="rgba(0,0,0,0.14)"/>` +
    `<rect x="36" y="36" width="528" height="828" rx="24" fill="none" stroke="rgba(255,255,255,0.35)" stroke-width="3"/>` +
    text + sub + `</svg>`;
  return sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
}

const placeholderTag = (title, subtitle = '') =>
  'ph-png-v3-' + crypto.createHash('sha1').update(String(title) + '|' + subtitle).digest('hex').slice(0, 12);

// 书架库封面 PNG。posterBufs 为已抓取的海报原始字节（可含 HEIC，内部转码），
// 坏图逐张跳过；不足五张时循环补位，无海报退渐变底+标题。
async function shelfPng(name, platform = '', posterBufs = [], { width = 1920, nameEn = '' } = {}) {
  const title = String(name || '短剧').trim() || '短剧';
  const W = width, H = Math.round(width * 9 / 16);
  const scale = W / 1920;
  // 海报归一化+校验，坏图跳过
  const posters = [];
  for (const raw of posterBufs) {
    if (posters.length >= 5) break;
    try {
      const buf = await normalizePoster(raw);
      if (!buf) continue;
      const meta = await sharp(buf).metadata();
      if (!meta.width || !meta.height) continue;
      posters.push(buf);
    } catch { /* 单张坏图不拖垮整图 */ }
  }
  const tiles = [];
  for (let i = 0; i < 5; i++) tiles.push(posters.length ? posters[i % posters.length] : null);

  const [dark, light] = paletteOf(title, platform);
  // 背景：首张海报全幅虚化；无海报用渐变
  let bg;
  if (posters[0]) {
    bg = await sharp(posters[0]).resize(W, H, { fit: 'cover' })
      .blur(Math.max(2, 28 * scale)).toBuffer();
  } else {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0" stop-color="${light}"/><stop offset="1" stop-color="${dark}"/></linearGradient></defs>` +
      `<rect width="${W}" height="${H}" fill="url(#g)"/></svg>`;
    bg = await sharp(Buffer.from(svg)).png().toBuffer();
  }

  // 底栏尺寸与原项目同一公式（按 1920 基准缩放）
  const bottomMargin = Math.max(7, Math.floor(H * 0.022));
  const g0 = Math.max(5, Math.floor(W * 0.0098));
  const maxH = Math.floor(Math.min(H * 0.48, 520 * scale));
  let cellW = Math.min(Math.floor((W - 6 * g0) / 5), Math.floor(maxH * 2 / 3));
  let cellH = Math.floor(cellW * 3 / 2);
  if (cellH > maxH) { cellH = maxH; cellW = Math.floor(cellH * 2 / 3); }
  const spare = W - 5 * cellW;
  const gapBase = Math.floor(spare / 6), gapRem = spare % 6;
  const gaps = Array.from({ length: 6 }, (_, i) => gapBase + (i < gapRem ? 1 : 0));
  const radius = Math.max(5, Math.min(18, Math.floor(cellW / 18)));
  const rowY = H - bottomMargin - cellH;
  const xs = [];
  let acc = gaps[0];
  for (let i = 0; i < 5; i++) { xs.push(acc); acc += cellW + gaps[i + 1]; }

  const composites = [];
  // 黑色遮罩 0.3
  composites.push({
    input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#000000" opacity="0.3"/></svg>`),
    top: 0, left: 0,
  });
  // 底栏五张圆角海报
  for (let i = 0; i < 5; i++) {
    if (!tiles[i]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${cellW}" height="${cellH}">` +
        `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
        `<stop offset="0" stop-color="${light}"/><stop offset="1" stop-color="${dark}"/></linearGradient></defs>` +
        `<rect width="${cellW}" height="${cellH}" rx="${radius}" fill="url(#g)" opacity="0.85"/></svg>`;
      composites.push({ input: Buffer.from(svg), top: rowY, left: xs[i] });
      continue;
    }
    const mask = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${cellW}" height="${cellH}">` +
      `<rect width="${cellW}" height="${cellH}" rx="${radius}" fill="#ffffff"/></svg>`);
    const tile = await sharp(tiles[i]).resize(cellW, cellH, { fit: 'cover' })
      .composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
    composites.push({ input: tile, top: rowY, left: xs[i] });
  }
  // 左上标题：中文 0.136H、英文 0.051H 大写
  const titleLen = [...title].length;
  const zhSize = Math.max(21, Math.floor(Math.min(H * 0.136, (W * 0.88) / Math.max(1, titleLen))));
  const enSize = Math.max(10, Math.floor(H * 0.051));
  const enText = (String(nameEn || '').trim() || ((platform ? platform + ' · ' : '') + 'SHORT DRAMA')).toUpperCase();
  const gap = Math.max(18, Math.floor(H * 0.060));
  const blockH = zhSize + gap + enSize;
  const marginLeft = Math.floor(W * 0.042);
  const marginTop = Math.max(Math.floor(H * 0.02), Math.floor((rowY - blockH) / 2));
  const zhY = marginTop + zhSize;
  const enY = zhY + gap + enSize;
  const titleSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">` +
    `<text x="${marginLeft}" y="${zhY}" font-size="${zhSize}" font-weight="400" fill="#ffffff" font-family="${ZH_FONT}">${esc(title)}</text>` +
    `<text x="${marginLeft}" y="${enY}" font-size="${enSize}" fill="#ffffff" letter-spacing="${Math.max(1, Math.round(4 * scale))}" font-family="${EN_FONT}">${esc(enText)}</text></svg>`;
  composites.push({ input: Buffer.from(titleSvg), top: 0, left: 0 });

  return sharp(bg).composite(composites)
    .png({ palette: true, quality: 92, effort: 4 }).toBuffer();
}

const bookshelfTag = (name, platform = '', posterUrls = [], nameEn = '') =>
  'shelf-png-v4-' + crypto.createHash('sha1')
    .update(String(name) + '|' + platform + '|' + nameEn + '|' + posterUrls.join(',')).digest('hex').slice(0, 12);

module.exports = { placeholderPng, placeholderTag, shelfPng, bookshelfTag, sniffImageType, normalizePoster };
