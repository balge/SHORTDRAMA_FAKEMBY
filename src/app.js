'use strict';
// 短剧专用假 Emby 主服务。Emby API 形态参考 MakkaPakka518/FAKEMBY（MIT），数据源换成短剧模块运行时。
const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { openStore } = require('./store');
const E = require('./emby');
const { panelHtml } = require('./panel');
const { placeholderPng, placeholderTag, shelfPng, bookshelfTag, sniffImageType, normalizePoster } = require('./cover');
const zlib = require('zlib');
const { Transform } = require('stream');
const { BundleUpdater } = require('./bundle-updater');
const { sortStreams } = require('./quality');
const { DataCache } = require('./cache');
const { bucketWidth, ImageStore, sendImage } = require('./images');
const { parseSampleAesPlaylist, decryptCencMp4, parseCencPlan, decryptSample, planRange } = require('./cenc');

let presets = { buildLibraries: () => [], genreOptionsOf: () => [] };
let searchLib = { mergeSearchResults: (kw, per) => per.flatMap(p => p.items.map(i => ({ ...i, platform: p.platform }))) };
try { presets = require('./presets'); } catch {}
try { searchLib = require('./search'); } catch {}

const VERSION = (() => { try { return require('../package.json').version; } catch { return '0.1.0'; } })();
// 内置官方模块包地址：安装即用、零配置；环境变量或面板配置可覆盖。
const DEFAULT_BUNDLE_CONFIG = {
  bundleMd5Url: 'https://file.20110827.xyz/shortdrama-bundle/bundle.md5',
  bundleEncUrl: 'https://file.20110827.xyz/shortdrama-bundle/bundle.enc',
  decryptUrl: 'https://file.20110827.xyz/shortdrama-bundle',
};
const SKIP_ENTRY = /danmu|弹幕|calendar|日历|upcoming|待播|diagnostic|诊断|host_?log|日志|stream|播放资源|search|搜索|openseries|打开合集/i;

function createApp(opts = {}) {
  const dataDir = opts.dataDir || process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  const serverName = opts.serverName || process.env.SERVER_NAME || '短剧';
  const store = openStore(dataDir);
  // 面板密码：显式配置优先；未配置则首次启动自动生成强密码，存 data 目录并打印日志（不写死弱口令）。
  let panelPassword = opts.panelPassword ?? process.env.PANEL_PASSWORD ?? '';
  let panelPasswordGenerated = false;
  if (!panelPassword) {
    const pwFile = path.join(dataDir, 'panel-password.txt');
    try { panelPassword = fs.readFileSync(pwFile, 'utf8').trim(); } catch {}
    if (!panelPassword) {
      panelPassword = crypto.randomBytes(18).toString('base64url');
      fs.writeFileSync(pwFile, panelPassword + '\n', { mode: 0o600 });
      panelPasswordGenerated = true;
    }
    console.log('[panel] 未配置 PANEL_PASSWORD，使用自动生成的面板密码（存于 ' + pwFile + '）：' + panelPassword);
  }
  const secret = opts.secret || process.env.TOKEN_SECRET || ('sdf:' + panelPassword + ':' + serverName);
  const serverId = crypto.createHash('md5').update('shortdrama-fakemby:' + serverName).digest('hex');
  const { WidgetRuntime } = require('./runtime');
  const runtime = new WidgetRuntime({ dataDir });
  const streamSources = new Map(); // sourceId -> {url, headers, at}
  const segmentStore = new Map(); // segKey -> {body|url, headers, contentType, at}
  let activeStreams = 0; // 正在下发的 stream 数，下一集预加载据此限速让路
  // 预加载限速：当前集播放码率约 0.25MB/s，800KB/s 上限让 13.5MB 的
  // 下一集下了 32.7s（2026-12-26 真机），用户切集时还没下完等于没预加载。
  // 提到 8MB/s 一集约 2s 下完，仍远低于家庭宽带、不抢播放。
  const PRELOAD_CAP_ACTIVE = 32 * 1024 * 1024;
  const PRELOAD_CAP_IDLE = 64 * 1024 * 1024;
  const SEGMENT_TTL = 30 * 60000;
  function pruneSegments() {
    const now = Date.now();
    for (const [k, v] of segmentStore) if (now - v.at > SEGMENT_TTL) segmentStore.delete(k);
    while (segmentStore.size > 4000) segmentStore.delete(segmentStore.keys().next().value);
  }
  // m3u8 分片改写：红果内嵌列表分片是 data: URI，SenPlayer 不认 data:，
  // 会把它当相对路径拼到 stream 后面请求（无 api_key -> 401，播放失败）。
  // 代理 m3u8 的相对分片同理会拼到 /Videos/:id/ 下无路由。
  // 统一改写为本服务分片端点并拼用户自己的 api_key（session key），
  // 分片字节/上游地址存内存表，端点凭 key + segKey 取数。
  function rewritePlaylist(text, { itemId, sourceId, token, baseUrl, headers }) {
    pruneSegments();
    const segUrl = entry => {
      // 确定性 key：下一集预加载时预拉的首分片字节，正式播放改写同一列表时能命中
      const ident = entry.url || ('body:' + crypto.createHash('sha1').update(entry.body).digest('hex'));
      const key = sourceId + '-seg-' + crypto.createHash('sha1').update(ident).digest('hex').slice(0, 16);
      const prev = segmentStore.get(key);
      segmentStore.set(key, { ...entry, ...(prev && prev.body && !entry.body ? { body: prev.body } : {}), at: Date.now() });
      return '/emby/Videos/' + itemId + '/segment?MediaSourceId=' + encodeURIComponent(sourceId) +
        '&seg=' + encodeURIComponent(key) + (token ? '&api_key=' + encodeURIComponent(token) : '');
    };
    const mapUri = uri => {
      const dm = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(uri);
      if (dm) {
        const body = dm[2] ? Buffer.from(dm[3], 'base64')
          : Buffer.from(decodeURIComponent(dm[3]), 'utf8');
        return segUrl({ body, contentType: dm[1] || 'video/mp4' });
      }
      if (/^https?:\/\//i.test(uri) || baseUrl) {
        let abs;
        try { abs = new URL(uri, baseUrl).href; } catch { return uri; }
        return segUrl({ url: abs, headers: headers || {} });
      }
      return uri;
    };
    return text.split(/\r?\n/).map(line => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (m0, uri) => 'URI="' + mapUri(uri) + '"');
      }
      return mapUri(t);
    }).join('\n');
  }
  function sendBodyWithRange(req, res, body, contentType) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : Math.max(0, body.length - Number(range[2]));
      let end = range[1] && range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
      if (start > end || start >= body.length) {
        res.writeHead(416, { 'content-range': 'bytes */' + body.length });
        return res.end();
      }
      const slice = body.subarray(start, end + 1);
      res.writeHead(206, { 'content-type': contentType, 'content-length': slice.length,
        'content-range': 'bytes ' + start + '-' + end + '/' + body.length,
        'accept-ranges': 'bytes', 'cache-control': 'no-store' });
      return res.end(slice);
    }
    res.writeHead(200, { 'content-type': contentType, 'content-length': body.length,
      'accept-ranges': 'bytes', 'cache-control': 'no-store' });
    return res.end(body);
  }
  const libCoverCache = new Map(); // libId -> {at, urls}（书架封面海报 URL；成品图走 imageStore 落盘）
  const imageStore = new ImageStore(path.join(dataDir, 'image-cache'));
  const libCoverInflight = new Map();
  const registeredSeries = new Map(); // seriesId -> 指纹，已注册未变化不重复写库
  const registeredDetails = new Map(); // seriesId -> 分集指纹，详情未变化不重复注册 500 集
  // 数据缓存（落盘 SQLite）：列表 15 分钟、榜单 30 分钟、详情 1 小时、搜索 5 分钟；
  // 过期先返旧数据后台刷新；播放解析不缓存（签名过期）；封面 6 小时。
  const cache = new DataCache(store);
  const LIST_TTL = 30 * 60000, RANK_TTL = 60 * 60000;
  const DETAIL_TTL = 6 * 3600000, SEARCH_TTL = 10 * 60000;
  const COVER_TTL = 6 * 3600000, COVER_RETRY_TTL = 10 * 60000;
  const isRankLib = lib => /榜|排行|rank|hot/i.test([lib.name, lib.entryTitle, lib.functionName].join(' '));
  const listTtlOf = lib => (isRankLib(lib) ? RANK_TTL : LIST_TTL);

  // 本地明文模块目录（开发/自备模块；生产走加密包）
  const moduleDir = opts.moduleDir || process.env.MODULE_DIR || '';
  if (moduleDir && fs.existsSync(moduleDir)) {
    for (const f of fs.readdirSync(moduleDir).filter(f => f.endsWith('.js')).sort()) {
      try { runtime.loadFile(path.join(moduleDir, f)); }
      catch (e) { console.error('[module] 加载失败', f, e.message); }
    }
  }
  if (process.env.EMBY_USERNAME && process.env.EMBY_PASSWORD && !store.findUser(process.env.EMBY_USERNAME)) {
    try { store.createUser(process.env.EMBY_USERNAME, process.env.EMBY_PASSWORD); } catch {}
  }

  const getBundleConfig = () => {
    const saved = store.configGet('bundleConfig', {});
    return {
      bundleMd5Url: saved.bundleMd5Url || process.env.BUNDLE_MD5_URL || DEFAULT_BUNDLE_CONFIG.bundleMd5Url,
      bundleEncUrl: saved.bundleEncUrl || process.env.BUNDLE_ENC_URL || DEFAULT_BUNDLE_CONFIG.bundleEncUrl,
      decryptUrl: saved.decryptUrl || process.env.DECRYPT_URL || DEFAULT_BUNDLE_CONFIG.decryptUrl,
    };
  };
  const updater = new BundleUpdater({
    runtime, store, getConfig: getBundleConfig,
    createRuntime: () => new WidgetRuntime({ dataDir: path.join(dataDir, 'shadow') }),
  });

  // ---------- 库 ----------
  function platformOf(meta) {
    const t = String(meta.title || (meta.meta && (meta.meta.title || meta.meta.name)) || meta.id || '');
    for (const name of ['红果', '抖音', '火龙', '七猫', '喜番', '河马', '好看', '围观', '星芽']) {
      if (t.includes(name)) return name;
    }
    return t.replace(/短剧|漫剧/g, '') || meta.id;
  }
  let libsMemo = null; // {at, sig, libs}：每请求多次重建库表+读配置是纯浪费
  function candidateLibraries() {
    const metas = runtime.list();
    const sig = metas.map(m => m.id + '@' + m.version).join(',');
    if (libsMemo && libsMemo.sig === sig && Date.now() - libsMemo.at < 3000) return libsMemo.libs;
    const presetLibs = presets.buildLibraries(metas.map(m => ({
      id: m.id, title: m.title, modules: m.modules,
    }))) || [];
    const presetKeys = new Set(presetLibs.map(l => l.key));
    const libs = presetLibs.map(l => ({ ...l, enabled: l.enabled !== false,
      sources: [{ widgetId: l.widgetId, platform: l.platform, functionName: l.functionName,
        entryTitle: l.name, params: l.params || {} }], sortMode: 'interleave' }));
    // 未预置入口也列为候选（默认关），面板可勾选；弹幕/日历/待播/诊断不列
    // 没有任何预置库的模块（如自备模块）默认启用其第一个入口，避免装上没库
    const presetWidgets = new Set(presetLibs.map(l => l.widgetId));
    for (const m of metas) {
      let firstCandidate = true;
      for (const entry of m.modules || []) {
        if (!entry.functionName || SKIP_ENTRY.test([entry.id, entry.title, entry.functionName].join(' '))) continue;
        const key = m.id + '|' + (entry.id || entry.functionName);
        if (libs.some(l => l.widgetId === m.id && l.functionName === entry.functionName &&
            JSON.stringify(l.params || {}) === JSON.stringify(entryFixedParams(entry)))) continue;
        libs.push({
          key, name: platformOf(m) + '·' + (entry.title || entry.functionName),
          widgetId: m.id, platform: platformOf(m), functionName: entry.functionName,
          entryTitle: entry.title || entry.functionName, params: entryFixedParams(entry),
          sources: [{ widgetId: m.id, platform: platformOf(m), functionName: entry.functionName,
            entryTitle: entry.title || entry.functionName, params: entryFixedParams(entry) }],
          sortMode: 'interleave',
          enabled: !presetWidgets.has(m.id) && firstCandidate, sort: 900,
        });
        firstCandidate = false;
      }
    }
    // 自建库（参数组合建库，借 mediavault 虚拟库多选并集语义）：多平台多入口
    // 各带自己的参数组合，落 data 配置持久化；与预置库同级展示。
    for (const c of customLibraries()) {
      const srcs = (c.sources || []).filter(src => runtime.get(src.widgetId));
      if (!srcs.length) continue;
      const platforms = [...new Set(srcs.map(src => src.platform || platformOf(runtime.get(src.widgetId))))];
      libs.push({
        key: 'custom:' + c.id, custom: true, customId: c.id,
        name: c.name, nameEn: c.nameEn || '',
        widgetId: srcs[0].widgetId, platform: platforms.join('·'),
        functionName: srcs[0].functionName, params: srcs[0].params || {},
        entryTitle: srcs.map(src => (src.platform || '') + '·' + (src.entryTitle || src.functionName)).join(' + '),
        sources: srcs, sortMode: c.sortMode || 'interleave',
        enabled: c.enabled !== false, sort: c.sort ?? 500,
      });
    }
    const overrides = store.configGet('libraryOverrides', {});
    for (const l of libs) {
      l.entryTitle = l.entryTitle || l.name;
      l.sort = l.sort ?? 100;
      const o = l.custom ? null : overrides[l.key];
      if (o) { if (o.enabled !== undefined) l.enabled = !!o.enabled; if (o.name) l.name = o.name; if (o.sort !== undefined) l.sort = Number(o.sort); if (o.nameEn !== undefined) l.nameEn = o.nameEn;
        if (Array.isArray(o.sources) && o.sources.length) {
          l.sources = o.sources.filter(src => runtime.get(src.widgetId));
          if (l.sources.length) {
            l.widgetId = l.sources[0].widgetId; l.functionName = l.sources[0].functionName;
            l.params = l.sources[0].params || {};
            l.platform = [...new Set(l.sources.map(src => src.platform))].join('·');
            l.entryTitle = l.sources.map(src => (src.platform || '') + '·' + (src.entryTitle || src.functionName)).join(' + '); l._edited = true;
          }
        }
        if (o.sortMode) l.sortMode = o.sortMode; }
      l.id = E.libraryId(l.key);
    }
    // 已删除的历史库（预置/候选入口库）：配置删除后不再列出，
    // 组合建库的入口候选不受影响，随时可重新组合创建。
    const deletedKeys = new Set(store.configGet('deletedLibraryKeys', []));
    const visible = deletedKeys.size ? libs.filter(l => !deletedKeys.has(l.key)) : [...libs];
    visible.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name, 'zh'));
    libs.length = 0; libs.push(...visible);
    libsMemo = { at: Date.now(), sig, libs };
    return libs;
  }
  function entryFixedParams(entry) {
    const out = {};
    for (const p of entry.params || []) {
      if (p.default !== undefined) out[p.name] = p.default;
      else if (p.value !== undefined && p.value !== '') out[p.name] = p.value;
    }
    return out;
  }
  // ---- 自建库（参数组合）----
  const customLibraries = () => {
    const v = store.configGet('customLibraries', []);
    return Array.isArray(v) ? v : [];
  };
  const saveCustomLibraries = list => { store.configSet('customLibraries', list); libsMemo = null; };
  // 校验并归一化一条自建库定义：来源必须是已加载模块的可用入口，
  // 参数只保留入口声明过的标量参数（页码/关键词除外），组合完全自由。
  function sanitizeCustomLib(body, existing) {
    const name = String(body.name || '').trim();
    if (!name) throw new Error('库名（中文）不能为空');
    const rawSources = Array.isArray(body.sources) ? body.sources : [];
    if (!rawSources.length) throw new Error('至少选一个来源（平台+入口）');
    if (rawSources.length > 12) throw new Error('来源最多 12 个');
    const sources = rawSources.map(src => {
      const meta = runtime.get(String(src.widgetId || ''));
      if (!meta) throw new Error('模块未加载：' + src.widgetId);
      // 同 functionName 多入口（如七猫各标签入口同为 loadTaggedList）时优先按 entryTitle 对齐
      const entries = (meta.meta.modules || []).filter(e => e.functionName === src.functionName);
      const entry = entries.find(e => src.entryTitle && (e.title || e.functionName) === src.entryTitle) || entries[0];
      if (!entry || SKIP_ENTRY.test([entry.id, entry.title, entry.functionName].join(' '))) {
        throw new Error('入口不可用：' + src.functionName);
      }
      const declared = new Map((entry.params || []).filter(pp => pp && pp.name).map(pp => [pp.name, pp]));
      const params = { ...entryFixedParams(entry) };
      for (const [k, v] of Object.entries(src.params || {})) {
        if (!declared.has(k) || /^(page|keyword)$/i.test(k)) continue;
        if (v === '' || v === null || v === undefined) { delete params[k]; continue; }
        if (typeof v === 'object') continue;
        params[k] = v;
      }
      return {
        widgetId: meta.id, platform: platformOf(meta),
        functionName: entry.functionName, entryTitle: entry.title || entry.functionName,
        params,
      };
    });
    const sortMode = ['interleave', 'concat', 'title'].includes(body.sortMode) ? body.sortMode : 'interleave';
    return {
      id: (existing && existing.id) || crypto.randomBytes(6).toString('hex'),
      name, nameEn: String(body.nameEn || '').trim().slice(0, 60),
      sources, sortMode,
      enabled: body.enabled !== false,
      sort: Number.isFinite(Number(body.sort)) ? Number(body.sort) : ((existing && existing.sort) ?? 500),
      createdAt: (existing && existing.createdAt) || Date.now(),
      updatedAt: Date.now(),
    };
  }
  // 旧模块包参数适配：抖音「分类短剧」category 在现行包里是 input，
  // 实际取值就是筛选剧库 genre 的 content_type 配置。面板侧映射成选择框
  // （动态选项走已有 loadOptions_catalog_genre），模块包更新后声明自带
  // enumeration/dynamicOptions 时本适配自动失效。
  const BUILDER_PARAM_ALIASES = [
    { widgetId: 'forward.meiyao.short-drama', functionName: 'loadList',
      paramName: 'category', dynamic: 'loadOptions_catalog_genre',
      prepend: { title: '全部分类', value: '' } },
    // 围观/好看在 Rex 模块里声明为 input，但取值是固定枚举（围观受众/
    // 排序/剧种、好看榜单 tab 均已实调验证），面板侧对齐成选择框；
    // 围观题材（subject 自由词）与好看分类（tag_id 数字 id，上游无
    // 标题映射接口）保持真输入框。模块包更新声明 enumeration 后自动失效。
    { widgetId: 'forward.weiguan.short-drama', functionName: 'loadList',
      paramName: 'audience',
      options: ['全部', '男频', '女频'].map(v => ({ title: v, value: v })) },
    { widgetId: 'forward.weiguan.short-drama', functionName: 'loadList',
      paramName: 'order',
      options: ['最新', '最热', '最多收藏', '7天内上新'].map(v => ({ title: v, value: v })) },
    { widgetId: 'forward.weiguan.short-drama', functionName: 'loadList',
      paramName: 'shortPlayType',
      options: [{ title: '全部', value: '' }, { title: '真人剧', value: '真人剧' },
        { title: '漫剧', value: '漫剧' }] },
    { widgetId: 'forward.haokan.short-drama', functionName: 'loadRank',
      paramName: 'rank',
      options: [{ title: '热播榜', value: 'hot' }] },
  ];
  const builderAlias = (widgetId, functionName, paramName) =>
    BUILDER_PARAM_ALIASES.find(a => a.widgetId === widgetId &&
      a.functionName === functionName && a.paramName === paramName);
  // 动态选项缓存：上游抖动时返回旧选项，不让下拉只剩静态兜底一项。
  // 落盘持久化：容器重启后冷启动也能立即出全部选项（如抖音分类 48 项），
  // 不等上游动态接口；过期后后台刷新失败仍用旧选项兜底。
  const dynOptionsCache = new Map(Object.entries(
    store.configGet('dynOptionsCache', {}) || {})); // widgetId|dyn -> {at, options}
  const saveDynOptionsCache = () => {
    try { store.configSet('dynOptionsCache', Object.fromEntries(dynOptionsCache)); } catch {}
  };
  const DYN_OPTIONS_TTL = 30 * 60000;
  // 构建器元数据：全部平台×入口×参数（静态选项直出，动态选项标记待面板按需拉）
  let builderMemo = null; // {sig, meta}：模块不变时面板 status 不重建
  function builderMeta() {
    const sig = runtime.list().map(m => m.id + '@' + m.version).join(',');
    if (builderMemo && builderMemo.sig === sig) return builderMemo.meta;
    const meta = runtime.list().map(m => ({
      widgetId: m.id, platform: platformOf(m), title: m.title,
      entries: (m.modules || [])
        .filter(e => e.functionName && !SKIP_ENTRY.test([e.id, e.title, e.functionName].join(' ')))
        .map(e => ({
          functionName: e.functionName, title: e.title || e.functionName,
          params: (e.params || []).filter(pp => pp && pp.name && !/^(page|keyword)$/i.test(pp.name) && pp.type !== 'page')
            .map(pp => {
              const alias = builderAlias(m.id, e.functionName, pp.name);
              const dyn = (pp.dynamicOptions && pp.dynamicOptions.functionName) ||
                (typeof pp.enumOptions === 'string' ? pp.enumOptions : null) ||
                (alias && alias.dynamic) || null;
              const opts = Array.isArray(pp.enumOptions) ? pp.enumOptions
                : Array.isArray(pp.options) ? pp.options : null;
              return {
                name: pp.name, title: pp.title || pp.name,
                // 类型与 Rex 模块声明对齐：enumeration 就是选择框，
                // input 别名枚举（围观/好看/抖音分类）同样升级为选择框
                type: alias && (dyn || alias.options) ? 'enumeration' : (pp.type || 'input'),
                value: pp.value ?? pp.default ?? '',
                options: opts ? opts.filter(o => o && typeof o === 'object')
                  .map(o => ({ title: String(o.title ?? o.name ?? o.label ?? o.value), value: o.value }))
                  : (alias && alias.options ? alias.options
                    : (alias && alias.prepend ? [alias.prepend] : null)),
                dynamic: dyn || null,
              };
            }),
        })),
    })).filter(m => m.entries.length);
    builderMemo = { sig, meta };
    return meta;
  }
  const enabledLibraries = () => candidateLibraries().filter(l => l.enabled);
  const libraryById = id => candidateLibraries().find(l => l.id === id);

  // ---------- 模块调用 ----------
  const listCacheKey = (lib, page, extraParams = {}) => {
    const srcFp = Array.isArray(lib.sources) && lib.sources.length
      ? crypto.createHash('sha1').update(JSON.stringify([lib.sources, lib.sortMode])).digest('hex').slice(0, 10)
      : '';
    return 'list:' + lib.key + '|' + srcFp + '|' + page + '|' + JSON.stringify(extraParams);
  };
  async function callList(lib, page, extraParams = {}, { force = false } = {}) {
    const key = listCacheKey(lib, page, extraParams);
    return cache.fetch(key, 'list', listTtlOf(lib), async () => {
      if (Array.isArray(lib.sources) && lib.sources.length && (lib.custom || lib.sources.length > 1 || lib._edited)) {
        // 跨平台并集：各来源同页并发拉，条目标注来源平台；题材筛选参数
        // 只对声明了该参数的来源生效，其余来源照常（自由组合不互相拖累）。
        const perSource = await Promise.all(lib.sources.map(async src => {
          const meta = runtime.get(src.widgetId);
          const entry = meta && (meta.meta.modules || []).find(e => e.functionName === src.functionName);
          const declared = new Set(((entry && entry.params) || []).map(pp => pp && pp.name));
          const extra = Object.fromEntries(Object.entries(extraParams).filter(([k]) => declared.has(k)));
          try {
            const r = await runtime.invoke(src.widgetId, src.functionName,
              { ...(src.params || {}), ...extra, page }, { timeoutMs: 60000 });
            return (Array.isArray(r) ? r : []).map(it => ({ ...it, _widgetId: src.widgetId, _platform: src.platform }));
          } catch { return []; }
        }));
        let merged;
        if (lib.sortMode === 'concat') merged = perSource.flat();
        else if (lib.sortMode === 'title') {
          merged = perSource.flat().sort((a, b) =>
            String(a.title || a.name || '').localeCompare(String(b.title || b.name || ''), 'zh'));
        } else { // interleave 交错：各平台轮流出，避免一个平台刷屏
          merged = [];
          const max = Math.max(0, ...perSource.map(a => a.length));
          for (let i = 0; i < max; i++) for (const a of perSource) if (a[i]) merged.push(a[i]);
        }
        const seen = new Set();
        return merged.filter(it => {
          const k = it._widgetId + '|' + (it.link || it.id);
          if (seen.has(k)) return false;
          seen.add(k); return true;
        });
      }
      const result = await runtime.invoke(lib.widgetId, lib.functionName,
        { ...(lib.params || {}), ...extraParams, page }, { timeoutMs: 60000 });
      return Array.isArray(result) ? result : [];
    }, { force });
  }
  async function listItems(lib, start, limit, extraParams = {}, { force = false } = {}) {
    // 分页并行拉：先拿第一页估页大小，再把其余页并发拉齐；每页各自走缓存。
    // 必须拉到超过 start+limit 才停：TotalRecordCount 若正好等于本页末尾，
    // Emby 客户端会以为只有一页、不再翻页（此前 needPages 封顶 6 且 total=已拉数，
    // Limit 较大时 total 恰等于返回数，媒体库只展示一页）。
    const first = await callList(lib, 1, extraParams, { force });
    const pageSize = Math.max(first.length, 1);
    const out = []; const seen = new Set();
    const absorb = items => {
      let added = 0;
      for (const it of items) {
        const link = it.link || it.id;
        if (!link || seen.has(link)) continue;
        seen.add(link); out.push(it); added++;
      }
      return added;
    };
    absorb(first);
    let terminal = first.length === 0;
    let nextPage = 2;
    while (!terminal && out.length <= start + limit && nextPage <= 60) {
      // 按页大小估还需几页，一批并发拉（上限 6 页/批，防平台限流）
      const est = Math.max(1, Math.ceil((start + limit + 1 - out.length) / pageSize));
      const batch = Math.min(6, est);
      const pages = await Promise.all(
        Array.from({ length: batch }, (_, i) =>
          callList(lib, nextPage + i, extraParams, { force }).catch(() => [])));
      nextPage += batch;
      for (const items of pages) {
        if (!items.length || absorb(items) === 0) { terminal = true; break; }
      }
    }
    // 顺手记库封面海报：第一页前五部有海报的剧（无筛选条件时），立在书架上
    if (start === 0 && !Object.keys(extraParams).length) {
      const urls = [...new Set(out.map(it => E.posterOf(it)).filter(Boolean))].slice(0, 16);
      // 封面 URL 只在过期后更新：榜单顺序一变就换 tag 会让客户端重拉、
      // 服务端重生成书架图（实测 17 张封面热缓存仍要近 1s 就是它）。
      const cur = libCoverCache.get(lib.id);
      if (urls.length && (!cur || !cur.urls.length || Date.now() - cur.at > COVER_TTL)) {
        libCoverCache.set(lib.id, { at: Date.now(), urls });
        cache.put('cover:' + lib.id, 'cover', urls, COVER_TTL);
      }
    }
    return { total: out.length, items: out.slice(start, start + limit) };
  }
  // 库封面：书架风格生成图（库名铭牌+书脊+海报立架上，缓存 6 小时）
  function coverUrlsOf(lib) {
    const hit = libCoverCache.get(lib.id);
    if (hit && hit.urls && hit.urls.length) return hit.urls;
    const saved = cache.peek('cover:' + lib.id); // 落盘海报 URL，重启后封面不空
    return (saved && saved.value) || [];
  }
  function libCoverTag(lib) {
    return bookshelfTag(lib.name, lib.platform, coverUrlsOf(lib), lib.nameEn || '');
  }
  function refreshLibCover(lib) {
    let hit = libCoverCache.get(lib.id);
    if (!hit) {
      const saved = cache.peek('cover:' + lib.id);
      if (saved && saved.value && saved.value.length) {
        hit = { at: saved.updatedAt, urls: saved.value };
        libCoverCache.set(lib.id, hit);
      }
    }
    const ttl = hit && hit.urls && hit.urls.length ? COVER_TTL : COVER_RETRY_TTL;
    if (hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.urls || []);
    if (libCoverInflight.has(lib.id)) return libCoverInflight.get(lib.id);
    const job = (async () => {
      try {
        let items = await callList(lib, 1);
        let urls = [...new Set(items.map(it => E.posterOf(it)).filter(Boolean))];
        if (urls.length < 8) {
          try {
            const page2 = await callList(lib, 2);
            urls = [...new Set([...urls, ...page2.map(it => E.posterOf(it)).filter(Boolean)])];
          } catch {}
        }
        urls = urls.slice(0, 16);
        libCoverCache.set(lib.id, { at: Date.now(), urls });
        if (urls.length) cache.put('cover:' + lib.id, 'cover', urls, COVER_TTL);
        return urls;
      } catch {
        if (!hit) libCoverCache.set(lib.id, { at: Date.now(), urls: [] });
        return (hit && hit.urls) || [];
      } finally { libCoverInflight.delete(lib.id); }
    })();
    libCoverInflight.set(lib.id, job);
    return job;
  }
  function registerSeries(lib, item) {
    const link = String(item.link || item.id);
    const widgetId = item._widgetId || lib.widgetId;
    const platform = item._platform || lib.platform;
    const id = E.seriesId(widgetId, link);
    const poster = E.posterOf(item);
    const fp = [item.title || item.name || '', poster].join('|');
    if (registeredSeries.get(id) !== fp) {
      registeredSeries.set(id, fp);
      store.putItem({
        id, kind: 'series', widgetId, platform, link,
        title: item.title || item.name,
        meta: { poster, backdrop: E.backdropOf(item), item },
      });
    }
    return { id, widgetId, platform, link, libraryId: lib.id };
  }
  async function loadDetail(rec) {
    const d = await cache.fetch('detail:' + rec.id, 'detail', DETAIL_TTL, async () => {
      const detail = await runtime.invoke(rec.widgetId, 'loadDetail', rec.link, { timeoutMs: 60000 });
      return detail && typeof detail === 'object' ? detail : {};
    });
    // 注册分集条目，进度/收藏/续播靠它。指纹未变跳过：此前每次详情请求都把
    // 全部集数逐条写库（500 集=500 次 fsync），热缓存详情仍要数秒，这是主因。
    const eps = d.episodeItems || [];
    const fp = eps.length + ':' + crypto.createHash('sha1')
      .update(eps.map(ep => String(ep.link || ep.id || '')).join('|')).digest('hex');
    if (registeredDetails.get(rec.id) !== fp) {
      registeredDetails.set(rec.id, fp);
      const ctx0 = ctxFor(null);
      store.putItems(eps.map((ep, i) => {
        const item = E.episodeItem(rec, d, ep, i, ctx0);
        return {
          id: item._ep.id, kind: 'episode', widgetId: rec.widgetId, platform: rec.platform,
          link: rec.link, parentId: rec.id, epIndex: i, epNumber: item._ep.epNumber,
          epLink: item._ep.epLink, title: item.Name,
          meta: { poster: E.posterOf(ep) || E.posterOf(d), seriesTitle: d.title },
        };
      }));
    }
    return d;
  }
  // 播放解析缓存：红果 loadResource 要现算 CENC 分片计划（实测 PlaybackInfo
  // 5–7 秒），同一集短时间重复 PlaybackInfo/stream 重解析纯浪费。缓存 10 分钟
  // （与 streamSources 有效期一致），并发合并；上游签名过期时解密拉取失败会
  // 主动失效重解析一次。
  const streamCache = new Map(); // epKey -> {at, streams} / {promise}
  // 媒体元数据（宽高/码率/容器）落盘：预加载完成的集切过去时 PlaybackInfo
  // 直接用它拼源（带 Size/Bitrate），播放器不用再探流，重启也不丢。
  const mediaMetaFile = path.join(dataDir, 'media-meta.json');
  const mediaMeta = new Map();
  try {
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(mediaMetaFile, 'utf8')))) {
      mediaMeta.set(k, v);
    }
  } catch {}
  function rememberMediaMeta(itemId, stream) {
    if (!itemId || !stream) return;
    const meta = { width: stream.width, height: stream.height,
      bitrate: stream.bitrate, container: stream.container };
    if (!meta.width && !meta.bitrate && !meta.container) return;
    mediaMeta.set(itemId, meta);
    while (mediaMeta.size > 500) mediaMeta.delete(mediaMeta.keys().next().value);
    try { fs.writeFileSync(mediaMetaFile, JSON.stringify(Object.fromEntries(mediaMeta))); } catch {}
  }
  const STREAM_CACHE_TTL = 10 * 60000;
  async function loadStreams(rec, epRec, force = false) {
    const cacheKey = (epRec && epRec.id) || (rec.id + ':' + ((epRec && epRec.epNumber) || 1));
    const hit = streamCache.get(cacheKey);
    if (!force && hit) {
      if (hit.promise) return hit.promise;
      if (Date.now() - hit.at < STREAM_CACHE_TTL) return hit.streams;
    }
    const promise = loadStreamsUncached(rec, epRec).then(streams => {
      if (epRec && epRec.id && streams[0]) rememberMediaMeta(epRec.id, streams[0]);
      streamCache.set(cacheKey, { at: Date.now(), streams });
      if (streamCache.size > 200) streamCache.delete(streamCache.keys().next().value);
      return streams;
    }, err => { streamCache.delete(cacheKey); throw err; });
    streamCache.set(cacheKey, { promise });
    return promise;
  }
  async function loadStreamsUncached(rec, epRec) {
    let epLink = rec.link, epNumber = 1;
    if (epRec) { epLink = epRec.epLink || rec.link; epNumber = epRec.epNumber || 1; }
    let result;
    try {
      result = await runtime.invoke(rec.widgetId, 'loadResource',
        { link: epLink, id: epLink, episode: epNumber, episodeNumber: epNumber }, { timeoutMs: 60000 });
    } catch (e) {
      result = await runtime.invoke(rec.widgetId, 'loadResource', epLink, { timeoutMs: 60000 });
    }
    const arr = Array.isArray(result) ? result : (result && result.url ? [result] : []);
    // 按真实清晰度降序（解析 m3u8 实际宽高并纠正线路名标注），最高档排第一供客户端默认选中
    const streams = sortStreams(arr.filter(s => s && s.url).map(s => {
      const url = String(s.url);
      const dataMatch = /^(?:async:)?data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
      if (dataMatch) {
        const body = dataMatch[2]
          ? Buffer.from(dataMatch[3], 'base64')
          : Buffer.from(decodeURIComponent(dataMatch[3]), 'utf8');
        const stream = { name: s.name || '线路', url, headers: {}, dataBody: body,
          dataContentType: dataMatch[1] || 'application/vnd.apple.mpegurl' };
        // SAMPLE-AES fMP4（红果）：SenPlayer 等不认，服务端解密成明文 MP4 下发
        const cenc = parseSampleAesPlaylist(body.toString('utf8'));
        if (cenc) { stream.cenc = cenc; stream.container = 'mp4'; }
        return stream;
      }
      return { name: s.name || '线路', url,
        headers: { ...(s.customHeaders || {}), ...(s.headers || {}) } };
    }));
    if (streams[0]) {
      rememberContainer(rec.widgetId,
        streams[0].container || (/\.m3u8(\?|$)/i.test(streams[0].url) ? 'm3u8' : 'mp4'));
    }
    return streams;
  }
  // 解密媒体缓存：整集明文 MP4 落盘（单集约 10MB），Range 播放/拖动靠它；
  // 上限 1GB LRU、24 小时过期，写时清理。
  const mediaCacheDir = path.join(dataDir, 'media-cache');
  function pruneMediaCache() {
    try {
      const files = fs.readdirSync(mediaCacheDir)
        .map(f => { const p = path.join(mediaCacheDir, f); const st = fs.statSync(p); return { p, size: st.size, mtime: st.mtimeMs }; })
        .sort((a, b) => a.mtime - b.mtime);
      let total = files.reduce((a, f) => a + f.size, 0);
      for (const f of files) {
        if (Date.now() - f.mtime > 24 * 3600000 || total > 1024 * 1024 * 1024) {
          fs.rmSync(f.p, { force: true });
          total -= f.size;
        }
      }
    } catch {}
  }
  // 并行 Range 下载整集（CDN 单连接慢时 4 路并发明显快）；不支持 Range 回退单拉
  async function downloadParallel(url, headers) {
    const probe = await fetch(url, { headers: { ...headers, range: 'bytes=0-0' },
      signal: AbortSignal.timeout(30000) });
    const cr = probe.headers.get('content-range') || '';
    const total = Number((/\/(\d+)$/.exec(cr) || [])[1] || 0);
    if (probe.status !== 206 || !total || total < 4 * 1024 * 1024) {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(120000) });
      if (!r.ok) throw new Error('upstream ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    }
    await probe.arrayBuffer().catch(() => {});
    const buf = Buffer.alloc(total);
    const parts = 4;
    const chunk = Math.ceil(total / parts);
    await Promise.all(Array.from({ length: parts }, async (_, i) => {
      const start = i * chunk, end = Math.min(total - 1, start + chunk - 1);
      if (start > end) return;
      const r = await fetch(url, { headers: { ...headers, range: `bytes=${start}-${end}` },
        signal: AbortSignal.timeout(120000) });
      if (r.status !== 206) throw new Error('upstream range ' + r.status);
      Buffer.from(await r.arrayBuffer()).copy(buf, start);
    }));
    return buf;
  }
  function mediaFileOf(itemId) {
    return path.join(mediaCacheDir,
      crypto.createHash('sha1').update(itemId).digest('hex') + '.mp4');
  }
  function cachedMediaFile(itemId) {
    const file = mediaFileOf(itemId);
    try {
      const st = fs.statSync(file);
      if (st.size > 0 && Date.now() - st.mtimeMs < 24 * 3600000) return file;
    } catch {}
    return null;
  }
  // 流式解密任务：边下载边解密边落盘，stream 首字节不用等整集下完
  // （整集下载+解密 1.7–2.3s 是起播等待的大头之一）。moov 在文件头，
  // 头部到齐即可解析解密计划，样本下载完整即解密并刷盘，响应端跟随
  // 已刷盘字节数下发。签名过期失败时失效解析缓存重解析一次。
  const mediaJobs = new Map(); // file -> job
  function startMediaJob(itemId, source, rec, epRec, opts = {}) {
    const file = mediaFileOf(itemId);
    const existing = mediaJobs.get(file);
    if (existing) {
      // 前台请求接上后台预加载任务：转前台不限速，否则用户切到这一集
      // 还按后台限速下载，缓冲跟不上（预加载没效果的主因之一）。
      if (!opts.background) existing.background = false;
      return existing;
    }
    const job = {
      file, tmp: file + '.tmp-' + process.pid, total: 0, flushed: 0,
      done: false, error: null, waiters: [], background: !!opts.background,
      notify() { const w = this.waiters.splice(0); for (const fn of w) fn(); },
      waitChange(ms = 30000) {
        return new Promise(r => { const t = setTimeout(r, ms); this.waiters.push(() => { clearTimeout(t); r(); }); });
      },
    };
    job.promise = (async () => {
      let lastErr;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await streamDecryptToFile(job, source);
          fs.renameSync(job.tmp, file);
          pruneMediaCache();
          job.done = true; job.notify();
          return file;
        } catch (e) {
          lastErr = e;
          try { fs.rmSync(job.tmp, { force: true }); } catch {}
          job.flushed = 0; job.total = 0;
          if (attempt === 0 && rec && !job.served) {
            const streams = await loadStreams(rec, epRec, true).catch(() => []);
            const fresh = streams.find(x => x.cenc);
            if (fresh) { source = fresh; continue; }
          }
          job.error = lastErr; job.done = true; job.notify();
          throw lastErr;
        }
      }
      throw lastErr;
    })();
    job.promise.catch(() => {});
    mediaJobs.set(file, job);
    job.promise.finally(() => { if (mediaJobs.get(file) === job) mediaJobs.delete(file); });
    return job;
  }

  // 媒体下载分片并行：红果 CDN 单连接常只有几百 KB/s（2026-12-27 实测
  // 7.5MB 一集预加载 32.6s），4 路 Range 并行按序交付给解密流水线。
  // 上游不支持 Range（回 200）时退回单连接流式。
  async function* mediaChunks(job, source) {
    const CHUNK = 1024 * 1024, WORKERS = 4;
    const headers = { ...(source.headers || {}) };
    const first = await fetch(source.cenc.mediaUrl, {
      headers: { ...headers, range: 'bytes=0-' + (CHUNK - 1) },
      signal: AbortSignal.timeout(180000) });
    if (first.status === 200) {
      if (!first.body) throw new Error('upstream no body');
      job.total = Number(first.headers.get('content-length') || 0);
      yield* first.body;
      return;
    }
    if (first.status !== 206) throw new Error('upstream ' + first.status);
    const m = /bytes 0-(\d+)\/(\d+)/.exec(first.headers.get('content-range') || '');
    if (!m) throw new Error('upstream bad content-range');
    job.total = Number(m[2]);
    const n = Math.ceil(job.total / CHUNK);
    const fetchRange = async (i) => {
      const start = i * CHUNK, end = Math.min(job.total, start + CHUNK) - 1;
      const r = await fetch(source.cenc.mediaUrl, {
        headers: { ...headers, range: 'bytes=' + start + '-' + end },
        signal: AbortSignal.timeout(180000) });
      if (r.status !== 206) throw new Error('upstream range ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    };
    const pending = new Map();
    pending.set(0, first.arrayBuffer().then(b => Buffer.from(b)));
    let launched = 1;
    for (let i = 0; i < n; i++) {
      while (launched < n && launched < i + WORKERS) {
        pending.set(launched, fetchRange(launched));
        launched++;
      }
      const buf = await pending.get(i);
      pending.delete(i);
      yield buf;
    }
  }
  async function streamDecryptToFile(job, source) {
    const cenc = source.cenc;
    fs.mkdirSync(mediaCacheDir, { recursive: true });
    const out = fs.createWriteStream(job.tmp);
    let pending = Buffer.alloc(0); // 已下载未刷盘（起点 = job.flushed）
    let plan = null;
    let sampleIdx = 0;
    const flush = (upto) => {
      const n = upto - job.flushed;
      if (n <= 0) return;
      out.write(pending.subarray(0, n));
      pending = pending.subarray(n);
      job.flushed = upto;
      job.notify();
    };
    const paceStart = Date.now();
    let paceBytes = 0;
    try {
      for await (const chunk of mediaChunks(job, source)) {
        // 后台预加载限速让路：当前集在播时 8MB/s，空闲 16MB/s，
        // 一集 13–27MB 几秒下完，不抢播放带宽（播放只需约 0.25MB/s）。
        if (job.background) {
          paceBytes += chunk.length;
          const cap = activeStreams > 0 ? PRELOAD_CAP_ACTIVE : PRELOAD_CAP_IDLE;
          const wait = paceBytes / cap * 1000 - (Date.now() - paceStart);
          if (wait > 0) await new Promise(r2 => setTimeout(r2, Math.min(wait, 2000)));
        }
        pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
        const downloaded = job.flushed + pending.length;
        if (!plan) {
          plan = parseCencPlan(pending, cenc.key); // moov 未齐返回 null
          if (plan) {
            for (const patch of plan.patches) {
              if (patch.off + 4 <= downloaded) patch.bytes.copy(pending, patch.off - job.flushed);
            }
          } else if (pending.length > 16 * 1024 * 1024) {
            throw new Error('cenc: moov too deep for streaming');
          }
        }
        if (plan) {
          while (sampleIdx < plan.samples.length &&
                 plan.samples[sampleIdx].off + plan.samples[sampleIdx].size <= downloaded) {
            decryptSample(pending, job.flushed, plan.samples[sampleIdx], cenc.key);
            sampleIdx++;
          }
          // 刷到第一个未解密完整样本之前，其余字节都是明文可直接发
          const safe = sampleIdx < plan.samples.length
            ? Math.min(downloaded, plan.samples[sampleIdx].off) : downloaded;
          flush(safe);
        }
      }
      if (!plan) throw new Error('cenc: no moov in stream');
      while (sampleIdx < plan.samples.length) {
        const sample = plan.samples[sampleIdx];
        if (sample.off + sample.size > job.flushed + pending.length) {
          throw new Error('cenc: truncated media');
        }
        decryptSample(pending, job.flushed, sample, cenc.key);
        sampleIdx++;
      }
      flush(job.flushed + pending.length);
      if (!job.total) job.total = job.flushed;
    } finally {
      await new Promise(res => out.end(res));
    }
  }
  async function decryptedMediaFile(itemId, source, rec, epRec, opts = {}) {
    const cached = cachedMediaFile(itemId);
    if (cached) return cached;
    return startMediaJob(itemId, source, rec, epRec, opts).promise;
  }
  // 用户切到正在后台预加载的集：任务转前台，解除限速全速下载。
  function promoteMediaJob(itemId) {
    const job = mediaJobs.get(mediaFileOf(itemId));
    if (job && !job.done) job.background = false;
    return !!job;
  }
  // 跟随流式解密下发：等请求起点字节刷盘后开始发，后续边刷边发。
  async function serveMediaJob(req, res, job) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    let start = 0, wantEnd = null;
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : 0;
      wantEnd = range[1] && range[2] ? Number(range[2]) : null;
    }
    // 等 total 已知且起点字节可用（或任务结束）
    while (!job.done && !(job.total && job.flushed > start)) await job.waitChange();
    if (job.error && job.flushed <= start) throw job.error;
    if (job.done && !job.error) return serveFileRange(req, res, job.file, 'video/mp4');
    const total = job.total || job.flushed;
    if (start >= total) {
      res.writeHead(416, { 'content-range': 'bytes */' + total });
      return res.end();
    }
    const end = wantEnd != null ? Math.min(wantEnd, total - 1) : total - 1;
    const headers = { 'content-type': 'video/mp4', 'content-length': end - start + 1,
      'accept-ranges': 'bytes', 'cache-control': 'no-store' };
    if (range) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + total;
    res.writeHead(range ? 206 : 200, headers);
    job.served = true;
    if (req.method === 'HEAD') return res.end();
    let pos = start;
    const fd = fs.openSync(job.tmp, 'r');
    try {
      while (pos <= end) {
        const avail = Math.min(job.flushed, end + 1);
        if (avail > pos) {
          const buf = Buffer.alloc(avail - pos);
          fs.readSync(fd, buf, 0, buf.length, pos);
          pos = avail;
          if (!res.write(buf)) await new Promise(r => res.once('drain', r));
          if (res.destroyed) return;
        } else if (job.done) {
          break;
        } else {
          await job.waitChange(10000);
        }
      }
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
    res.end();
  }
  // Range 按需解密：seek/小区间请求只下载对齐到样本边界的区间解密切片，
  // 不等整集下载。解密计划（moov）按集缓存，头部 Range 拉一次。
  const cencPlanCache = new Map(); // itemId -> {plan,total,at}
  async function getCencPlan(itemId, source) {
    const hit = cencPlanCache.get(itemId);
    if (hit && Date.now() - hit.at < 10 * 60000) return hit;
    for (const headBytes of [2 * 1024 * 1024, 8 * 1024 * 1024]) {
      const r = await fetch(source.cenc.mediaUrl, {
        headers: { ...(source.headers || {}), range: 'bytes=0-' + (headBytes - 1) },
        signal: AbortSignal.timeout(30000),
      });
      if (r.status !== 206) { await r.arrayBuffer().catch(() => {}); return null; }
      const total = Number(((r.headers.get('content-range') || '').split('/')[1]) || 0);
      const buf = Buffer.from(await r.arrayBuffer());
      const plan = parseCencPlan(buf, source.cenc.key);
      if (plan && total) {
        const entry = { plan, total, at: Date.now() };
        cencPlanCache.set(itemId, entry);
        if (cencPlanCache.size > 200) cencPlanCache.delete(cencPlanCache.keys().next().value);
        return entry;
      }
      if (total && headBytes >= total) return null;
    }
    return null;
  }
  function parseClientRange(req) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (!m || (!m[1] && !m[2])) return null;
    return { start: m[1] ? Number(m[1]) : null, end: m[2] ? Number(m[2]) : null,
      suffix: !m[1] && m[2] ? Number(m[2]) : null };
  }
  async function serveCencRange(req, res, itemId, source, range) {
    const entry = await getCencPlan(itemId, source);
    if (!entry) return false;
    const { plan, total } = entry;
    let start = range.suffix != null ? Math.max(0, total - range.suffix) : (range.start || 0);
    let end = range.end != null && range.suffix == null ? Math.min(range.end, total - 1) : total - 1;
    if (start > end || start >= total) {
      res.writeHead(416, { 'content-range': 'bytes */' + total });
      res.end();
      return true;
    }
    const { downloadStart, downloadEnd, samples } = planRange(plan, start, end);
    const r = await fetch(source.cenc.mediaUrl, {
      headers: { ...(source.headers || {}), range: `bytes=${downloadStart}-${downloadEnd}` },
      signal: AbortSignal.timeout(60000),
    });
    if (r.status !== 206) { await r.arrayBuffer().catch(() => {}); return false; }
    const buf = Buffer.from(await r.arrayBuffer());
    for (const patch of plan.patches) {
      if (patch.off >= downloadStart && patch.off + 4 <= downloadStart + buf.length) {
        patch.bytes.copy(buf, patch.off - downloadStart);
      }
    }
    for (const sample of samples) decryptSample(buf, downloadStart, sample, source.cenc.key);
    const body = buf.subarray(start - downloadStart, end - downloadStart + 1);
    res.writeHead(206, { 'content-type': 'video/mp4', 'content-length': body.length,
      'accept-ranges': 'bytes', 'cache-control': 'no-store',
      'content-range': 'bytes ' + start + '-' + end + '/' + total });
    if (req.method === 'HEAD') { res.end(); return true; }
    res.end(body);
    return true;
  }
  // 起播预取：冷 loadResource 实测 5–30s+（2026-12-26 SenPlayer PlaybackInfo
  // 30s 超时被客户端放弃）。详情/选集打开时后台预解析+预下载解密，用户点播放
  // 时命中缓存秒开。并发限 2，不和用户请求抢平台接口；同集去重。
  const prefetching = new Set();
  let prefetchActive = 0;
  const prefetchQueue = [];
  function prefetchPlayable(seriesRec, epRec, itemId, priority = false) {
    return; // 不预热：播放解析按需取（2026-12-27 用户定版）
    if (!seriesRec || !epRec || !itemId || prefetching.has(itemId)) return;
    if (cachedMediaFile(itemId)) return;
    // 预加载下一集进行中时，预热类预取直接让路（下轮预热再补）：此前
    // 全量预热 34 集预解析与预加载抢平台接口，预加载解析被拖到 60s+，
    // 用户切集时下一集还没好，预加载等于没效果。
    if (!priority && (preloadRunning || preloadQueue.length)) return;
    prefetching.add(itemId);
    const run = async () => {
      prefetchActive++;
      try {
        const streams = await loadStreams(seriesRec, epRec);
        const cencStream = streams.find(s => s.cenc);
        if (cencStream) await decryptedMediaFile(itemId, cencStream, seriesRec, epRec);
      } catch {} finally {
        prefetchActive--;
        prefetching.delete(itemId);
        const next = prefetchQueue.shift();
        if (next) next.run();
      }
    };
    // 用户路径预取（详情/选集/Resume）优先于全量预热排队，且可超额并发，
    // 否则预热的 34 个任务排在前面，用户点的剧等不到预取完成。
    if (prefetchActive < 2 || (priority && prefetchActive < 3)) run();
    else if (priority) prefetchQueue.unshift({ run, priority });
    else prefetchQueue.push({ run, priority });
  }
  // 下一集预加载：当前集开始播放即后台预解析+预下载下一集（只 1 集），
  // 连播切集秒开。并发 1 路、下载限速让路当前播放（见 streamDecryptToFile
  // 的 job.background）；面板可开关，配置落盘。红果预下载解密明文，
  // 302 平台预解析缓存，HLS 预拉播放列表+首分片字节。
  const preloadState = {
    enabled: store.configGet('preloadNext', { enabled: true }).enabled !== false,
    triggered: 0, hits: 0, active: null, last: [],
  };
  const preloadedIds = new Set(); // 已预加载完成、等用户切过去的集（命中计数）
  const preloadQueued = new Set();
  const preloadQueue = [];
  let preloadRunning = false;
  const preloadTriggerAt = new Map(); // itemId -> 上次触发时间（同集防重复触发）
  function recordPreload(entry) {
    preloadState.last.unshift({ at: Date.now(), ...entry });
    preloadState.last = preloadState.last.slice(0, 10);
  }
  function preloadNextEpisode(itemId) {
    if (!preloadState.enabled || !itemId) return;
    const now = Date.now();
    if (now - (preloadTriggerAt.get(itemId) || 0) < 10 * 60000) return;
    preloadTriggerAt.set(itemId, now);
    if (preloadTriggerAt.size > 200) preloadTriggerAt.delete(preloadTriggerAt.keys().next().value);
    const task = { itemId, cancelled: false };
    // 用户跳集：排队中的旧预加载作废，只留最新一次触发的下一集
    for (const t of preloadQueue) t.cancelled = true;
    preloadQueue.length = 0;
    preloadQueue.push(task);
    pumpPreload();
  }
  async function pumpPreload() {
    if (preloadRunning) return;
    const task = preloadQueue.shift();
    if (!task) return;
    preloadRunning = true;
    try { if (!task.cancelled) await runPreloadNext(task.itemId); }
    catch {} finally {
      preloadRunning = false;
      pumpPreload();
    }
  }
  async function runPreloadNext(itemId) {
    // 清掉排队中的预热类预取，解析通道全让给下一集
    for (let i = prefetchQueue.length - 1; i >= 0; i--) {
      if (!prefetchQueue[i].priority) prefetchQueue.splice(i, 1);
    }
    const rec = store.getItem(itemId);
    if (!rec) return;
    let seriesRec, curIndex;
    if (rec.kind === 'episode') {
      seriesRec = store.getItem(rec.parentId);
      curIndex = rec.epIndex ?? 0;
    } else {
      seriesRec = rec; curIndex = 0; // 播的是剧条目本身（首集），下一集是第 2 集
    }
    if (!seriesRec) return;
    const detail = await loadDetail(seriesRec).catch(() => null);
    const eps = (detail && detail.episodeItems) || [];
    // 流水线预加载往后 2 集：单集解析要 6-14 秒（模块串行多请求），
    // 只备 1 集时用户连跳/快进切集仍要等解析；下载只要约 0.5 秒，
    // 多备一集成本低（2026-12-27 用户报预加载慢后定）。
    for (let ahead = 1; ahead <= 2; ahead++) {
      const nextEp = eps[curIndex + ahead]; // episodeItems 平铺含各季，季末自然跨季首集
      if (!nextEp) return;
      await preloadOneEpisode(seriesRec, detail, nextEp, curIndex, ahead);
    }
  }
  async function preloadOneEpisode(seriesRec, detail, nextEp, curIndex, ahead) {
    const epItem = E.episodeItem(seriesRec, detail, nextEp, curIndex + ahead, ctxFor(null));
    const nextId = epItem._ep.id;
    const epRec = { id: nextId, epLink: epItem._ep.epLink, epNumber: epItem._ep.epNumber };
    const label = {
      seriesTitle: seriesRec.title || detail.title || '',
      platform: seriesRec.platform || '',
      fromEp: curIndex + 1, toEp: curIndex + ahead + 1,
      season: epItem._ep.season || 1,
    };
    if (preloadQueued.has(nextId) || prefetching.has(nextId)) return;
    if (cachedMediaFile(nextId)) {
      preloadedIds.add(nextId);
      recordPreload({ ...label, status: '已缓存' });
      return;
    }
    preloadQueued.add(nextId);
    preloadState.triggered++;
    preloadState.active = { ...label, at: Date.now() };
    const t0 = Date.now();
    try {
      const streams = await loadStreams(seriesRec, epRec);
      const resolveMs = Date.now() - t0;
      const cencStream = streams.find(s => s.cenc);
      if (cencStream) {
        await decryptedMediaFile(nextId, cencStream, seriesRec, epRec, { background: true });
      } else {
        // HLS：预拉播放列表并缓存首分片字节；302 直链：解析结果已进缓存即完成
        const s0 = streams[0];
        if (s0) await preloadHlsHead(nextId, s0).catch(() => {});
      }
      preloadedIds.add(nextId);
      recordPreload({ ...label, status: '完成', ms: Date.now() - t0, resolveMs });
    } catch (e) {
      recordPreload({ ...label, status: '失败', ms: Date.now() - t0 });
    } finally {
      preloadQueued.delete(nextId);
      preloadState.active = null;
    }
  }
  async function preloadHlsHead(itemId, source) {
    let text = null, baseUrl = source.url;
    if (source.dataBody && /mpegurl/i.test(source.dataContentType || '')) {
      text = source.dataBody.toString('utf8');
    } else if (/\.m3u8(\?|$)/i.test(source.url)) {
      const r = await fetch(source.url, { headers: source.headers || {},
        signal: AbortSignal.timeout(30000) });
      if (!r.ok) return;
      text = await r.text();
    }
    if (!text || !text.includes('#EXTM3U')) return;
    const sourceId = itemId + '-src-0';
    rewritePlaylist(text, { itemId, sourceId, token: null, baseUrl, headers: source.headers || {} });
    // 首个媒体分片预拉字节进 segmentStore，正式播放改写同列表时命中
    for (const [key, seg] of segmentStore) {
      if (!key.startsWith(sourceId + '-seg-') || seg.body || !seg.url) continue;
      if (/\.m3u8(\?|$)/i.test(seg.url)) continue;
      const r = await fetch(seg.url, { headers: seg.headers || {},
        signal: AbortSignal.timeout(30000) });
      if (r.ok) seg.body = Buffer.from(await r.arrayBuffer());
      break;
    }
  }
  function notePreloadHit(itemId) {
    if (preloadedIds.delete(itemId)) preloadState.hits++;
  }
  // 各平台容器形态记忆：PlaybackInfo 冷解析零等待返回合成源时用对容器。
  // 落盘持久化：重启后首播也不用等解析确认容器（红果 mp4/火龙 m3u8）。
  const containerFile = path.join(dataDir, 'container-map.json');
  const containerByWidget = new Map();
  try {
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(containerFile, 'utf8')))) {
      containerByWidget.set(k, v);
    }
  } catch {}
  function rememberContainer(widgetId, container) {
    if (containerByWidget.get(widgetId) === container) return;
    containerByWidget.set(widgetId, container);
    try { fs.writeFileSync(containerFile, JSON.stringify(Object.fromEntries(containerByWidget))); } catch {}
  }
  // stream 下发限速让路：客户端整集下载与 API 请求挤同一条 frp 隧道
  // （tcpMux 单 TCP），不限速时列表/PlaybackInfo 全堵在视频后面，
  // 切集要等十几秒。播放码率约 56KB/s，1.5MB/s 是 25 倍余量。
  const STREAM_PACE_BPS = 1536 * 1024;
  function paceStream() {
    let sent = 0; const t0 = Date.now();
    return new Transform({
      transform(chunk, enc, cb) {
        sent += chunk.length;
        const wait = sent / STREAM_PACE_BPS * 1000 - (Date.now() - t0);
        if (wait > 0) setTimeout(() => cb(null, chunk), Math.min(wait, 1000));
        else cb(null, chunk);
      },
    });
  }
  function serveFileRange(req, res, file, contentType) {
    const size = fs.statSync(file).size;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    let start = 0, end = size - 1, status = 200;
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start > end || start >= size) {
        res.writeHead(416, { 'content-range': 'bytes */' + size });
        return res.end();
      }
      status = 206;
      // 分段回 Range 逼播放器续拉，API 请求能插队，不被整集下载
      // 堵在隧道里。首段（start=0）只回 200KB 够起播，后续每段 2MB。
      // Content-Range 带总长，播放器知道没完。
      const cap = start === 0 ? 200 * 1024 : 2 * 1024 * 1024;
      end = Math.min(end, start + cap - 1);
    }
    const st = fs.statSync(file);
    const etag = '"' + size + '-' + Math.floor(st.mtimeMs) + '"';
    if (!range && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': 'private, max-age=86400' });
      return res.end();
    }
    const headers = { 'content-type': contentType, 'content-length': end - start + 1,
      'accept-ranges': 'bytes', etag,
      // 同一集明文内容不变，允许客户端缓存探流结果，切集少重复拉
      'cache-control': 'private, max-age=86400' };
    if (status === 206) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + size;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end, highWaterMark: 256 * 1024 }).pipe(res);
  }
  async function aggregateSearch(keyword) {
    const merged = await cache.fetch('search:' + keyword.trim().toLowerCase(), 'search', SEARCH_TTL,
      () => aggregateSearchUncached(keyword),
      { shouldCache: v => v && v.complete !== false }).then(v => (Array.isArray(v) ? v : v.items));
    return merged.map(({ item, platform, widgetId }) => {
      const lib = { widgetId, platform, id: undefined };
      const rec = registerSeries(lib, item);
      return { item, rec };
    }).filter(x => x.rec.widgetId);
  }
  async function aggregateSearchUncached(keyword) {
    const widgets = [...new Map(enabledLibraries().map(l => [l.widgetId, l])).values()];
    const perPlatform = await Promise.all(widgets.map(async lib => {
      const meta = runtime.get(lib.widgetId);
      const fn = meta && meta.meta.search && meta.meta.search.functionName;
      if (!fn) return { platform: lib.platform, widgetId: lib.widgetId, items: [] };
      try {
        // 单平台 8s 截止：聚合搜索此前等最慢平台（冷搜实测 4.1s），
        // 超时平台本轮缺席但结果不落缓存，下次重试补齐。
        const r = await Promise.race([
          runtime.invoke(lib.widgetId, fn, { keyword, page: 1 }, { timeoutMs: 30000 }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('search-timeout')), 8000)),
        ]);
        return { platform: lib.platform, widgetId: lib.widgetId, items: Array.isArray(r) ? r : [], ok: true };
      } catch { return { platform: lib.platform, widgetId: lib.widgetId, items: [], ok: false }; }
    }));
    const merged = searchLib.mergeSearchResults(keyword, perPlatform);
    // 只缓存可序列化结果，条目注册在命中后重做（保证 items 表始终有记录）
    const items = merged.map(it => {
      const src = perPlatform.find(p => p.platform === it.platform) || perPlatform[0];
      return { item: it, platform: it.platform, widgetId: it.widgetId || (src && src.widgetId) };
    }).filter(x => x.widgetId);
    return { items, complete: perPlatform.every(p => p.ok !== false) };
  }

  // 反代（frp/nginx HTTPS）后拼绝对 URL 要尊重 X-Forwarded-Proto/Host，
  // 否则 PlaybackInfo 的 DirectStreamUrl 是 http://，播放器要多跟一次跳转。
  // 转发头可被直连客户端伪造，只在显式开启 TRUST_PROXY 时信任（部署在
  // 可信反代后才开）；默认关，局域网直连行为不变。proto/host 都做白名单校验，
  // 防 Host 头注入污染返回的 URL。
  const trustProxy = opts.trustProxy ?? /^(1|true|yes)$/i.test(process.env.TRUST_PROXY || '');
  const validHost = h => typeof h === 'string' &&
    (/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:\d{1,5})?$/.test(h) ||
     /^\[[0-9a-fA-F:]+\](:\d{1,5})?$/.test(h));
  const firstHeader = v => (Array.isArray(v) ? v[0] : String(v || '')).split(',')[0].trim();
  function ctxFor(req, userId, token) {
    let proto = 'http';
    let host = req && req.headers.host;
    if (req && trustProxy) {
      const fwdProto = firstHeader(req.headers['x-forwarded-proto']).toLowerCase();
      if (fwdProto === 'http' || fwdProto === 'https') proto = fwdProto;
      const fwdHost = firstHeader(req.headers['x-forwarded-host']);
      if (validHost(fwdHost)) host = fwdHost;
    }
    if (!validHost(host)) host = '127.0.0.1';
    const ctx = { serverId, serverUrl: proto + '://' + host, proto, store, userId, token,
      containerFor: widgetId => containerByWidget.get(widgetId) };
    // userdata 整表懒加载：图片等不需要的请求不白查库
    let map = null;
    Object.defineProperty(ctx, 'userDataMap', {
      get() {
        if (!userId) return null;
        if (!map) map = new Map(store.listUserData(userId).map(r => [r.itemId, r.data]));
        return map;
      },
    });
    return ctx;
  }

  // ---------- HTTP 基础 ----------
  const loginFailures = new Map();
  function send(res, code, body, headers = {}) {
    if (body === null || body === undefined) { res.writeHead(code, headers); return res.end(); }
    let data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    const outHeaders = { 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json; charset=utf-8', ...headers };
    // 大 JSON（选集列表可达数百 KB）gzip 后经 frp 传输快一个数量级
    const accept = String((res.req && res.req.headers['accept-encoding']) || '');
    if (typeof data === 'string' && data.length > 1024 &&
        /json|html|text/.test(outHeaders['content-type'])) {
      if (data.length > 8192 && /\bbr\b/.test(accept)) {
        data = zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
        outHeaders['content-encoding'] = 'br';
        outHeaders.vary = 'accept-encoding';
      } else if (/\bgzip\b/.test(accept)) {
        data = zlib.gzipSync(data, { level: 6 });
        outHeaders['content-encoding'] = 'gzip';
        outHeaders.vary = 'accept-encoding';
      }
    }
    outHeaders['content-length'] = Buffer.byteLength(data);
    res.writeHead(code, outHeaders);
    res.end(data);
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []; let size = 0;
      req.on('data', c => { size += c.length; if (size > 2 * 1024 * 1024) reject(new Error('body too large')); else chunks.push(c); });
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text) return resolve({});
        try { resolve(JSON.parse(text)); }
        catch { resolve(Object.fromEntries(new URLSearchParams(text))); }
      });
      req.on('error', reject);
    });
  }
  function tokenOf(req, url) {
    const auth = String(req.headers.authorization || '');
    const m = /Token="([^"]+)"/.exec(auth) || /Bearer\s+(.+)/i.exec(auth);
    return req.headers['x-emby-token'] || (m && m[1]) || url.searchParams.get('api_key') || '';
  }
  function panelAuthed(req) {
    if (!panelPassword) return false;
    const cookie = String(req.headers.cookie || '');
    const m = /sdf_panel=([^;]+)/.exec(cookie);
    if (!m) return false;
    const expect = crypto.createHmac('sha256', secret).update('panel').digest('hex');
    return crypto.timingSafeEqual(Buffer.from(m[1].padEnd(expect.length).slice(0, expect.length)), Buffer.from(expect)) && m[1].length === expect.length;
  }
  function userObject(u) {
    return {
      Name: u.username, ServerId: serverId, Id: u.id, HasPassword: true,
      Policy: { IsAdministrator: false, IsHidden: false, EnableMediaPlayback: true, EnableContentDownloading: false },
      Configuration: { PlayDefaultAudioTrack: true, SubtitleMode: 'Default' },
    };
  }
  function viewItem(lib, ctx) {
    refreshLibCover(lib).catch(() => {}); // 后台刷新封面，不阻塞库列表
    return {
      Name: lib.name, ServerId: serverId, Id: lib.id, Type: 'CollectionFolder',
      MediaType: 'Video', IsFolder: true, CollectionType: 'tvshows',
      ImageTags: { Primary: libCoverTag(lib) },
      UserData: E.userDataOf(store, ctx.userId, lib.id),
    };
  }
  // 占位封面 PNG（Emby 客户端不支持 SVG 展示，生成图一律 PNG/JPEG）
  async function sendPlaceholder(req, res, title, subtitle) {
    const img = await imageStore.get('placeholder|' + title + '|' + (subtitle || ''), async () => ({
      buf: await placeholderPng(title, subtitle), ct: 'image/png',
    }));
    return sendImage(req, res, img);
  }

  // 抓远程图片（SSRF 防护）；失败返回 null。
  // content-type 不可信：围观 CDN 返回 application/octet-stream，按文件魔数嗅探为准。
  async function fetchImage(url, maxBytes = 6 * 1024 * 1024) {
    let u;
    try { u = new URL(url); } catch { return null; }
    if (!/^https?:$/.test(u.protocol)) return null;
    const host = u.hostname.toLowerCase();
    const isPrivate = h => h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') ||
      /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h === '::1';
    if (isPrivate(host)) return null;
    if (!net.isIP(host)) {
      try {
        const addrs = await dns.lookup(host, { all: true });
        if (addrs.some(a => isPrivate(a.address))) return null;
      } catch { return null; }
    }
    try {
      const r = await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(6000), redirect: 'follow' });
      if (!r.ok) return null;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > maxBytes) return null;
      const ct = sniffImageType(buf) || ((r.headers.get('content-type') || '').startsWith('image/')
        ? r.headers.get('content-type') : '');
      if (!ct) return null;
      return { buf, ct };
    } catch { return null; }
  }

  // 海报缩略图：按宽度档位落盘缓存+请求合并+并发限流（见 images.js）。
  // 首页慢的主因是体积：原图平均 65KB、库封面 930KB，一屏几十张走
  // Tailscale 中继就是十几 MB。统一转 JPEG 压到几十 KB，客户端长缓存。
  async function posterImage(url, width) {
    // 海报档位封顶 640：列表/详情小图用不上更大，体积经 TS 中继是真金白银
    const bucket = Math.min(640, bucketWidth(width, 480));
    return imageStore.get('poster|' + bucket + '|' + url, async () => {
      const img = await fetchImage(url);
      if (!img) return null;
      try {
        const normalized = await normalizePoster(img.buf); // HEIC -> JPEG
        const sharp = require('sharp');
        const meta = await sharp(normalized).metadata();
        // 小图原样发省 CPU；大图/非 JPEG 一律缩到档位重编码
        if (img.ct === 'image/jpeg' && normalized === img.buf &&
            meta.width && meta.width <= bucket && img.buf.length <= 40 * 1024) {
          return { buf: img.buf, ct: 'image/jpeg' };
        }
        const buf = await sharp(normalized)
          .resize({ width: Math.min(bucket, meta.width || bucket), withoutEnlargement: true })
          .jpeg({ quality: 68 }).toBuffer();
        return { buf, ct: 'image/jpeg' };
      } catch {
        return img.ct === 'image/heic' ? null : { buf: img.buf, ct: img.ct };
      }
    });
  }
  async function proxyImage(req, res, url, { width = 480 } = {}) {
    const img = await posterImage(url, width);
    if (!img) return false;
    return sendImage(req, res, img);
  }
  // 后台预热海报（首页列表返回后先抓前排，客户端请求时命中合并/缓存）
  function prewarmPosters(urls, width = 540) {
    return; // 不预热：海报按需取
    const list = [...new Set((urls || []).filter(Boolean))].slice(0, 24); // 首页每行 Limit=20，预热 24 足够
    if (!list.length) return;
    setImmediate(() => {
      for (const url of list) posterImage(url, width).catch(() => {});
    });
  }

  // 书架库封面：候选海报 URL（不足五张用同平台其他库补位）
  async function libCoverUrls(lib) {
    let urls = coverUrlsOf(lib);
    if (urls.length < 5) {
      urls = await Promise.race([
        refreshLibCover(lib),
        new Promise(r => setTimeout(() => r(urls), 8000)),
      ]).catch(() => urls);
    }
    if (urls.length < 5) {
      const others = candidateLibraries().filter(l => l.id !== lib.id && l.platform === lib.platform);
      for (const other of others) {
        let otherUrls = coverUrlsOf(other);
        if (!otherUrls.length) {
          otherUrls = await Promise.race([
            refreshLibCover(other),
            new Promise(r => setTimeout(() => r([]), 8000)),
          ]).catch(() => []);
        }
        urls = [...new Set([...urls, ...otherUrls])];
        if (urls.length >= 8) break;
      }
    }
    return urls.slice(0, 16);
  }
  // 分批抓海报，凑够五张就停（此前 16 张全抓，冷封面白等一倍）
  async function fetchShelfPosters(urls) {
    const posters = [];
    for (let i = 0; i < urls.length && posters.length < 5; i += 6) {
      const batch = await Promise.all(
        urls.slice(i, i + 6).map(url => fetchImage(url, 2 * 1024 * 1024).catch(() => null)));
      for (const img of batch) if (img && posters.length < 5) posters.push(img.buf);
    }
    return posters;
  }
  // 库封面成品图：按档位落盘。客户端版 JPEG（此前无视 maxWidth 恒发
  // 1920 PNG，平均 930KB/张×17 库=15.8MB，首页图片慢的主因）；
  // 面板缩略图保留 PNG 小图。
  async function libCoverImage(lib, width, format = 'jpeg') {
    const bucket = Math.min(640, bucketWidth(width, 800)); // 800 请求发 640，书架字仍清晰，体积省三成
    const urls = await libCoverUrls(lib);
    const key = 'shelf|' + format + '|' + bucket + '|' + lib.id + '|' +
      bookshelfTag(lib.name, lib.platform, urls, lib.nameEn || '');
    return imageStore.get(key, async () => {
      const posters = await fetchShelfPosters(urls);
      const png = await shelfPng(lib.name, lib.platform, posters, { width: bucket, nameEn: lib.nameEn || '' });
      if (format === 'png') return { buf: png, ct: 'image/png' };
      const buf = await require('sharp')(png).jpeg({ quality: 80 }).toBuffer();
      return { buf, ct: 'image/jpeg' };
    });
  }
  function prewarmLibCovers(libs) {
    return; // 不预热：库封面按需生成
    setImmediate(() => {
      for (const lib of libs || []) libCoverImage(lib, 800).catch(() => {});
    });
  }

  async function proxyStream(req, res, source, playCtx) {
    const headers = { ...source.headers };
    const isPlaylist = /\.m3u8(?:\?|#|$)/i.test(source.url);
    if (req.headers.range && !isPlaylist) headers.range = req.headers.range;
    const r = await fetch(source.url, { headers, signal: AbortSignal.timeout(30000) });
    const ct = r.headers.get('content-type') || '';
    if (r.ok && playCtx && (isPlaylist || /mpegurl/i.test(ct))) {
      const text = await r.text();
      if (text.includes('#EXTM3U')) {
        const body = Buffer.from(rewritePlaylist(text, { ...playCtx, baseUrl: source.url, headers: source.headers }), 'utf8');
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl',
          'content-length': body.length, 'cache-control': 'no-store' });
        return res.end(body);
      }
      return sendBodyWithRange(req, res, Buffer.from(text, 'utf8'), ct || 'application/octet-stream');
    }
    const out = {};
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      if (r.headers.get(h)) out[h] = r.headers.get(h);
    }
    res.writeHead(r.status, out);
    if (!r.body) return res.end();
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) await new Promise(rs => res.once('drain', rs));
    }
    res.end();
  }

  // ---------- 路由 ----------
  const server = http.createServer(async (req, res) => {
    try { await route(req, res); }
    catch (e) {
      console.error('[http]', req.method, req.url, e && e.message);
      if (!res.headersSent) send(res, 500, { error: String(e && e.message || e) });
      else res.end();
    }
  });

  server.keepAliveTimeout = 65000; // 客户端连发几十张图复用连接，省握手
  server.headersTimeout = 66000;

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    let p = decodeURIComponent(url.pathname);
    if (p.startsWith('/emby/')) p = p.slice(5);
    else if (p === '/emby') p = '/';
    const q = url.searchParams;
    const method = req.method;
    const ctx0 = ctxFor(req, null);

    // 面板
    if (p === '/' || p === '/panel') {
      if (!panelPassword) return send(res, 200, '短剧假 Emby 运行中。', { 'content-type': 'text/plain; charset=utf-8' });
      // 长效 cookie 有效时服务端直接渲染后台，不闪登录页；失效才显示登录（自动填充）
      return send(res, 200, panelHtml(serverName, panelAuthed(req)), { 'content-type': 'text/html; charset=utf-8' });
    }
    if (p === '/panel/api/login' && method === 'POST') {
      const body = await readBody(req);
      const ip = req.socket.remoteAddress || 'unknown';
      const fail = loginFailures.get(ip) || { n: 0, until: 0 };
      if (fail.until > Date.now()) return send(res, 429, { error: '尝试过多，稍后再试' });
      if (!panelPassword || String(body.password || '') !== panelPassword) {
        fail.n++; if (fail.n >= 5) { fail.until = Date.now() + 10 * 60000; fail.n = 0; }
        loginFailures.set(ip, fail);
        return send(res, 401, { error: '面板密码错误' });
      }
      loginFailures.delete(ip);
      const cookie = crypto.createHmac('sha256', secret).update('panel').digest('hex');
      const secure = ctx0.proto === 'https' ? '; Secure' : '';
      // 记住密码：勾选后 30 天长效 cookie 免登录；未勾选保持会话级 cookie
      const maxAge = body.remember ? '; Max-Age=' + 30 * 24 * 3600 : '';
      return send(res, 200, { ok: true }, { 'set-cookie': 'sdf_panel=' + cookie + '; HttpOnly; Path=/; SameSite=Lax' + maxAge + secure });
    }
    if (p === '/panel/api/logout' && method === 'POST') {
      await readBody(req);
      return send(res, 200, { ok: true },
        { 'set-cookie': 'sdf_panel=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' });
    }
    if (p.startsWith('/panel/api/')) {
      if (!panelAuthed(req)) return send(res, 401, { error: '未登录面板' });
      if (p === '/panel/api/status') {
        const libs = candidateLibraries();
        return send(res, 200, {
          server: { name: serverName, version: VERSION },
          modules: runtime.list().map(m => ({ id: m.id, title: m.title, version: m.version })),
          bundle: updater.status(), config: getBundleConfig(),
          users: store.listUsers(),
          libraries: libs.map(l => ({
            ...l,
            coverUrl: '/panel/api/libraries/' + l.id + '/cover',
            cacheTtlMinutes: Math.round(listTtlOf(l) / 60000),
            cachedAt: (cache.peek(listCacheKey(l, 1)) || {}).updatedAt || null,
          })),
          cache: cache.status(), warm: warmState, images: imageStore.stats,
          builder: builderMeta(),
          preload: { enabled: preloadState.enabled, triggered: preloadState.triggered,
            hits: preloadState.hits, active: preloadState.active, last: preloadState.last },
        });
      }
      // 面板库封面缩略图：走面板 cookie 鉴权，img 标签同源自动带 cookie
      // （Emby 图片端点认 Emby token，面板登录态在那边过不了，这就是后台看不到封面的原因之一）
      const panelCover = /^\/panel\/api\/libraries\/([^/]+)\/cover$/.exec(p);
      if (panelCover && method === 'GET') {
        const lib = libraryById(panelCover[1]);
        if (!lib) return sendPlaceholder(req, res, '媒体库', '');
        // 面板缩略图 640 PNG，落盘缓存+ETag
        const img = await libCoverImage(lib, 640, 'png');
        return sendImage(req, res, img);
      }
      if (p === '/panel/api/cache/refresh' && method === 'POST') {
        const body = await readBody(req);
        const libs = candidateLibraries().filter(l => l.enabled &&
          (!body.libraryKey || l.key === body.libraryKey));
        if (!libs.length) return send(res, 404, { error: '没有可刷新的库' });
        const results = [];
        for (const lib of libs) {
          const t0 = Date.now();
          try {
            const { total } = await listItems(lib, 0, 50, {}, { force: true });
            results.push({ key: lib.key, name: lib.name, ok: true, total, ms: Date.now() - t0 });
          } catch (e) {
            results.push({ key: lib.key, name: lib.name, ok: false, error: e.message, ms: Date.now() - t0 });
          }
        }
        return send(res, 200, { ok: true, results, cache: cache.status() });
      }
      if (p === '/panel/api/cache/clear' && method === 'POST') {
        await readBody(req);
        const removed = cache.clear();
        libCoverCache.clear(); imageStore.clear();
        return send(res, 200, { ok: true, removed, cache: cache.status() });
      }
      if (p === '/panel/api/users' && method === 'POST') {
        const body = await readBody(req);
        try { return send(res, 200, store.createUser(body.username, body.password)); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      const delUser = /^\/panel\/api\/users\/([^/]+)$/.exec(p);
      if (delUser && method === 'DELETE') return send(res, 200, { ok: store.deleteUser(delUser[1]) });
      if (p === '/panel/api/libraries' && method === 'POST') {
        const body = await readBody(req);
        const overrides = store.configGet('libraryOverrides', {});
        const customs = customLibraries();
        let customChanged = false;
        for (const l of body.libraries || []) {
          if (String(l.key || '').startsWith('custom:')) {
            const c = customs.find(x => 'custom:' + x.id === l.key);
            if (c) {
              c.enabled = !!l.enabled;
              if (l.name) c.name = String(l.name).trim() || c.name;
              if (l.nameEn !== undefined) c.nameEn = String(l.nameEn || '').trim().slice(0, 60);
              if (l.sort !== undefined) c.sort = Number(l.sort);
              c.updatedAt = Date.now(); customChanged = true;
            }
            continue;
          }
          overrides[l.key] = { ...(overrides[l.key] || {}), enabled: !!l.enabled, name: l.name, nameEn: l.nameEn || '', sort: Number(l.sort) };
        }
        store.configSet('libraryOverrides', overrides);
        if (customChanged) saveCustomLibraries(customs);
        libsMemo = null;
        libCoverCache.clear(); // 库名变化后书架图重生成；列表数据缓存保留
        return send(res, 200, { ok: true });
      }
      // 参数组合建库：动态参数选项（Rex dynamicOptions）按需拉
      if (p === '/panel/api/builder/options' && method === 'POST') {
        const body = await readBody(req);
        const meta = runtime.get(String(body.widgetId || ''));
        // 同 functionName 多入口时按 entryTitle 对齐，避免动态选项串到别的入口
        const sameFn = meta ? (meta.meta.modules || []).filter(e => e.functionName === body.functionName) : [];
        const entry = sameFn.find(e => body.entryTitle && (e.title || e.functionName) === body.entryTitle) || sameFn[0];
        const param = entry && (entry.params || []).find(pp => pp && pp.name === body.paramName);
        const alias = builderAlias(String(body.widgetId || ''), body.functionName, body.paramName);
        const dyn = (param && ((param.dynamicOptions && param.dynamicOptions.functionName) ||
          (typeof param.enumOptions === 'string' ? param.enumOptions : null))) ||
          (alias && alias.dynamic);
        if (!dyn) return send(res, 200, { ok: true, options: [] });
        const cacheKey = meta.id + '|' + dyn;
        const cached = dynOptionsCache.get(cacheKey);
        const withPrepend = options => (alias && alias.prepend &&
          !options.some(o => String(o.value) === String(alias.prepend.value)))
          ? [alias.prepend, ...options] : options;
        const fetchOptions = async () => {
          const r = await runtime.invoke(meta.id, dyn, {}, { timeoutMs: 30000 });
          const arr = Array.isArray(r) ? r : (r && r.options) || [];
          const options = arr.map(o => typeof o === 'string'
            ? { title: o, value: o }
            : { title: String(o.title ?? o.name ?? o.label ?? o.value ?? ''), value: o.value ?? o.id ?? o.title })
            .filter(o => o.title && o.value !== undefined);
          if (!options.length) throw new Error('动态选项为空');
          dynOptionsCache.set(cacheKey, { at: Date.now(), options });
          saveDynOptionsCache();
          return options;
        };
        if (cached && cached.options && cached.options.length) {
          // 有缓存（含落盘旧缓存）立即返回全部选项，过期则后台刷新，
          // 下拉永不只剩静态兜底一项、也不等上游
          if (Date.now() - cached.at >= DYN_OPTIONS_TTL) {
            fetchOptions().catch(() => {});
          }
          return send(res, 200, { ok: true, options: withPrepend(cached.options), cached: true });
        }
        try {
          const options = await fetchOptions();
          return send(res, 200, { ok: true, options: withPrepend(options) });
        } catch (e) {
          return send(res, 200, { ok: false, options: [], error: e.message });
        }
      }
      // 预置/候选库编辑筛选：覆盖来源组合，库 key/id 不变，进度收藏不受影响
      if (p === '/panel/api/libraries/override' && method === 'POST') {
        const body = await readBody(req);
        const lib = candidateLibraries().find(l => l.key === body.key && !l.custom);
        if (!lib) return send(res, 404, { error: '库不存在' });
        let def;
        try { def = sanitizeCustomLib(body, null); }
        catch (e) { return send(res, 400, { error: e.message }); }
        const overrides = store.configGet('libraryOverrides', {});
        overrides[body.key] = {
          ...(overrides[body.key] || {}),
          enabled: lib.enabled, name: def.name, nameEn: def.nameEn,
          sort: def.sort, sources: def.sources, sortMode: def.sortMode,
        };
        store.configSet('libraryOverrides', overrides); libsMemo = null;
        libCoverCache.clear(); cache.invalidate('cover:' + lib.id);
        return send(res, 200, { ok: true, id: lib.id });
      }
      // 参数组合预览：不落库，实拉第一页合并结果 + 书架封面效果
      if (p === '/panel/api/libraries/preview' && method === 'POST') {
        const body = await readBody(req);
        let def;
        try { def = sanitizeCustomLib(body, null); }
        catch (e) { return send(res, 400, { error: e.message }); }
        const lib = {
          key: 'preview:' + crypto.createHash('sha1').update(JSON.stringify(def)).digest('hex').slice(0, 12),
          custom: true, name: def.name, nameEn: def.nameEn,
          widgetId: def.sources[0].widgetId,
          platform: [...new Set(def.sources.map(x => x.platform))].join('·'),
          functionName: def.sources[0].functionName, sources: def.sources,
          sortMode: def.sortMode, enabled: true, sort: def.sort,
        };
        lib.id = E.libraryId(lib.key);
        try {
          const { total, items } = await listItems(lib, 0, 24, {}, { force: true });
          const urls = [...new Set(items.map(it => E.posterOf(it)).filter(Boolean))].slice(0, 8);
          const posters = await fetchShelfPosters(urls);
          const png = await shelfPng(def.name, lib.platform, posters, { width: 960, nameEn: def.nameEn });
          return send(res, 200, {
            ok: true, name: def.name, nameEn: def.nameEn, total,
            sources: def.sources.map(x => ({ platform: x.platform, entryTitle: x.entryTitle, params: x.params })),
            items: items.map(it => ({
              title: it.title || it.name || '', platform: it._platform || lib.platform,
              poster: E.posterOf(it) || '',
            })),
            cover: 'data:image/png;base64,' + png.toString('base64'),
          });
        } catch (e) { return send(res, 400, { error: '预览失败：' + e.message }); }
      }
      // 自建库保存（新建/编辑）与删除
      if (p === '/panel/api/libraries/custom' && method === 'POST') {
        const body = await readBody(req);
        const customs = customLibraries();
        const existing = body.id ? customs.find(c => c.id === body.id) : null;
        if (body.id && !existing) return send(res, 404, { error: '自建库不存在' });
        let def;
        try { def = sanitizeCustomLib(body, existing); }
        catch (e) { return send(res, 400, { error: e.message }); }
        if (existing) customs[customs.indexOf(existing)] = def; else customs.push(def);
        saveCustomLibraries(customs);
        libCoverCache.clear();
        return send(res, 200, { ok: true, id: def.id });
      }
      const delCustom = /^\/panel\/api\/libraries\/custom\/([^/]+)$/.exec(p);
      if (delCustom && method === 'DELETE') {
        const customs = customLibraries().filter(c => c.id !== delCustom[1]);
        saveCustomLibraries(customs);
        libCoverCache.clear();
        return send(res, 200, { ok: true });
      }
      // 删除任意库：自建库删配置；预置/候选入口库记入删除名单不再列出
      // （组合建库入口候选不受影响）。账号/收藏/进度/条目不受影响。
      if (p === '/panel/api/libraries/delete' && method === 'POST') {
        const body = await readBody(req);
        const key = String(body.key || '');
        const lib = candidateLibraries().find(l => l.key === key);
        if (!lib) return send(res, 404, { error: '库不存在' });
        if (lib.custom) {
          saveCustomLibraries(customLibraries().filter(c => c.id !== lib.customId));
        } else {
          const deleted = new Set(store.configGet('deletedLibraryKeys', []));
          deleted.add(key);
          store.configSet('deletedLibraryKeys', [...deleted]);
          const overrides = store.configGet('libraryOverrides', {});
          if (overrides[key]) { delete overrides[key]; store.configSet('libraryOverrides', overrides); }
          libsMemo = null;
        }
        libCoverCache.clear();
        return send(res, 200, { ok: true, name: lib.name });
      }
      if (p === '/panel/api/preload' && method === 'POST') {
        const body = await readBody(req);
        preloadState.enabled = body.enabled !== false;
        store.configSet('preloadNext', { enabled: preloadState.enabled });
        return send(res, 200, { ok: true, enabled: preloadState.enabled });
      }
      if (p === '/panel/api/config' && method === 'POST') {
        const body = await readBody(req);
        store.configSet('bundleConfig', {
          bundleMd5Url: String(body.bundleMd5Url || ''), bundleEncUrl: String(body.bundleEncUrl || ''),
          decryptUrl: String(body.decryptUrl || ''),
        });
        return send(res, 200, { ok: true });
      }
      if (p === '/panel/api/bundle/check' && method === 'POST') {
        await readBody(req);
        const r = await updater.checkAndUpdate({ force: true }); libsMemo = null;
        cache.clear(); libCoverCache.clear(); // 数据缓存失效；图片按 URL 不可变，不清
        return send(res, 200, r);
      }
      if (p === '/panel/api/modules/import' && method === 'POST') {
        const body = await readBody(req);
        if (!body.source) return send(res, 400, { error: '缺少 source' });
        try {
          const id = runtime.loadSource(String(body.source), { file: body.file || 'panel-import.js' }); libsMemo = null;
          cache.clear(); libCoverCache.clear(); // 图片缓存不清，理由同模块更新
          return send(res, 200, { ok: true, id });
        } catch (e) { return send(res, 400, { error: e.message }); }
      }
      return send(res, 404, { error: 'not found' });
    }

    // 公开端点
    if (p === '/System/Info/Public') {
      return send(res, 200, {
        Id: serverId, ServerName: serverName, Version: VERSION,
        ProductName: 'ShortDrama FakeEmby', OperatingSystem: 'Linux',
        LocalAddress: ctx0.serverUrl, StartupWizardCompleted: true,
      });
    }
    if (p === '/System/Ping') return send(res, 200, 'Emby Server', { 'content-type': 'text/plain' });
    if (p === '/Users/Public') return send(res, 200, []);
    if (p === '/Users/AuthenticateByName' && method === 'POST') {
      const body = await readBody(req);
      const user = store.verifyUser(body.Username || body.username, body.Pw || body.Password || body.password);
      if (!user) return send(res, 401, { error: '用户名或密码错误' });
      const token = store.createSession(user.id, req.headers['x-emby-device-name'] || '');
      return send(res, 200, { User: userObject(user), AccessToken: token, ServerId: serverId, SessionInfo: { Id: token.slice(5, 21), UserId: user.id } });
    }

    // 以下需登录
    const user = store.userByToken(tokenOf(req, url));
    if (!user) return send(res, 401, { error: '未登录' });
    const ctx = ctxFor(req, user.id, tokenOf(req, url));
    let m;

    if (p === '/System/Info') {
      return send(res, 200, { Id: serverId, ServerName: serverName, Version: VERSION, ProductName: 'ShortDrama FakeEmby', OperatingSystem: 'Linux', StartupWizardCompleted: true });
    }
    if (p === '/Users') return send(res, 200, [userObject(user)]);
    if ((m = /^\/Users\/([^/]+)$/.exec(p))) return send(res, 200, userObject(user));
    if (/^\/Users\/[^/]+\/Views$/.test(p)) {
      const libs = enabledLibraries();
      prewarmLibCovers(libs); // 首页库封面后台预生成，客户端拉图时命中缓存/合并
      const items = libs.map(l => viewItem(l, ctx));
      return send(res, 200, { Items: items, TotalRecordCount: items.length });
    }
    if (p === '/Library/VirtualFolders' || p === '/Library/MediaFolders') {
      return send(res, 200, enabledLibraries().map(l => ({ Name: l.name, Locations: [], CollectionType: 'tvshows', ItemId: l.id, LibraryOptions: {} })));
    }
    if (p === '/Genres' || /^\/Users\/[^/]+\/Genres$/.test(p)) {
      const lib = libraryById(q.get('ParentId') || '');
      if (!lib) return send(res, 200, { Items: [], TotalRecordCount: 0 });
      let options = [];
      if (Array.isArray(lib.sources) && (lib.custom || lib._edited)) {
        const seenG = new Set();
        for (const src of lib.sources) {
          const m2 = runtime.get(src.widgetId);
          const e2 = m2 && (m2.meta.modules || []).find(e => e.functionName === src.functionName);
          for (const o of (e2 ? presets.genreOptionsOf(e2) : [])) {
            if (o.dynamic) continue; // 跨平台动态题材不聚合，避免参数串台
            const k = o.paramName + '|' + o.value;
            if (!seenG.has(k)) { seenG.add(k); options.push(o); }
          }
        }
      } else {
        const meta = runtime.get(lib.widgetId);
        const entry = (meta.meta.modules || []).find(e => e.functionName === lib.functionName);
        options = entry ? presets.genreOptionsOf(entry) : [];
      }
      const dyn = options.find(o => o.dynamic);
      if (dyn) {
        try {
          const r = await runtime.invoke(lib.widgetId, dyn.functionName, {}, { timeoutMs: 30000 });
          const arr = Array.isArray(r) ? r : (r && r.options) || [];
          options = arr.map(o => typeof o === 'string'
            ? { name: o, value: o, paramName: dyn.paramName }
            : { name: o.title || o.name || String(o.value), value: o.value ?? o.id ?? o.title, paramName: dyn.paramName });
        } catch { options = options.filter(o => !o.dynamic); }
      }
      const items = options.filter(o => !o.dynamic && o.name && o.name !== '全部').map(o => ({
        Name: o.name, ServerId: serverId, Id: E.genreId(o.paramName, o.value), Type: 'Genre',
        ImageTags: { Primary: placeholderTag(o.name, lib.platform) },
        UserData: E.userDataOf(store, user.id, E.genreId(o.paramName, o.value)),
      }));
      return send(res, 200, { Items: items, TotalRecordCount: items.length });
    }

    if (p === '/Items/Counts') {
      return send(res, 200, { MovieCount: 0, SeriesCount: 0, EpisodeCount: 0,
        ArtistCount: 0, ProgramCount: 0, TrailerCount: 0, SongCount: 0,
        AlbumCount: 0, MusicVideoCount: 0, BoxSetCount: 0, BookCount: 0, ItemCount: 0 });
    }
    // Items 列表 / 搜索 / Latest / Resume
    if ((m = /^\/Users\/([^/]+)\/Items(?:\/(Latest|Resume))?$/.exec(p)) || p === '/Items') {
      const sub = m && m[2];
      const wantSources = /MediaSources/i.test(q.get('Fields') || '');
      const start = Math.max(0, Number(q.get('StartIndex') || 0));
      const limit = Math.min(200, Math.max(1, Number(q.get('Limit') || 50)));
      if (sub === 'Resume') {
        const rows = store.listUserData(user.id)
          .filter(r => Number(r.data.PlaybackPositionTicks || 0) > 0 && !r.data.Played)
          .slice(0, limit);
        const seenSeries = new Set(); const recs = [];
        for (const r of rows) {
          const rec = store.getItem(r.itemId);
          if (!rec) continue;
          // 同一部剧可能有多个条目（搜索卡/库卡 link 不同），按剧名+平台去重，
          // 否则续播重复、客户端 NextUp 也跟着刷两遍
          const seriesRec = rec.kind === 'episode' ? store.getItem(rec.parentId) : rec;
          const seriesKey = seriesRec ? (seriesRec.platform || '') + '|' + (seriesRec.title || seriesRec.id) : rec.id;
          if (seenSeries.has(seriesKey)) continue;
          seenSeries.add(seriesKey); recs.push(rec);
        }
        const items = recs.map(rec => episodeItemFast(rec, ctx)).filter(Boolean);
        // 继续观看列表出现即预取前几集，用户点续播不用等冷解析
        for (const rec of recs.slice(0, 3)) {
          if (rec.kind === 'episode') {
            const seriesRec = store.getItem(rec.parentId);
            if (seriesRec) prefetchPlayable(seriesRec, rec, rec.id, true);
          }
        }
        return send(res, 200, { Items: items.filter(Boolean), TotalRecordCount: items.length });
      }
      const ids = q.get('Ids');
      if (ids) {
        const items = [];
        for (const id of ids.split(',').filter(Boolean)) {
          const rec = store.getItem(id);
          if (rec) items.push(await itemForRecord(rec, ctx));
        }
        return send(res, 200, { Items: items.filter(Boolean), TotalRecordCount: items.length });
      }
      const searchTerm = q.get('SearchTerm');
      if (searchTerm) {
        const results = await aggregateSearch(searchTerm);
        const items = results.slice(start, start + limit)
          .map(({ item, rec }) => E.seriesItem(item, rec, ctx, { lite: true, withSource: wantSources }));
        return send(res, 200, { Items: items, TotalRecordCount: results.length });
      }
      const parentId = q.get('ParentId');
      // 文件夹式浏览：ParentId=剧 -> 季列表，ParentId=季 -> 选集。
      // NextSee 等客户端按文件夹层级取集，此前这里只认媒体库 ParentId，
      // 剧/季 ParentId 落到空列表，详情页判定「暂无可播放源」。
      // 同理 Items?SeriesId=/SeasonId= 查询（IncludeItemTypes=Episode/Season）。
      const seasonParent = parentId && /^(sd-[0-9a-f]+)-s(\d+)$/.exec(parentId);
      const browseSeriesId = q.get('SeriesId') ||
        (seasonParent ? seasonParent[1] : null) ||
        (parentId && store.getItem(parentId) && store.getItem(parentId).kind === 'series'
          ? parentId : null);
      if (browseSeriesId && !libraryById(parentId || '')) {
        const rec = store.getItem(browseSeriesId);
        if (rec && rec.kind === 'series') {
          const types = String(q.get('IncludeItemTypes') || '');
          const seasonIdParam = q.get('SeasonId');
          const sNum = seasonParent ? Number(seasonParent[2])
            : seasonIdParam
              ? (Number(String(seasonIdParam).split('-s').pop()) || Number(seasonIdParam) || 0)
              : 0;
          const wantEpisodes = !!seasonParent || !!seasonIdParam ||
            /Episode/i.test(types) || (!!q.get('SeriesId') && !/Season/i.test(types));
          if (wantEpisodes) {
            const { items, total } = await episodesOf(rec, ctx, {
              seasonNum: sNum, start,
              limit: Math.min(1000, Math.max(1, Number(q.get('Limit') || 500))),
            });
            return send(res, 200, { Items: items, TotalRecordCount: total });
          }
          const items = await seasonsOf(rec, ctx);
          return send(res, 200, { Items: items, TotalRecordCount: items.length });
        }
      }
      const lib = parentId ? libraryById(parentId) : null;
      if (lib) {
        const extra = {};
        const genreIds = q.get('GenreIds');
        if (genreIds) {
          for (const gid of genreIds.split(',').filter(Boolean)) {
            const g = E.parseGenreId(gid);
            if (g) extra[g.p] = g.v;
          }
        }
        const { total, items } = await listItems(lib, start, limit, extra);
        const mapped = items.map(it => E.seriesItem(it, registerSeries(lib, it), ctx, { lite: true, withSource: wantSources }));
        return send(res, 200, { Items: mapped, TotalRecordCount: total });
      }
      if (sub === 'Latest' || !parentId) {
        // 首页 Latest：取前几个启用库的第一页合并
        const libs = enabledLibraries().slice(0, parentId ? 1 : 4);
        const perLib = await Promise.all(libs.map(async l => {
          try {
            const { items: page } = await listItems(l, 0, Math.ceil(limit / libs.length));
            return page.map(it => E.seriesItem(it, registerSeries(l, it), ctx, { lite: true, withSource: wantSources }));
          } catch { return []; }
        }));
        const items = perLib.flat();
        prewarmPosters(items.map(it => {
          const rec = store.getItem(it.Id);
          return rec && rec.meta && rec.meta.poster;
        }));
        return send(res, 200, { Items: items.slice(0, limit), TotalRecordCount: items.length });
      }
      return send(res, 200, { Items: [], TotalRecordCount: 0 });
    }
    if (p === '/Search/Hints') {
      const term = q.get('SearchTerm') || '';
      if (!term) return send(res, 200, { SearchHints: [], TotalRecordCount: 0 });
      const results = await aggregateSearch(term);
      const hints = results.slice(0, 50).map(({ item, rec }) => ({
        ItemId: rec.id, Id: rec.id, Name: item.title || item.name, Type: 'Series',
        MediaType: 'Video', ProductionYear: undefined,
        PrimaryImageTag: E.posterOf(item)
          ? crypto.createHash('sha1').update(E.posterOf(item)).digest('hex').slice(0, 12)
          : placeholderTag(item.title || item.name, rec.platform),
      }));
      return send(res, 200, { SearchHints: hints, TotalRecordCount: hints.length });
    }
    if (p === '/Shows/NextUp') {
      const seen = new Set(); const jobs = [];
      for (const r of store.listUserData(user.id)) {
        const rec = store.getItem(r.itemId);
        if (!rec || rec.kind !== 'episode' || seen.has(rec.parentId)) continue;
        seen.add(rec.parentId);
        const seriesRec = store.getItem(rec.parentId);
        if (seriesRec) jobs.push({ rec, seriesRec });
        if (jobs.length >= 20) break;
      }
      const items = (jobs.map(({ rec, seriesRec }) => {
        const hit = cache.peek('detail:' + seriesRec.id);
        const detail = (hit && hit.value) || null;
        const eps = (detail && detail.episodeItems) || [];
        const next = eps[(rec.epIndex ?? 0) + 1];
        if (!next) return null;
        const item = E.episodeItem(seriesRec, detail, next, (rec.epIndex ?? 0) + 1, ctx);
        delete item._ep;
        return item;
      })).filter(Boolean);
      return send(res, 200, { Items: items, TotalRecordCount: items.length });
    }

    // 详情 / 季 / 集
    if ((m = /^\/Shows\/([^/]+)\/Seasons$/.exec(p))) {
      const rec = store.getItem(m[1]);
      if (!rec) return send(res, 404, { error: 'not found' });
      const items = await seasonsOf(rec, ctx);
      return send(res, 200, { Items: items, TotalRecordCount: items.length });
    }
    if ((m = /^\/Shows\/([^/]+)\/Episodes$/.exec(p))) {
      const rec = store.getItem(m[1]);
      if (!rec) return send(res, 404, { error: 'not found' });
      const seasonFilter = q.get('SeasonId') || q.get('Season');
      const sNum = seasonFilter
        ? (Number(String(seasonFilter).split('-s').pop()) || Number(seasonFilter)) : 0;
      const { items, total } = await episodesOf(rec, ctx, {
        seasonNum: sNum,
        start: Math.max(0, Number(q.get('StartIndex') || 0)),
        limit: Math.min(1000, Math.max(1, Number(q.get('Limit') || 500))),
      });
      return send(res, 200, { Items: items, TotalRecordCount: total });
    }
    if ((m = /^\/(?:Users\/[^/]+\/)?Items\/([^/]+)$/.exec(p))) {
      const lib = libraryById(m[1]);
      if (lib) return send(res, 200, viewItem(lib, ctx));
      const rec = store.getItem(m[1]);
      if (!rec) return send(res, 404, { error: 'not found' });
      const item = await itemForRecord(rec, ctx, true);
      return item ? send(res, 200, item) : send(res, 404, { error: 'not found' });
    }
    if ((m = /^\/Items\/([^/]+)\/Images\/(Primary|Backdrop)(?:\/\d+)?$/.exec(p))) {
      // 媒体库封面：书架风格生成图（海报立架上，整图缓存）
      const lib = libraryById(m[1]);
      if (lib) {
        // 尊重客户端 maxWidth（此前恒发 1920 PNG，首页 15.8MB 的主因）
        const wantW = Number(q.get('maxWidth') || q.get('width') || 0) || 800;
        const img = await libCoverImage(lib, Math.min(1920, Math.max(240, wantW)));
        return sendImage(req, res, img);
      }
      // 题材封面：生成图
      if (m[1].startsWith('sd-genre-')) {
        const g = E.parseGenreId(m[1]);
        return sendPlaceholder(req, res, (g && g.v) || '题材', '');
      }
      const rec = store.getItem(m[1]);
      if (!rec) return send(res, 404, null);
      const meta = rec.meta || {};
      const url = m[2] === 'Backdrop' ? (meta.backdrop || meta.poster) : (meta.poster || meta.backdrop);
      const wantW = Number(q.get('maxWidth') || q.get('width') || 0) ||
        (m[2] === 'Backdrop' ? 1080 : 480);
      const width = Math.min(1600, Math.max(100, wantW));
      if (url && await proxyImage(req, res, url, { width })) return;
      return sendPlaceholder(req, res, rec.title || meta.seriesTitle || '短剧', rec.platform || '');
    }

    // 播放
    if ((m = /^\/(?:Users\/[^/]+\/)?Items\/([^/]+)\/PlaybackInfo$/.exec(p))) {
      if (method === 'POST') await readBody(req);
      notePreloadHit(m[1]);
      promoteMediaJob(m[1]); // 本集若在后台预加载中，转前台全速
      // 预加载触发延到响应后：触发链要查详情/排队，不该挡切集响应
      setImmediate(() => preloadNextEpisode(m[1]));
      const rec = store.getItem(m[1]);
      if (!rec) return send(res, 404, { error: 'not found' });
      // 明文已缓存（预加载命中）：零解析直接回源，带 Size/宽高/码率，
      // 播放器不用探流。此前缓存命中也启动 loadResource 解析抢通道。
      const cachedFile = cachedMediaFile(m[1]);
      if (cachedFile) {
        const meta = mediaMeta.get(m[1]) || {};
        const ms = E.mediaSource(m[1], { name: '在线播放', url: 'x.mp4',
          container: meta.container || 'mp4', width: meta.width,
          height: meta.height, bitrate: meta.bitrate,
          size: fs.statSync(cachedFile).size }, 0, ctx);
        return send(res, 200, {
          MediaSources: [ms],
          PlaySessionId: crypto.randomUUID().replace(/-/g, ''),
        });
      }
      const { seriesRec, epRec } = await resolvePlayable(rec);
      // 冷解析可达 30s+。容器已知（或明文已缓存）时零等待返回合成源，
      // stream 端点等同一解析任务并流式下发；此前等 2.5s 本身就是起播
      // 延迟大头（真机 PlaybackInfo 3.8s）。容器未知才短等 800ms 确认形态，
      // 避免合成源容器标错让播放器选错解析器。
      const knownContainer = containerByWidget.get(seriesRec.widgetId);
      const waitMs = (knownContainer || cachedMediaFile(m[1])) ? 0 : 800;
      const streams = await Promise.race([
        loadStreams(seriesRec, epRec),
        new Promise(r => setTimeout(() => r(null), waitMs)),
      ]).catch(() => null);
      if (!streams || !streams.length) {
        prefetchPlayable(seriesRec, epRec, m[1], true);
        const container = containerByWidget.get(seriesRec.widgetId) || 'mp4';
        const job = mediaJobs.get(mediaFileOf(m[1]));
        const meta = mediaMeta.get(m[1]) || {};
        const ms = E.mediaSource(m[1],
          { name: '在线播放', url: 'x.' + container, container,
            width: meta.width, height: meta.height, bitrate: meta.bitrate,
            size: (job && job.total) || undefined }, 0, ctx);
        return send(res, 200, {
          MediaSources: [ms],
          PlaySessionId: crypto.randomUUID().replace(/-/g, ''),
        });
      }
      // 解析已完成：立即后台预下载解密，stream 首字节不用再等整集
      const cencStream = streams.find(s => s.cenc);
      if (cencStream) decryptedMediaFile(m[1], cencStream, seriesRec, epRec).catch(() => {});
      const sources = streams.map((s, i) => {
        const ms = E.mediaSource(m[1], s, i, ctx);
        streamSources.set(ms.Id, { url: s.url, headers: s.headers, dataBody: s.dataBody, dataContentType: s.dataContentType, cenc: s.cenc, at: Date.now() });
        return ms;
      });
      return send(res, 200, {
        MediaSources: sources,
        PlaySessionId: crypto.randomUUID().replace(/-/g, ''),
      });
    }
    if ((m = /^\/Videos\/([^/]+)\/(stream|master\.m3u8|original\.m3u8)$/.exec(p))) {
      notePreloadHit(m[1]);
      promoteMediaJob(m[1]);
      setImmediate(() => preloadNextEpisode(m[1]));
      activeStreams++;
      res.on('close', () => { activeStreams = Math.max(0, activeStreams - 1); });
      const rec = store.getItem(m[1]);
      if (!rec) return send(res, 404, null);
      // 明文 MP4 已缓存：直接下发，不等播放解析（重启后 streamCache 为空，
      // 此前缓存命中也要先冷解析几秒才发首字节）
      const cachedFile = cachedMediaFile(m[1]);
      if (cachedFile) return serveFileRange(req, res, cachedFile, 'video/mp4');
      const runningJob = mediaJobs.get(mediaFileOf(m[1]));
      const clientRange = parseClientRange(req);
      if (runningJob && !runningJob.done &&
          (!clientRange || !clientRange.start || runningJob.flushed > clientRange.start)) {
        try { return await serveMediaJob(req, res, runningJob); }
        catch { /* 任务失败走下面正常解析/回退 */ }
      }
      const sourceId = q.get('MediaSourceId');
      let source = sourceId && streamSources.get(sourceId);
      if (!source || Date.now() - source.at > 10 * 60000) {
        const { seriesRec, epRec } = await resolvePlayable(rec);
        const streams = await loadStreams(seriesRec, epRec);
        if (!streams.length) return send(res, 404, null);
        const idx = Number((/-src-(\d+)$/.exec(sourceId || '') || [])[1] || 0);
        source = streams[idx] || streams[0];
      }
      const playCtx = { itemId: m[1], sourceId: sourceId || (m[1] + '-src-0'), token: ctx.token };
      if (source.cenc) {
        // SAMPLE-AES：服务端解密成明文 MP4（落盘缓存）Range 下发；
        // 解密失败回退改写播放列表（AVPlayer 系客户端仍可播）。
        try {
          const { seriesRec, epRec } = await resolvePlayable(rec);
          // seek（start>0）/小区间：只下载+解密对应 Range 区间下发，
          // 不等整集；同时后台启动整集缓存任务供后续拖动/重播。
          const bounded = clientRange && clientRange.end != null &&
            clientRange.suffix == null && clientRange.end - (clientRange.start || 0) <= 4 * 1024 * 1024;
          if (clientRange && (clientRange.start > 0 || clientRange.suffix != null || bounded)) {
            startMediaJob(m[1], source, seriesRec, epRec);
            if (await serveCencRange(req, res, m[1], source, clientRange)) return;
          }
          const job = startMediaJob(m[1], source, seriesRec, epRec);
          return await serveMediaJob(req, res, job);
        } catch (e) {
          console.error('[cenc] 解密下发失败，回退播放列表', e && e.message);
        }
      }
      if (source.dataBody) {
        const ct = source.dataContentType || 'application/vnd.apple.mpegurl';
        const text = /mpegurl/i.test(ct) ? source.dataBody.toString('utf8') : '';
        if (text.includes('#EXTM3U')) {
          const body = Buffer.from(rewritePlaylist(text, playCtx), 'utf8');
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl',
            'content-length': body.length, 'cache-control': 'no-store' });
          return res.end(body);
        }
        return sendBodyWithRange(req, res, source.dataBody, ct);
      }
      const proxyMode = process.env.STREAM_PROXY || 'auto';
      const needProxy = proxyMode === 'always' ||
        (proxyMode === 'auto' && source.headers && Object.keys(source.headers).length > 0);
      if (needProxy) return proxyStream(req, res, source, playCtx);
      res.writeHead(302, { Location: source.url, 'Cache-Control': 'no-store' });
      return res.end();
    }

    // m3u8 分片（改写后的 data:/相对分片；URL 自带 api_key，无头播放器可拉）
    if ((m = /^\/Videos\/([^/]+)\/segment$/.exec(p))) {
      pruneSegments();
      const seg = segmentStore.get(q.get('seg') || '');
      if (!seg) return send(res, 404, null);
      if (seg.body) return sendBodyWithRange(req, res, seg.body, seg.contentType || 'video/mp4');
      return proxyStream(req, res, { url: seg.url, headers: seg.headers || {} }, null);
    }

    // SenPlayer 弹幕插件探活：快速 404，别让它等到超时拖起播
    if (p.startsWith('/api/danmu/')) return send(res, 404, null);
    // 进度 / 收藏 / 已看
    if (p.startsWith('/Sessions/Playing')) {
      const body = await readBody(req).catch(() => ({}));
      const itemId = body.ItemId || body.Itemid;
      if (itemId) {
        const patch = {};
        if (body.PositionTicks != null) patch.PlaybackPositionTicks = Number(body.PositionTicks) || 0;
        if (body.RunTimeTicks != null) patch.RunTimeTicks = Number(body.RunTimeTicks) || 0;
        if (p.endsWith('/Stopped')) {
          const d = store.getUserData(user.id, itemId) || {};
          patch.PlayCount = Number(d.PlayCount || 0) + 1;
          const runtime = Number(patch.RunTimeTicks || d.RunTimeTicks || 0);
          const pos = Number(patch.PlaybackPositionTicks ?? d.PlaybackPositionTicks ?? 0);
          if (runtime > 0 && pos / runtime > 0.9) { patch.Played = true; patch.PlaybackPositionTicks = 0; }
        }
        store.setUserData(user.id, itemId, patch);
        if (p === '/Sessions/Playing') preloadNextEpisode(itemId);
        // 镜像到剧集条目，Resume/NextUp 用
        const rec = store.getItem(itemId);
        if (rec && rec.kind === 'episode' && rec.parentId) {
          store.setUserData(user.id, rec.parentId, patch);
        }
      }
      return send(res, 204, null);
    }
    if ((m = /^\/Users\/[^/]+\/(FavoriteItems|PlayedItems)\/([^/]+)$/.exec(p))) {
      const field = m[1] === 'FavoriteItems' ? 'IsFavorite' : 'Played';
      const value = method !== 'DELETE';
      const data = store.setUserData(user.id, m[2], { [field]: value });
      return send(res, 200, E.userDataOf(store, user.id, m[2]));
    }
    if ((m = /^\/Users\/[^/]+\/Items\/([^/]+)\/UserData$/.exec(p)) && method === 'POST') {
      const body = await readBody(req);
      const patch = {};
      for (const k of ['IsFavorite', 'Played', 'PlaybackPositionTicks', 'PlayCount']) {
        if (body[k] !== undefined) patch[k] = body[k];
      }
      store.setUserData(user.id, m[1], patch);
      return send(res, 200, E.userDataOf(store, user.id, m[1]));
    }
    if (p === '/Items/Suggestions' || p.endsWith('/Similar')) {
      return send(res, 200, { Items: [], TotalRecordCount: 0 });
    }
    return send(res, 404, { error: 'unhandled: ' + method + ' ' + p });
  }

  async function seasonsOf(rec, ctx) {
    const detail = await loadDetail(rec);
    const seasons = [...new Set((detail.episodeItems || []).map(ep => Number(ep.season || ep.seasonNumber || detail.season || 1) || 1))];
    return (seasons.length ? seasons : [1]).map(s => E.seasonItem(rec, detail, ctx, s));
  }

  async function episodesOf(rec, ctx, { seasonNum = 0, start = 0, limit = 500 } = {}) {
    const detail = await loadDetail(rec);
    // 先按季过滤+分页再映射，只构造当页条目（此前全量映射再切片）
    const indexed = (detail.episodeItems || []).map((ep, i) => ({ ep, i }))
      .filter(({ ep }) => !seasonNum ||
        (Number(ep.season || ep.seasonNumber || detail.season || 1) || 1) === seasonNum);
    const page = indexed.slice(start, start + limit)
      .map(({ ep, i }) => { const { _ep, ...rest } = E.episodeItem(rec, detail, ep, i, ctx); return rest; });
    // 选集打开即后台预解析当页前 2 集（最可能点的），点播放时秒开
    for (const entry of indexed.slice(start, start + 2)) {
      const item = E.episodeItem(rec, detail, entry.ep, entry.i, ctx);
      prefetchPlayable(rec,
        { id: item._ep.id, epLink: item._ep.epLink, epNumber: item._ep.epNumber },
        item._ep.id, true);
    }
    return { items: page, total: indexed.length };
  }

  async function resolvePlayable(rec) {
    if (rec.kind === 'episode') {
      const seriesRec = store.getItem(rec.parentId) || rec;
      return { seriesRec, epRec: rec };
    }
    const detail = await loadDetail(rec).catch(() => ({}));
    const first = (detail.episodeItems || [])[0];
    if (first) {
      const item = E.episodeItem(rec, detail, first, 0, ctxFor(null));
      return { seriesRec: rec, epRec: { id: item._ep.id, epLink: item._ep.epLink, epNumber: item._ep.epNumber } };
    }
    return { seriesRec: rec, epRec: null };
  }

  // Resume/NextUp 快速拼集条目：只用缓存详情，绝不等 loadDetail 拉平台
  // （此前 Resume 每条等详情、NextUp 一次等 20 部，尾延迟全是它）。
  function episodeItemFast(rec, ctx) {
    try {
      if (rec.kind !== 'episode') {
        const metaItem = (rec.meta && rec.meta.item) || { title: rec.title, posterPath: rec.meta && rec.meta.poster };
        return E.seriesItem(metaItem, rec, ctx);
      }
      const seriesRec = store.getItem(rec.parentId) || rec;
      const hit = cache.peek('detail:' + seriesRec.id);
      const detail = (hit && hit.value) || {};
      const ep = (detail.episodeItems || [])[rec.epIndex ?? 0] ||
        { link: rec.epLink, episode: rec.epNumber, title: rec.title };
      const item = E.episodeItem(seriesRec, detail, ep, rec.epIndex ?? 0, ctx);
      delete item._ep;
      E.attachSource(item, rec.id, ctx, containerByWidget.get(rec.widgetId));
      return item;
    } catch { return null; }
  }
  async function itemForRecord(rec, ctx, withDetail = false) {
    if (rec.kind === 'episode') {
      const seriesRec = store.getItem(rec.parentId);
      const detail = seriesRec ? await loadDetail(seriesRec).catch(() => ({})) : {};
      const ep = (detail.episodeItems || [])[rec.epIndex ?? 0] || { link: rec.epLink, episode: rec.epNumber, title: rec.title };
      const item = E.episodeItem(seriesRec || rec, detail, ep, rec.epIndex ?? 0, ctx);
      // 集详情打开即预取播放解析+解密（SenPlayer 点集先拉详情再 PlaybackInfo）
      if (seriesRec) prefetchPlayable(seriesRec, rec, rec.id, true);
      setImmediate(() => preloadNextEpisode(rec.id));
      delete item._ep;
      E.attachSource(item, rec.id, ctx, containerByWidget.get(rec.widgetId));
      return item;
    }
    const metaItem = (rec.meta && rec.meta.item) || { title: rec.title, posterPath: rec.meta && rec.meta.poster };
    if (!withDetail) return E.seriesItem(metaItem, rec, ctx);
    const detail = await loadDetail(rec).catch(() => metaItem);
    // 剧详情打开即预解析前 2 集（用户看简介/选集的几秒足够冷解析完成大半）
    for (const [i, ep] of (detail.episodeItems || []).slice(0, 2).entries()) {
      const epItem = E.episodeItem(rec, detail, ep, i, ctx);
      prefetchPlayable(rec,
        { id: epItem._ep.id, epLink: epItem._ep.epLink, epNumber: epItem._ep.epNumber },
        epItem._ep.id, true);
    }
    const merged = { ...metaItem, ...detail };
    const item = E.seriesItem(merged, rec, ctx);
    if (Array.isArray(detail.episodeItems)) {
      item.ChildCount = detail.episodeItems.length;
      item.RecursiveItemCount = detail.episodeItems.length;
      item.UserData.UnplayedItemCount = detail.episodeItems.length;
    }
    // 剧/电影详情带合成源（指向首集，stream 端点按剧 ID 解析首集）：
    // NextSee 详情页直接看条目 MediaSources 判定可播放源，缺了就报
    // 「暂无可播放源」且不调 PlaybackInfo。真 Emby Series 无此字段，
    // 但 Type/IsFolder 不变，SenPlayer/Infuse 仍走季/集路径不受影响。
    if (ctx.token && ctx.serverUrl) {
      E.attachSource(item, rec.id, ctx, containerByWidget.get(rec.widgetId));
    }
    return item;
  }

  // 全量预热：17 库列表（多页）+库封面+前排海报+每库前 2 部详情。
  // 启动时跑、之后定时跑（server.js），配合 SWR 让用户永远命中热缓存，
  // 冷平台调用只发生在后台。并发限 4 库，不和用户请求抢平台接口。
  const warmState = { running: false, lastAt: null, lastMs: null, libsDone: 0, libsTotal: 0, reason: null };
  async function warmHomepage(reason = 'manual') {
    if (warmState.running) return warmState;
    const libs = enabledLibraries();
    if (!libs.length) return warmState;
    warmState.running = true; warmState.reason = reason;
    warmState.libsDone = 0; warmState.libsTotal = libs.length;
    const t0 = Date.now();
    prewarmLibCovers(libs);
    let idx = 0;
    const worker = async () => {
      while (idx < libs.length) {
        const lib = libs[idx++];
        try {
          const { items } = await listItems(lib, 0, 50);
          prewarmPosters(items.map(it => E.posterOf(it)));
          // 前 2 部详情预热+预解析播放（此前 6 部/库 x11 库每轮抢平台接口与 CPU）
          for (const [pos, it] of items.slice(0, 2).entries()) {
            const rec = registerSeries(lib, it);
            const hit = cache.peek('detail:' + rec.id);
            const detail = (!hit || !hit.fresh)
              ? await loadDetail(rec).catch(() => null) : hit.value;
            // 前排剧首集播放预解析+预下载，首页点进去直接秒开
            const firstEp = pos < 2 && detail && (detail.episodeItems || [])[0];
            if (firstEp) {
              const epItem = E.episodeItem(rec, detail, firstEp, 0, ctxFor(null));
              prefetchPlayable(rec,
                { id: epItem._ep.id, epLink: epItem._ep.epLink, epNumber: epItem._ep.epNumber },
                epItem._ep.id);
            }
          }
        } catch {}
        warmState.libsDone++;
      }
    };
    try { await Promise.all(Array.from({ length: Math.min(4, libs.length) }, worker)); }
    finally {
      warmState.running = false;
      warmState.lastAt = Date.now(); warmState.lastMs = Date.now() - t0;
    }
    return warmState;
  }
  return { server, store, runtime, updater, cache, imageStore, warmHomepage, warmState, candidateLibraries, enabledLibraries, getBundleConfig, panelPasswordGenerated, preloadState, preloadNextEpisode, mediaJobs, promoteMediaJob, mediaFileOf, preloadCaps: { active: PRELOAD_CAP_ACTIVE, idle: PRELOAD_CAP_IDLE } };
}

module.exports = { createApp, VERSION, DEFAULT_BUNDLE_CONFIG };
