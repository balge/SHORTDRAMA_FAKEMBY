'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../src/app');
const { placeholderSvg, placeholderTag, bookshelfSvg, bookshelfTag } = require('../src/cover');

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

test('生成图：竖版 SVG、转义、tag 稳定', () => {
  const svg = placeholderSvg('红果<漫剧>&"', '红果');
  assert.ok(svg.startsWith('<svg'));
  assert.ok(svg.includes('width="600" height="900"'));
  assert.ok(!svg.includes('<漫剧>'));
  assert.equal(placeholderTag('红果漫剧', '红果'), placeholderTag('红果漫剧', '红果'));
  assert.notEqual(placeholderTag('红果漫剧', '红果'), placeholderTag('抖音真人剧', '抖音'));
});

test('书架封面 style_shelf_1：1920×1080 虚化底+黑遮罩+左上标题+底栏五海报', () => {
  const posters = Array.from({ length: 5 }, (_, i) => 'data:image/jpeg;base64,AAAA' + i);
  const svg = bookshelfSvg('红果漫剧', '红果', posters);
  assert.ok(svg.includes('width="1920" height="1080"'));
  assert.ok(svg.includes('feGaussianBlur'));
  assert.ok(svg.includes('opacity="0.3"'));
  assert.ok(svg.includes('红果漫剧'));
  assert.ok(svg.includes('SHORT DRAMA'));
  assert.equal((svg.match(/clipPath/g) || []).length, 10); // 五格圆角裁剪（开闭各一）
  for (const p of posters) assert.ok(svg.includes(p));
  const bare = bookshelfSvg('红果漫剧', '红果', []);
  assert.ok(!bare.includes('<image'));
  assert.ok(bare.includes('红果漫剧'));
  assert.notEqual(bookshelfTag('红果漫剧', '红果', ['a']), bookshelfTag('红果漫剧', '红果', ['b']));
  assert.equal(bookshelfSvg('红果漫剧', '红果', []), bare, '同库生成图应确定一致');
});

test('Views 库条目带 Primary tag，库封面图片 200', async () => {
  const views = await (await get('/Users/' + userId + '/Views')).json();
  assert.ok(views.Items.length >= 1);
  for (const lib of views.Items) {
    assert.ok(lib.ImageTags && lib.ImageTags.Primary, lib.Name + ' 缺 Primary tag');
    const img = await get('/Items/' + lib.Id + '/Images/Primary?tag=' + lib.ImageTags.Primary + '&maxWidth=400');
    assert.equal(img.status, 200, lib.Name);
    assert.match(img.headers.get('content-type') || '', /^image\//);
    const buf = Buffer.from(await img.arrayBuffer());
    assert.ok(buf.length > 200, lib.Name + ' 图片过小');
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
