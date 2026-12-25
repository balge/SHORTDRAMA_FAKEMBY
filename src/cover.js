'use strict';
// 生成式占位封面：零依赖竖版 SVG，按平台/名称配色，保证任何条目都有图不空封面。
const crypto = require('crypto');

const PALETTES = [
  ['#7c2d12', '#ea580c'], ['#1e3a8a', '#2563eb'], ['#581c87', '#9333ea'],
  ['#831843', '#db2777'], ['#134e4a', '#0d9488'], ['#713f12', '#ca8a04'],
  ['#312e81', '#4f46e5'], ['#7f1d1d', '#dc2626'], ['#14532d', '#16a34a'],
  ['#164e63', '#0891b2'],
];

const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

// 按显示宽度折行（中文按 2 宽），最多 3 行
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

function placeholderSvg(title, subtitle = '') {
  const name = String(title || '短剧').trim() || '短剧';
  const hash = crypto.createHash('sha1').update(name + '|' + subtitle).digest();
  const [dark, light] = PALETTES[hash[0] % PALETTES.length];
  const lines = wrapLines(name);
  const fontSize = lines.some(l => [...l].length > 6) ? 64 : 78;
  const lineHeight = fontSize * 1.35;
  const startY = 450 - (lines.length - 1) * lineHeight / 2;
  const text = lines.map((l, i) =>
    `<text x="300" y="${Math.round(startY + i * lineHeight)}" font-size="${fontSize}" font-weight="700" fill="#ffffff" text-anchor="middle" font-family="'PingFang SC','Microsoft YaHei','Noto Sans CJK SC',sans-serif">${esc(l)}</text>`
  ).join('');
  const sub = subtitle
    ? `<text x="300" y="820" font-size="34" fill="rgba(255,255,255,0.85)" text-anchor="middle" font-family="'PingFang SC','Microsoft YaHei','Noto Sans CJK SC',sans-serif">${esc(subtitle)}</text>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900" viewBox="0 0 600 900">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="${light}"/><stop offset="1" stop-color="${dark}"/></linearGradient></defs>` +
    `<rect width="600" height="900" fill="url(#g)"/>` +
    `<circle cx="520" cy="110" r="190" fill="rgba(255,255,255,0.10)"/>` +
    `<circle cx="60" cy="800" r="150" fill="rgba(0,0,0,0.14)"/>` +
    `<rect x="36" y="36" width="528" height="828" rx="24" fill="none" stroke="rgba(255,255,255,0.35)" stroke-width="3"/>` +
    text + sub + `</svg>`;
}

const placeholderTag = (title, subtitle = '') =>
  'ph-' + crypto.createHash('sha1').update(String(title) + '|' + subtitle).digest('hex').slice(0, 12);

// ---------- 书架风格媒体库封面 ----------
// 参考 Muvyo 虚拟库的书架式库封面：木质书架 + 书脊阵列 + 剧海报立在架上 + 库名铭牌。
// 零依赖 SVG 实现；海报由服务端抓取后以 data URI 内嵌（posters 参数），抓不到则纯书脊。
const SPINE_COLORS = ['#8c3b2e', '#2e5e8c', '#3f7a4e', '#b07d2b', '#6b4a8c', '#a03d5c',
  '#2b7a78', '#94502a', '#44546e', '#7a2e3f', '#5c7a2e', '#2e4a7a', '#c2a15c', '#704214'];

function seededRand(seedText) {
  let h = crypto.createHash('sha1').update(seedText).digest().readUInt32LE(0) || 1;
  return () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 10000) / 10000; };
}

function shelfRow(rand, yBase, poster) {
  // yBase 为搁板上表面 y；书脊从左排到右，海报立在随机位置
  const parts = [];
  let x = 52;
  const posterW = 118, posterH = 168;
  const posterX = poster ? 90 + Math.floor(rand() * 300) : -999;
  let posterPlaced = false;
  while (x < 530) {
    if (poster && !posterPlaced && x >= posterX) {
      const py = yBase - posterH;
      parts.push(
        `<rect x="${x + 4}" y="${py + 6}" width="${posterW}" height="${posterH}" rx="4" fill="rgba(0,0,0,0.45)"/>` +
        `<image x="${x}" y="${py}" width="${posterW}" height="${posterH}" preserveAspectRatio="xMidYMid slice" href="${poster}"/>` +
        `<rect x="${x}" y="${py}" width="${posterW}" height="${posterH}" rx="4" fill="none" stroke="rgba(255,240,210,0.55)" stroke-width="2"/>` +
        `<rect x="${x}" y="${py}" width="10" height="${posterH}" fill="rgba(0,0,0,0.28)"/>`);
      x += posterW + 10;
      posterPlaced = true;
      continue;
    }
    const w = 22 + Math.floor(rand() * 20);
    const h = 138 + Math.floor(rand() * 42);
    const color = SPINE_COLORS[Math.floor(rand() * SPINE_COLORS.length)];
    const lean = rand() < 0.08;
    const y = yBase - h;
    const band = rand() < 0.7
      ? `<rect x="${x + 3}" y="${y + 14}" width="${w - 6}" height="4" fill="rgba(232,197,120,0.85)"/>` +
        `<rect x="${x + 3}" y="${yBase - 20}" width="${w - 6}" height="4" fill="rgba(232,197,120,0.7)"/>`
      : '';
    const spine = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="${color}"/>` +
      `<rect x="${x}" y="${y}" width="5" height="${h}" fill="rgba(255,255,255,0.16)"/>` +
      `<rect x="${x + w - 5}" y="${y}" width="5" height="${h}" fill="rgba(0,0,0,0.22)"/>` + band;
    parts.push(lean
      ? `<g transform="rotate(-7 ${x + w} ${yBase})">${spine}</g>`
      : spine);
    x += w + 3 + Math.floor(rand() * 5);
  }
  // 搁板
  parts.push(
    `<rect x="36" y="${yBase}" width="528" height="16" rx="3" fill="#6d4525"/>` +
    `<rect x="36" y="${yBase}" width="528" height="5" fill="#8a5c33"/>` +
    `<rect x="36" y="${yBase + 16}" width="528" height="10" fill="rgba(0,0,0,0.35)"/>`);
  return parts.join('');
}

function bookshelfSvg(name, platform = '', posters = []) {
  const title = String(name || '短剧').trim() || '短剧';
  const rand = seededRand(title + '|' + platform);
  const lines = wrapLines(title, 14, 2);
  const fontSize = lines.some(l => [...l].length > 7) ? 52 : 62;
  const titleText = lines.map((l, i) =>
    `<text x="300" y="${104 + i * (fontSize * 1.25)}" font-size="${fontSize}" font-weight="700" fill="#f3e2bb" text-anchor="middle" font-family="'PingFang SC','Microsoft YaHei','Noto Sans CJK SC',sans-serif">${esc(l)}</text>`
  ).join('');
  const sub = platform
    ? `<text x="300" y="${104 + lines.length * fontSize * 1.25 + 6}" font-size="30" fill="rgba(243,226,187,0.75)" text-anchor="middle" font-family="'PingFang SC','Microsoft YaHei','Noto Sans CJK SC',sans-serif">${esc(platform)} · 短剧</text>`
    : '';
  const shelfYs = [452, 656, 860];
  const shelves = shelfYs.map((y, i) => shelfRow(rand, y, posters[i] || '')).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900" viewBox="0 0 600 900">` +
    `<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0" stop-color="#3a2718"/><stop offset="1" stop-color="#241608"/></linearGradient></defs>` +
    `<rect width="600" height="900" fill="url(#bg)"/>` +
    `<rect x="20" y="20" width="560" height="860" rx="14" fill="none" stroke="#8a5c33" stroke-width="6"/>` +
    titleText + sub + shelves + `</svg>`;
}

const bookshelfTag = (name, platform = '', posterUrls = []) =>
  'bs-' + crypto.createHash('sha1')
    .update(String(name) + '|' + platform + '|' + posterUrls.join(',')).digest('hex').slice(0, 12);

module.exports = { placeholderSvg, placeholderTag, bookshelfSvg, bookshelfTag };
