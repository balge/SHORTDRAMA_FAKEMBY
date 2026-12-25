'use strict';
// 真实模块实调（手动）：MODULE_FILE=/path/to/module.js node test/real-module.js [搜索词]
// 只读加载本地明文模块，实调列表/详情/播放解析，不写仓库。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WidgetRuntime } = require('../src/runtime');

(async () => {
  const file = process.env.MODULE_FILE;
  if (!file) { console.error('用法: MODULE_FILE=/path/to/module.js node test/real-module.js [搜索词]'); process.exit(2); }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdf-real-'));
  const rt = new WidgetRuntime({ dataDir: tmp });
  const id = rt.loadFile(file);
  const meta = rt.get(id).meta;
  console.log('模块:', id, meta.title, meta.version);
  const entry = (meta.modules || []).find(e => e.functionName && !/danmu|calendar|upcoming|diagnostic|log/i.test(e.id + e.title + e.functionName));
  console.log('入口:', entry.title, entry.functionName);
  const params = { page: 1 };
  for (const p of entry.params || []) {
    if (p.default !== undefined) params[p.name] = p.default;
    else if (p.value !== undefined && p.value !== '') params[p.name] = p.value;
  }
  const list = await rt.invoke(id, entry.functionName, params, { timeoutMs: 60000 });
  console.log('列表条数:', Array.isArray(list) ? list.length : typeof list);
  if (!Array.isArray(list) || !list.length) throw new Error('列表为空');
  console.log('首条:', list[0].title, list[0].link);
  const kw = process.argv[2] || list[0].title;
  if (meta.search && meta.search.functionName) {
    const hits = await rt.invoke(id, meta.search.functionName, { keyword: kw, page: 1 }, { timeoutMs: 60000 });
    console.log('搜索「' + kw + '」条数:', Array.isArray(hits) ? hits.length : typeof hits,
      Array.isArray(hits) && hits[0] ? '首条:' + hits[0].title : '');
  }
  const detail = await rt.invoke(id, 'loadDetail', list[0].link || list[0].id, { timeoutMs: 60000 });
  const eps = (detail && detail.episodeItems) || [];
  console.log('详情:', detail.title, '集数:', eps.length);
  if (!eps.length) throw new Error('详情无集');
  const ep = eps[0];
  const streams = await rt.invoke(id, 'loadResource',
    { link: ep.link || ep.id, id: ep.link || ep.id, episode: ep.episode || 1, episodeNumber: ep.episode || 1 },
    { timeoutMs: 60000 });
  const arr = Array.isArray(streams) ? streams : [streams];
  console.log('播放线路:', arr.length, arr[0] && arr[0].name,
    arr[0] && arr[0].url ? arr[0].url.slice(0, 80) + '…' : '无URL');
  if (!arr.length || !arr[0].url) throw new Error('播放解析无线路');
  console.log('真实模块实调通过');
})().catch(e => { console.error('实调失败:', e.message); process.exit(1); });
