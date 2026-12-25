'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PLATFORM_PRESETS, buildLibraries, genreOptionsOf } = require('../src/presets');

// 仿九平台 WidgetMetadata 精简 fixture（含应排除的日历/待播/诊断/弹幕/搜索/播放资源入口）。
function fixtureMeta() {
  const page = { name: 'page', title: '页码', type: 'page' };
  return [
    {
      id: 'forward.hongguo.short-drama', title: '红果短剧',
      modules: [
        { id: 'catalog', title: '漫剧', functionName: 'loadList', params: [page, { name: 'genre', title: '题材', type: 'enumeration', value: 'all' }] },
        { id: 'human', title: '真人剧', functionName: 'loadHumanList', params: [page] },
        { id: 'human_rank', title: '真人剧榜单', functionName: 'loadHumanRankings', params: [page, { name: 'rank', title: '榜单', type: 'enumeration', value: 'human_hot_play' }] },
        { id: 'ai_playlet', title: 'AI剧官方榜单', functionName: 'loadAIRankings', params: [page, { name: 'rank', title: '榜单', type: 'enumeration', value: 'ai_playlet_hot_sc' }] },
        { id: 'upcoming', title: '待播新剧', functionName: 'loadUpcoming', params: [page] },
        { id: 'calendar', title: '追剧日历', functionName: 'loadCalendar', params: [page] },
        { id: 'hongguo_diagnostics', title: '红果诊断', functionName: 'loadDiagnostics', params: [] },
        { id: 'danmu', title: '弹幕', functionName: 'loadDanmu', params: [page] },
        { id: 'search', title: '搜索', functionName: 'search', params: [{ name: 'keyword', title: '关键词', type: 'input' }, page] },
        { id: 'loadResource', title: '播放资源', functionName: 'loadResource', params: [] },
      ],
    },
    {
      id: 'forward.meiyao.short-drama', title: '抖音短剧',
      modules: [
        { id: 'manga', title: '动漫漫剧', functionName: 'loadManga', params: [{ name: 'form', title: '体裁', type: 'enumeration', value: '602' }, page] },
        { id: 'latest', title: '最新上新', functionName: 'loadLatest', params: [{ name: 'sort', title: '排序', type: 'enumeration', value: '2' }, page] },
        { id: 'catalog', title: '筛选剧库', functionName: 'loadCatalog', params: [{ name: 'form', title: '体裁', type: 'enumeration', value: '0' }, page] },
        { id: 'hot', title: '官方热榜', functionName: 'loadHot', params: [page] },
        { id: 'hostlog', title: '抖音节点日志', functionName: 'loadHostLog', params: [page] },
      ],
    },
    {
      id: 'forward.huolong.short-drama', title: '火龙免费漫剧',
      modules: [{ id: 'discover', title: '漫剧库', functionName: 'loadList', params: [page] }],
    },
    {
      id: 'forward.qimao.short-drama', title: '七猫短剧',
      modules: [
        { id: 'discover', title: '发现', functionName: 'loadList', params: [page] },
        { id: 'tag_plot', title: '情节', functionName: 'loadTaggedList', params: [page, { name: 'tag_id', title: '情节', type: 'enumeration', value: '400' }] },
      ],
    },
    {
      id: 'forward.xifan.short-drama', title: '喜番短剧',
      modules: [{ id: 'discover', title: '剧场', functionName: 'loadList', params: [page] }],
    },
    {
      id: 'forward.hema.short-drama', title: '河马剧场',
      modules: [{ id: 'discover', title: '剧场', functionName: 'loadList', params: [page] }],
    },
    {
      id: 'forward.haokan.short-drama', title: '好看免费短剧',
      modules: [
        { id: 'discover', title: '短剧广场', functionName: 'loadList', params: [page] },
        { id: 'rank', title: '榜单', functionName: 'loadRank', params: [page] },
      ],
    },
    {
      id: 'forward.weiguan.short-drama', title: '围观短剧',
      modules: [{ id: 'discover', title: '剧库', functionName: 'loadList', params: [page] }],
    },
    {
      id: 'forward.xingya.short-drama', title: '星芽免费短剧',
      modules: [
        { id: 'discover', title: '剧场', functionName: 'loadList', params: [page] },
        { id: 'ranking', title: '榜单', functionName: 'loadRank', params: [page] },
      ],
    },
  ];
}

test('PLATFORM_PRESETS 覆盖九个平台', () => {
  assert.equal(PLATFORM_PRESETS.length, 9);
  assert.deepEqual(
    PLATFORM_PRESETS.map((p) => p.platform),
    ['红果', '抖音', '火龙', '七猫', '喜番', '河马', '好看', '围观', '星芽'],
  );
});

test('buildLibraries 生成定版预置库（有榜单才挂排行榜）', () => {
  const libs = buildLibraries(fixtureMeta());
  assert.deepEqual(libs.map((l) => l.name), [
    '红果漫剧', '红果真人剧', '红果总榜', '红果AI剧榜单',
    '抖音动漫漫剧', '抖音真人剧', '抖音最新上新', '抖音官方热榜',
    '火龙漫剧库',
    '七猫剧场', // 无榜单入口，不挂排行榜
    '喜番剧场',
    '河马剧场',
    '好看剧场', '好看排行榜',
    '围观剧库',
    '星芽剧场', '星芽排行榜',
  ]);
  for (const lib of libs) {
    assert.equal(lib.enabled, true);
    assert.ok(lib.key && lib.widgetId && lib.platform && lib.functionName);
  }
  assert.deepEqual(libs.map((l) => l.sort), libs.map((_, i) => i));
});

test('buildLibraries 排除日历/待播/诊断/弹幕/搜索/播放资源入口', () => {
  const libs = buildLibraries(fixtureMeta());
  const fns = libs.map((l) => l.functionName);
  for (const banned of ['loadCalendar', 'loadUpcoming', 'loadDiagnostics', 'loadDanmu', 'search', 'loadResource', 'loadHostLog']) {
    assert.ok(!fns.includes(banned), banned + ' 不应预置');
  }
});

test('漫剧/真人剧拆分：抖音真人剧固定 form=601、漫剧 form=602', () => {
  const libs = buildLibraries(fixtureMeta());
  const byName = Object.fromEntries(libs.map((l) => [l.name, l]));
  assert.equal(byName['抖音动漫漫剧'].params.form, '602');
  assert.equal(byName['抖音动漫漫剧'].functionName, 'loadManga');
  assert.equal(byName['抖音真人剧'].params.form, '601');
  assert.equal(byName['抖音真人剧'].functionName, 'loadCatalog');
  assert.equal(byName['抖音最新上新'].params.sort, '2');
  // 红果总榜退到真人剧榜单入口并带其 rank 默认值；AI 榜单不与总榜串台
  assert.equal(byName['红果总榜'].functionName, 'loadHumanRankings');
  assert.equal(byName['红果总榜'].params.rank, 'human_hot_play');
  assert.equal(byName['红果AI剧榜单'].params.rank, 'ai_playlet_hot_sc');
});

test('buildLibraries key 稳定、同名去重、未知平台不生成', () => {
  const meta = fixtureMeta();
  const a = buildLibraries(meta);
  const b = buildLibraries([...meta, ...meta]); // 同一平台重复出现
  assert.deepEqual(b.map((l) => l.key), a.map((l) => l.key));
  assert.equal(new Set(a.map((l) => l.key)).size, a.length);
  assert.deepEqual(buildLibraries([{ id: 'forward.unknown.x', title: '未知', modules: [{ id: 'discover', title: '剧场', functionName: 'loadList', params: [] }] }]), []);
  assert.deepEqual(buildLibraries(null), []);
  assert.deepEqual(buildLibraries([]), []);
});

test('genreOptionsOf 提取静态 enum 题材并排除全部/页码/排序/受众', () => {
  const entry = {
    id: 'discover', title: '剧场', functionName: 'loadList',
    params: [
      { name: 'page', title: '页码', type: 'page' },
      {
        name: 'category', title: '题材', type: 'enumeration', value: '0',
        enumOptions: [
          { title: '全部', value: '0' },
          { title: '都市', value: '1' },
          { title: '玄幻', value: '2' },
        ],
      },
      { name: 'sort', title: '排序', type: 'enumeration', value: '1', enumOptions: [{ title: '最新', value: '2' }] },
      { name: 'audience', title: '受众', type: 'enumeration', value: '0', enumOptions: [{ title: '男频', value: '1' }] },
      { name: 'keyword', title: '关键词', type: 'input' },
    ],
  };
  assert.deepEqual(genreOptionsOf(entry), [
    { name: '都市', value: '1', paramName: 'category' },
    { name: '玄幻', value: '2', paramName: 'category' },
  ]);
});

test('genreOptionsOf 动态 enumOptions 返回标记（dynamicOptions 与字符串函数名两种形态）', () => {
  const entry = {
    params: [
      { name: 'page', title: '页码', type: 'page' },
      { name: 'category', title: '题材', type: 'enumeration', value: '0', dynamicOptions: { functionName: 'loadCategoryOptions' } },
      { name: 'genre', title: '情节', type: 'enumeration', value: '0', enumOptions: 'loadOptions_discover_genre' },
      // 有静态兜底选项但同时是动态的，以动态为准
      { name: 'theme', title: '主题', type: 'enumeration', value: '0', enumOptions: [{ title: '全部', value: '0' }], dynamicOptions: { functionName: 'loadThemeOptions' } },
    ],
  };
  assert.deepEqual(genreOptionsOf(entry), [
    { dynamic: true, functionName: 'loadCategoryOptions', paramName: 'category' },
    { dynamic: true, functionName: 'loadOptions_discover_genre', paramName: 'genre' },
    { dynamic: true, functionName: 'loadThemeOptions', paramName: 'theme' },
  ]);
});

test('genreOptionsOf 宁可少提取：input 型分类、体裁/榜单参数不提取', () => {
  const entry = {
    params: [
      { name: 'category', title: '题材', type: 'input', value: '' }, // 围观形态
      { name: 'form', title: '体裁', type: 'enumeration', value: '0', enumOptions: [{ title: '漫剧', value: '602' }] },
      { name: 'rank', title: '榜单', type: 'enumeration', value: '1', dynamicOptions: { functionName: 'loadOptions_ranking_rank' } },
      { name: 'era', title: '背景', type: 'enumeration', value: '0', enumOptions: [{ title: '古代', value: '1' }] },
    ],
  };
  assert.deepEqual(genreOptionsOf(entry), []);
  assert.deepEqual(genreOptionsOf(null), []);
  assert.deepEqual(genreOptionsOf({}), []);
});
