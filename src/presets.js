'use strict';

/**
 * 库预置 + Genres 映射（纯逻辑，零依赖）。
 *
 * 输入形态：各平台模块 WidgetMetadata 的精简版
 *   [{ id, title, modules: [{ id, title, functionName, params: [{ name, title, type, value,
 *      enumOptions?, options?, dynamicOptions?: { functionName } }] }] }]
 *
 * 预置口径（用户定版，约 21 个库）：
 *   红果 漫剧 / 真人剧 / 总榜 / AI剧榜单
 *   抖音 动漫漫剧 / 真人剧 / 最新上新 / 官方热榜
 *   火龙 漫剧库
 *   七猫 / 喜番 / 河马 / 好看 / 围观 / 星芽 各 剧场(或剧库) + 排行榜（有榜单入口才挂）
 * 追剧日历 / 待播 / 诊断 / 弹幕（及搜索 / 播放资源 / 日志）入口永不预置。
 *
 * 匹配宽容：优先入口 title 关键词，其次入口 id，最后 functionName。
 * params 固定值只写已从模块源码确认的（见各条注释）；确认不了的留空，
 * 入口自身 params 的默认值会在 buildLibraries 时并入（预置固定值覆盖默认值）。
 */

// 永不预置的入口（标题 / id / functionName 任一命中即排除）。
const EXCLUDED_ENTRY_RE =
  /日历|待播|诊断|弹幕|日志|搜索|播放资源|打开合集|calendar|upcoming|diagnostic|danmu|host_?log|search|loadresource|openseries/i;

/**
 * 每项：{ match, platform, libraries: [{ name, entryTitle, entryId?, functionName?, params }] }
 * entryTitle 可为正则或正则数组（按序尝试，前者优先，如「总榜」先找总榜入口、再退真人剧榜单）。
 */
const PLATFORM_PRESETS = [
  {
    // 红果入口：漫剧(loadList) / 真人剧(loadHumanList) / 真人剧榜单(loadHumanRankings) /
    // AI剧官方榜单(loadAIRankings)；另有沙雕榜、漫剧推荐/热播/新剧榜等不预置。
    match: /hongguo|红果/i,
    platform: '红果',
    libraries: [
      { name: '红果漫剧', entryTitle: /^漫剧$/, entryId: /^catalog$/, functionName: /^loadList$/, params: {} },
      { name: '红果真人剧', entryTitle: /^真人剧$/, entryId: /^human$/, functionName: /^loadHumanList$/, params: {} },
      // 总榜：优先标题含「总榜」的入口；现行模块无此入口，退到真人剧榜单（其 rank 默认值随入口并入）。
      // TODO 待真机确认：若后续模块新增总榜入口或总榜 rank 值，在此补固定 params。
      {
        name: '红果总榜',
        entryTitle: [/总榜/, /^真人剧榜单$/],
        entryId: /^human_rank$/,
        functionName: /^loadHumanRankings$/,
        params: {},
      },
      { name: '红果AI剧榜单', entryTitle: /AI.*榜/i, entryId: /^ai_playlet$/, functionName: /^loadAIRankings$/, params: {} },
    ],
  },
  {
    // 抖音入口：动漫漫剧(loadManga, form=602) / 最新上新(loadLatest, sort=2) /
    // 筛选剧库(loadCatalog) / 官方热榜(loadHot)。无独立真人剧入口：
    // form 参数 601=真人剧、602=漫剧（模块源码已确认），真人剧库挂筛选剧库入口并固定 form=601。
    match: /douyin|meiyao|抖音/i,
    platform: '抖音',
    libraries: [
      { name: '抖音动漫漫剧', entryTitle: /动漫漫剧|漫剧/, entryId: /^manga$/, functionName: /^loadManga$/, params: { form: '602' } },
      { name: '抖音真人剧', entryTitle: [/真人剧/, /筛选剧库|剧库/], entryId: /^catalog$/, functionName: /^loadCatalog$/, params: { form: '601' } },
      { name: '抖音最新上新', entryTitle: /最新上新/, entryId: /^latest$/, functionName: /^loadLatest$/, params: { sort: '2' } },
      { name: '抖音官方热榜', entryTitle: /官方热榜|热榜/, entryId: /^hot$/, functionName: /^loadHot$/, params: {} },
    ],
  },
  {
    // 火龙入口：漫剧库(loadList)。无榜单入口。
    match: /huolong|火龙/i,
    platform: '火龙',
    libraries: [
      { name: '火龙漫剧库', entryTitle: /漫剧库|漫剧/, entryId: /^discover$/, functionName: /^loadList$/, params: {} },
    ],
  },
  {
    // 七猫入口：发现(loadList) + 精选/背景/情节/角色/风格/更多题材标签入口。无榜单入口，只挂剧场。
    match: /qimao|七猫/i,
    platform: '七猫',
    libraries: [
      { name: '七猫剧场', entryTitle: [/剧场|剧库/, /^发现$/], entryId: /^discover$/, functionName: /^loadList$/, params: {} },
      { name: '七猫排行榜', entryTitle: /排行榜|榜单|热榜/, functionName: /loadRank/i, params: {} },
    ],
  },
  {
    // 喜番入口：剧场(loadList)。无榜单入口。
    match: /xifan|喜番/i,
    platform: '喜番',
    libraries: [
      { name: '喜番剧场', entryTitle: /剧场|剧库/, entryId: /^discover$/, functionName: /^loadList$/, params: {} },
      { name: '喜番排行榜', entryTitle: /排行榜|榜单|热榜/, functionName: /loadRank/i, params: {} },
    ],
  },
  {
    // 河马入口：剧场(loadList)。无榜单入口。
    match: /hema|河马/i,
    platform: '河马',
    libraries: [
      { name: '河马剧场', entryTitle: /剧场|剧库/, entryId: /^discover$/, functionName: /^loadList$/, params: {} },
      { name: '河马排行榜', entryTitle: /排行榜|榜单|热榜/, functionName: /loadRank/i, params: {} },
    ],
  },
  {
    // 好看入口：短剧广场(loadList) / 榜单(loadRank)。
    match: /haokan|好看/i,
    platform: '好看',
    libraries: [
      { name: '好看剧场', entryTitle: [/剧场|剧库/, /短剧广场|广场/], entryId: /^discover$/, functionName: /^loadList$/, params: {} },
      { name: '好看排行榜', entryTitle: /排行榜|榜单|热榜/, entryId: /^rank$/, functionName: /^loadRank$/, params: {} },
    ],
  },
  {
    // 围观入口：剧库(loadList)。无榜单入口。
    match: /weiguan|围观/i,
    platform: '围观',
    libraries: [
      { name: '围观剧库', entryTitle: /剧库|剧场/, entryId: /^discover$/, functionName: /^loadList$/, params: {} },
      { name: '围观排行榜', entryTitle: /排行榜|榜单|热榜/, functionName: /loadRank/i, params: {} },
    ],
  },
  {
    // 星芽入口：剧场(loadList) / 榜单(loadRank)。
    match: /xingya|星芽/i,
    platform: '星芽',
    libraries: [
      { name: '星芽剧场', entryTitle: /剧场|剧库/, entryId: /^discover$/, functionName: /^loadList$/, params: {} },
      { name: '星芽排行榜', entryTitle: /排行榜|榜单|热榜/, entryId: /^ranking$/, functionName: /^loadRank$/, params: {} },
    ],
  },
];

function isExcludedEntry(entry) {
  if (!entry || typeof entry !== 'object') return true;
  const hay = [entry.title, entry.id, entry.functionName].filter(Boolean).join(' ');
  return EXCLUDED_ENTRY_RE.test(hay);
}

function testRe(re, value) {
  if (!re || value == null) return false;
  re.lastIndex = 0;
  return re.test(String(value));
}

/** 为一条预置库规则在入口列表里找入口：title（数组按序）> id > functionName。 */
function findEntry(entries, rule) {
  const usable = entries.filter((e) => !isExcludedEntry(e));
  const titleRes = Array.isArray(rule.entryTitle) ? rule.entryTitle : [rule.entryTitle];
  for (const re of titleRes) {
    const hit = usable.find((e) => testRe(re, e.title));
    if (hit) return hit;
  }
  if (rule.entryId) {
    const hit = usable.find((e) => testRe(rule.entryId, e.id));
    if (hit) return hit;
  }
  if (rule.functionName) {
    const hit = usable.find((e) => testRe(rule.functionName, e.functionName));
    if (hit) return hit;
  }
  return null;
}

/** 入口 params 默认值（排除页码/关键词），供调用入口函数时作底；预置固定值覆盖之。 */
function entryDefaultParams(entry) {
  const out = {};
  for (const p of Array.isArray(entry.params) ? entry.params : []) {
    if (!p || !p.name || p.value === undefined) continue;
    if (/^(page|keyword)$/i.test(p.name) || p.type === 'page') continue;
    out[p.name] = p.value;
  }
  return out;
}

/** 稳定哈希（FNV-1a），用于 key 里的 params 指纹。 */
function stableHash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function paramsFingerprint(params) {
  const sorted = {};
  for (const k of Object.keys(params).sort()) sorted[k] = params[k];
  return stableHash(JSON.stringify(sorted));
}

/**
 * 按预置口径生成库列表。未命中预置的入口不生成库；同名库去重（保留先出现者）。
 * @param {Array<{id:string,title:string,modules:Array<object>}>} modulesMeta
 * @returns {Array<{key,name,widgetId,platform,functionName,params,enabled,sort}>}
 */
function buildLibraries(modulesMeta) {
  const libraries = [];
  const seenNames = new Set();
  const seenKeys = new Set();
  let sort = 0;
  for (const meta of Array.isArray(modulesMeta) ? modulesMeta : []) {
    if (!meta || typeof meta !== 'object') continue;
    const preset = PLATFORM_PRESETS.find(
      (p) => testRe(p.match, meta.id) || testRe(p.match, meta.title),
    );
    if (!preset) continue;
    const entries = Array.isArray(meta.modules) ? meta.modules : [];
    for (const rule of preset.libraries) {
      if (seenNames.has(rule.name)) continue;
      const entry = findEntry(entries, rule);
      if (!entry) continue; // 有榜单入口才挂：无入口则不生成该库
      const params = { ...entryDefaultParams(entry), ...(rule.params || {}) };
      const widgetId = String(meta.id || '');
      const entryMark = String(entry.id || entry.functionName || entry.title || '');
      const key = `${widgetId}:${entryMark}:${paramsFingerprint(params)}`;
      if (seenKeys.has(key)) continue;
      seenNames.add(rule.name);
      seenKeys.add(key);
      libraries.push({
        key,
        name: rule.name,
        widgetId,
        platform: preset.platform,
        functionName: entry.functionName,
        params,
        enabled: true,
        sort: sort++,
      });
    }
  }
  return libraries;
}

// ---- Genres 映射 -----------------------------------------------------------

// 分类/题材类参数：按参数名或标题命中才提取（宁可少提取，不要错提取）。
const GENRE_PARAM_NAME_RE =
  /^(category|genre|theme|tag|tag_id|itype|content_type|story_setting|plot|style|subject)$/i;
const GENRE_PARAM_TITLE_RE = /题材|分类|情节|主题|风格/;
// 明确排除：页码/排序/受众/榜单/日期/体裁/状态/关键词等非题材维度。
const NON_GENRE_RE =
  /page|sort|order|audience|gender|rank|date|keyword|form|status|页码|排序|受众|偏好|榜单|日期|体裁|状态|关键词|男频|女频/i;

function isEnumParam(p) {
  if (!p || typeof p !== 'object') return false;
  if (/^(enum|enumeration)$/i.test(String(p.type || ''))) return true;
  return p.enumOptions !== undefined || p.options !== undefined || p.dynamicOptions !== undefined;
}

function dynamicFunctionName(p) {
  if (p.dynamicOptions && typeof p.dynamicOptions === 'object' && p.dynamicOptions.functionName) {
    return String(p.dynamicOptions.functionName);
  }
  if (typeof p.dynamicOptions === 'string' && p.dynamicOptions) return p.dynamicOptions;
  if (typeof p.enumOptions === 'string' && p.enumOptions) return p.enumOptions;
  return null;
}

function staticOptions(p) {
  const raw = Array.isArray(p.enumOptions) ? p.enumOptions : Array.isArray(p.options) ? p.options : null;
  if (!raw) return null;
  const out = [];
  for (const opt of raw) {
    if (!opt || typeof opt !== 'object') continue;
    const name = String(opt.title ?? opt.name ?? opt.label ?? '').trim();
    if (!name || opt.value === undefined || opt.value === null || opt.value === '') continue;
    if (/^全部/.test(name)) continue; // 「全部」不是题材
    out.push({ name, value: opt.value, paramName: p.name });
  }
  return out;
}

/**
 * 从入口 params 提取题材选项（映射 Emby Genres）。
 * 静态 enum -> [{ name, value, paramName }]；
 * 动态 enumOptions/dynamicOptions -> [{ dynamic:true, functionName, paramName }]（调用方去调函数取选项）。
 * 页码/排序/受众/榜单等参数不提取。
 */
function genreOptionsOf(entryMeta) {
  const out = [];
  const params = entryMeta && Array.isArray(entryMeta.params) ? entryMeta.params : [];
  for (const p of params) {
    if (!p || !p.name || !isEnumParam(p)) continue;
    const nameHit = GENRE_PARAM_NAME_RE.test(p.name);
    const titleHit = p.title != null && GENRE_PARAM_TITLE_RE.test(String(p.title));
    if (!nameHit && !titleHit) continue;
    if (NON_GENRE_RE.test(p.name) || (p.title != null && NON_GENRE_RE.test(String(p.title)))) continue;
    const fn = dynamicFunctionName(p);
    if (fn) {
      out.push({ dynamic: true, functionName: fn, paramName: p.name });
      continue;
    }
    const opts = staticOptions(p);
    if (opts) out.push(...opts);
  }
  return out;
}

module.exports = { PLATFORM_PRESETS, buildLibraries, genreOptionsOf };
