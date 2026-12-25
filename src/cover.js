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

module.exports = { placeholderSvg, placeholderTag };
