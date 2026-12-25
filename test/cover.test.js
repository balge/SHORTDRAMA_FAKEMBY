'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../src/app');
const { placeholderPng, placeholderTag, shelfPng, bookshelfTag, sniffImageType, normalizePoster } = require('../src/cover');

let base, app, token, userId, tmp;
before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdf-cover-'));
  const moduleDir = path.join(tmp, 'modules');
  fs.mkdirSync(moduleDir);
  fs.copyFileSync(path.join(__dirname, 'fixtures/fixture-module.js'), path.join(moduleDir, 'fixture.js'));
  app = createApp({ dataDir: path.join(tmp, 'data'), panelPassword: 'panel-pw', moduleDir, serverName: '封面测试' });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + app.server.address().port;
  const login = await fetch(base + '/panel/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'panel-pw' }),
  });
  const cookie = login.headers.get('set-cookie');
  await fetch(base + '/panel/api/users', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ username: 'alice', password: 'pw123456' }),
  });
  const auth = await (await fetch(base + '/Users/AuthenticateByName', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ Username: 'alice', Pw: 'pw123456' }),
  })).json();
  token = auth.AccessToken; userId = auth.User.Id;
});
after(() => { app.server.close(); app.store.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const get = p => fetch(base + p, { headers: { 'x-emby-token': token } });

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isPng = buf => Buffer.isBuffer(buf) && buf.subarray(0, 8).equals(PNG_MAGIC);

test('生成图：竖版占位 PNG、tag 稳定', async () => {
  const png = await placeholderPng('红果<漫剧>&"', '红果');
  assert.ok(isPng(png), '占位封面应为 PNG');
  assert.ok(png.length > 1000);
  assert.equal(placeholderTag('红果漫剧', '红果'), placeholderTag('红果漫剧', '红果'));
  assert.notEqual(placeholderTag('红果漫剧', '红果'), placeholderTag('抖音真人剧', '抖音'));
});

test('图片魔数嗅探：octet-stream 也能认（围观 CDN）', () => {
  assert.equal(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg');
  assert.equal(sniffImageType(PNG_MAGIC), 'image/png');
  const heicHead = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from('ftypheic')]);
  assert.equal(sniffImageType(heicHead), 'image/heic');
  assert.equal(sniffImageType(Buffer.from('not an image at all')), '');
});

test('HEIC 海报转码：红果签名 HEIC 转 JPEG 后可嵌入', async () => {
  const heic = Buffer.from(fs.readFileSync(path.join(__dirname, 'fixtures/poster.heic.b64'), 'utf8'), 'base64');
  assert.equal(sniffImageType(heic), 'image/heic');
  const jpg = await normalizePoster(heic);
  assert.equal(sniffImageType(jpg), 'image/jpeg');
  assert.ok(jpg.length > 1000);
});

test('书架封面 style_shelf_1：1920×1080 PNG、HEIC 海报立架、无海报渐变兜底', async () => {
  const heic = Buffer.from(fs.readFileSync(path.join(__dirname, 'fixtures/poster.heic.b64'), 'utf8'), 'base64');
  const png = await shelfPng('红果漫剧', '红果', [heic, heic, heic, heic, heic]);
  assert.ok(isPng(png), '书架封面应为 PNG（Emby 客户端不支持 SVG）');
  const sharp = require('sharp');
  const meta = await sharp(png).metadata();
  assert.equal(meta.width, 1920);
  assert.equal(meta.height, 1080);
  const thumb = await shelfPng('红果漫剧', '红果', [heic], { width: 640 });
  assert.ok(isPng(thumb));
  assert.equal((await sharp(thumb).metadata()).width, 640);
  const bare = await shelfPng('好看排行榜', '好看', []);
  assert.ok(isPng(bare), '无海报也应有渐变书架 PNG，不空封面');
  const bad = await shelfPng('坏图库', '测试', [Buffer.from('garbage')]);
  assert.ok(isPng(bad), '坏海报应跳过不拖垮整图');
  assert.notEqual(bookshelfTag('红果漫剧', '红果', ['a']), bookshelfTag('红果漫剧', '红果', ['b']));
  assert.ok(bookshelfTag('红果漫剧', '红果', []).startsWith('shelf-png-'), 'tag 带 png 版本，旧 SVG 缓存失效');
});

test('Views 库条目带 Primary tag，库封面图片 200', async () => {
  const views = await (await get('/Users/' + userId + '/Views')).json();
  assert.ok(views.Items.length >= 1);
  for (const lib of views.Items) {
    assert.ok(lib.ImageTags && lib.ImageTags.Primary, lib.Name + ' 缺 Primary tag');
    const img = await get('/Items/' + lib.Id + '/Images/Primary?tag=' + lib.ImageTags.Primary + '&maxWidth=400');
    assert.equal(img.status, 200, lib.Name);
    // 客户端版库封面 JPEG 且尊重 maxWidth（此前恒发 1920 PNG 平均 930KB，首页慢主因）
    assert.equal(img.headers.get('content-type'), 'image/jpeg', lib.Name + ' 库封面应为 JPEG');
    assert.match(img.headers.get('cache-control') || '', /immutable/);
    const etag = img.headers.get('etag');
    assert.ok(etag, lib.Name + ' 应带 ETag');
    const buf = Buffer.from(await img.arrayBuffer());
    assert.ok(buf.length > 200, lib.Name + ' 图片过小');
    const sharp = require('sharp');
    assert.ok((await sharp(buf).metadata()).width <= 480, lib.Name + ' 应按 maxWidth 分档缩图');
    const cached = await fetch(base + '/Items/' + lib.Id + '/Images/Primary?maxWidth=400',
      { headers: { 'x-emby-token': token, 'if-none-match': etag } });
    assert.equal(cached.status, 304, lib.Name + ' ETag 命中应 304');
  }
  // 库详情按 Id 拉取同样带封面 tag
  const detail = await (await get('/Users/' + userId + '/Items/' + views.Items[0].Id)).json();
  assert.ok(detail.ImageTags.Primary);
});

test('Genres/剧集/搜索封面不空', async () => {
  const views = await (await get('/Users/' + userId + '/Views')).json();
  const lib = views.Items[0];
  const genres = await (await get('/Genres?ParentId=' + lib.Id)).json();
  for (const g of genres.Items) {
    assert.ok(g.ImageTags.Primary, g.Name);
    const img = await get('/Items/' + g.Id + '/Images/Primary');
    assert.equal(img.status, 200);
    assert.match(img.headers.get('content-type') || '', /^image\//);
    await img.arrayBuffer();
  }
  const list = await (await get('/Users/' + userId + '/Items?ParentId=' + lib.Id + '&Limit=10')).json();
  for (const it of list.Items) {
    assert.ok(it.ImageTags.Primary, it.Name);
    const img = await get('/Items/' + it.Id + '/Images/Primary');
    assert.equal(img.status, 200, it.Name);
    assert.match(img.headers.get('content-type') || '', /^image\//);
    await img.arrayBuffer();
  }
  const hints = await (await get('/Search/Hints?SearchTerm=' + encodeURIComponent('万妖'))).json();
  assert.ok(hints.SearchHints.length >= 1);
  assert.ok(hints.SearchHints.every(h => h.PrimaryImageTag));
});
