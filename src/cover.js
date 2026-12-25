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

// ---------- 书架风格媒体库封面（style_shelf_1 等价实现）----------
// 参考 balge/emby-virtual-proxy 的 style_shelf_1（Pillow）：1920×1080 横版，
// 背景图全幅高斯虚化 + 均匀黑色遮罩 0.3 + 左上纯白标题（中文大字/英文小字大写）
// + 底栏五张等宽 2:3 圆角海报。零依赖约束下用 SVG 等价实现：feGaussianBlur
// 代替 Pillow 高斯模糊，海报服务端抓取后 data URI 内嵌，字体用客户端系统字体。
function shelfSvg(name, platform = '', posters = []) {
  const title = String(name || '短剧').trim() || '短剧';
  const W = 1920, H = 1080;
  const tiles = [];
  for (let i = 0; i < 5; i++) tiles.push(posters[i % Math.max(1, posters.length)] || '');
  const bg = posters[0] || '';
  // 底栏尺寸与原项目同一公式
  const bottomMargin = Math.max(14, Math.floor(H * 0.022));
  const g0 = Math.max(10, Math.floor(W * 0.0098));
  const maxH = Math.floor(Math.min(H * 0.48, 520));
  let cellW = Math.min(Math.floor((W - 6 * g0) / 5), Math.floor(maxH * 2 / 3));
  let cellH = Math.floor(cellW * 3 / 2);
  if (cellH > maxH) { cellH = maxH; cellW = Math.floor(cellH * 2 / 3); }
  const spare = W - 5 * cellW;
  const gapBase = Math.floor(spare / 6), gapRem = spare % 6;
  const gaps = Array.from({ length: 6 }, (_, i) => gapBase + (i < gapRem ? 1 : 0));
  const radius = Math.max(10, Math.min(18, Math.floor(cellW / 18)));
  const rowY = H - bottomMargin - cellH;
  const xs = [];
  let acc = gaps[0];
  for (let i = 0; i < 5; i++) { xs.push(acc); acc += cellW + gaps[i + 1]; }

  const hash = crypto.createHash('sha1').update(title + '|' + platform).digest();
  const [dark, light] = PALETTES[hash[0] % PALETTES.length];
  const bgLayer = bg
    ? `<image x="-60" y="-60" width="${W + 120}" height="${H + 120}" preserveAspectRatio="xMidYMid slice" href="${bg}" filter="url(#blur)"/>`
    : `<rect width="${W}" height="${H}" fill="url(#bg)"/>`;
  const tileLayer = tiles.map((p, i) => p
    ? `<clipPath id="tile${i}"><rect x="${xs[i]}" y="${rowY}" width="${cellW}" height="${cellH}" rx="${radius}"/></clipPath>` +
      `<image x="${xs[i]}" y="${rowY}" width="${cellW}" height="${cellH}" preserveAspectRatio="xMidYMid slice" href="${p}" clip-path="url(#tile${i})"/>`
    : `<rect x="${xs[i]}" y="${rowY}" width="${cellW}" height="${cellH}" rx="${radius}" fill="url(#bg)" opacity="0.85"/>`
  ).join('');

  // 标题：中文 0.136H、英文 0.051H 大写，行距约 2 倍，块垂直居中于底栏上方
  const titleLen = [...title].length;
  const zhSize = Math.max(42, Math.floor(Math.min(H * 0.136, (W * 0.88) / Math.max(1, titleLen))));
  const enSize = Math.max(19, Math.floor(H * 0.051));
  const enText = (platform ? platform + ' · ' : '') + 'SHORT DRAMA';
  const gap = Math.max(36, Math.floor(H * 0.060));
  const blockH = zhSize + gap + enSize;
  const marginLeft = Math.floor(W * 0.042);
  const marginTop = Math.max(Math.floor(H * 0.02), Math.floor((rowY - blockH) / 2));
  const zhY = marginTop + zhSize;
  const enY = zhY + gap + enSize;
  const font = "'PingFang SC','Microsoft YaHei','Noto Sans CJK SC',sans-serif";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
    `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="${light}"/><stop offset="1" stop-color="${dark}"/></linearGradient>` +
    `<filter id="blur" x="-5%" y="-5%" width="110%" height="110%"><feGaussianBlur stdDeviation="28"/></filter></defs>` +
    bgLayer +
    `<rect width="${W}" height="${H}" fill="#000000" opacity="0.3"/>` +
    `<text x="${marginLeft}" y="${zhY}" font-size="${zhSize}" font-weight="700" fill="#ffffff" font-family="${font}">${esc(title)}</text>` +
    `<text x="${marginLeft}" y="${enY}" font-size="${enSize}" fill="#ffffff" letter-spacing="4" font-family="${font}">${esc(enText.toUpperCase())}</text>` +
    tileLayer + `</svg>`;
}

const bookshelfTag = (name, platform = '', posterUrls = []) =>
  'shelf-' + crypto.createHash('sha1')
    .update(String(name) + '|' + platform + '|' + posterUrls.join(',')).digest('hex').slice(0, 12);

module.exports = { placeholderSvg, placeholderTag, shelfSvg, bookshelfSvg: shelfSvg, bookshelfTag };
