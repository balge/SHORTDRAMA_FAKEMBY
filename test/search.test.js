'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeTitle, stripSeasonSuffix, relevanceRank, mergeSearchResults } = require('../src/search');

test('normalizeTitle 去空格/标点并统一全半角', () => {
  assert.equal(normalizeTitle(' 花都 潜龙！'), '花都潜龙');
  assert.equal(normalizeTitle('ＡＢＣ１２３'), 'abc123');
  assert.equal(normalizeTitle('万妖·图录传（第二季）'), '万妖图录传第二季');
  assert.equal(normalizeTitle(null), '');
});

test('stripSeasonSuffix 剥季度后缀', () => {
  assert.equal(stripSeasonSuffix('万妖图录传第二季'), '万妖图录传');
  assert.equal(stripSeasonSuffix('万妖图录传 第3季'), '万妖图录传');
  assert.equal(stripSeasonSuffix('某剧（第十二部）'), '某剧');
  assert.equal(stripSeasonSuffix('Some Show S2'), 'Some Show');
  assert.equal(stripSeasonSuffix('Some Show Season 2'), 'Some Show');
  assert.equal(stripSeasonSuffix('花都潜龙'), '花都潜龙');
});

test('relevanceRank 精确=0、剥后缀精确=1.x、本体在前季度按序', () => {
  assert.equal(relevanceRank('万妖图录传', '万妖图录传'), 0);
  const base = relevanceRank('万妖图录传', '万妖图录传第二季');
  const s2 = relevanceRank('万妖图录传', '万妖图录传第二季');
  const s3 = relevanceRank('万妖图录传', '万妖图录传第三季');
  assert.ok(base >= 1 && base < 2);
  assert.ok(s2 < s3, '第二季应在第三季之前');
  assert.ok(relevanceRank('万妖图录传', '万妖图录传') < s2);
  // 长标题包含为强匹配，缺字模糊最靠后
  assert.ok(relevanceRank('花都潜龙', '花都潜龙之王者归来') < 5);
  assert.ok(relevanceRank('花都潜龙', '花都小龙') >= 5);
});

test('mergeSearchResults 精确排第一、多季本体在前季度按序', () => {
  const out = mergeSearchResults('万妖图录传', [
    {
      platform: '红果',
      items: [
        { title: '万妖图录传第三季', link: 'a3' },
        { title: '万妖图录传第二季', link: 'a2' },
        { title: '万妖图录传', link: 'a1' },
      ],
    },
    { platform: '抖音', items: [{ title: '万妖图录传', link: 'b1' }] },
  ]);
  assert.deepEqual(out.map((i) => i.link), ['a1', 'b1', 'a2', 'a3']);
  assert.deepEqual(out.map((i) => i.platform), ['红果', '抖音', '红果', '红果']);
});

test('mergeSearchResults 长标题包含保留、部分字模糊在有强匹配时被丢弃', () => {
  const out = mergeSearchResults('花都潜龙', [
    {
      platform: '七猫',
      items: [
        { title: '花都小龙', link: 'fuzzy' }, // 缺「潜」字
        { title: '花都潜龙之王者归来', link: 'long' },
        { title: '花都潜龙', link: 'exact' },
      ],
    },
  ]);
  assert.deepEqual(out.map((i) => i.link), ['exact', 'long']);
});

test('mergeSearchResults 无强匹配时保留全部按相关性排（不要搜不到）', () => {
  const out = mergeSearchResults('花都潜龙', [
    {
      platform: '河马',
      items: [
        { title: '花开富贵', link: 'x1' },
        { title: '花都小龙', link: 'x2' },
      ],
    },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].link, 'x2'); // 覆盖字更多者靠前
});

test('mergeSearchResults 2字短关键词不做强过滤只排序', () => {
  const out = mergeSearchResults('潜龙', [
    {
      platform: '星芽',
      items: [
        { title: '龙行天下', link: 's1' },
        { title: '潜龙', link: 's2' },
        { title: '潜行者', link: 's3' },
      ],
    },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[0].link, 's2');
});

test('mergeSearchResults 跨平台去重与 platform 标记、同级保持原顺序', () => {
  const out = mergeSearchResults('花都潜龙', [
    {
      platform: '红果',
      items: [
        { title: '花都潜龙', link: 'same' },
        { title: '花都潜龙', link: 'same' }, // 同平台同 link 去重
        { title: '花都潜龙外传', link: 'r2' },
      ],
    },
    {
      platform: '抖音',
      items: [
        { title: '花都潜龙', link: 'same' }, // 跨平台同 link 保留
        { title: '花都潜龙续集', link: 'd2' },
      ],
    },
  ]);
  assert.deepEqual(
    out.map((i) => i.platform + ':' + i.link),
    ['红果:same', '抖音:same', '红果:r2', '抖音:d2'],
  );
});

test('mergeSearchResults 空关键词/空输入不崩', () => {
  assert.deepEqual(mergeSearchResults('花都潜龙', []), []);
  assert.deepEqual(mergeSearchResults('花都潜龙', null), []);
  const out = mergeSearchResults('', [{ platform: '红果', items: [{ title: '任意剧', link: 'a' }] }]);
  assert.equal(out.length, 1);
  assert.equal(out[0].platform, '红果');
});
