'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../src/app');

let base, app, token, userId, tmp;
before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdf-e2e-'));
  const moduleDir = path.join(tmp, 'modules');
  fs.mkdirSync(moduleDir);
  fs.copyFileSync(path.join(__dirname, 'fixtures/fixture-module.js'), path.join(moduleDir, 'fixture.js'));
  app = createApp({ dataDir: path.join(tmp, 'data'), panelPassword: 'panel-pw', moduleDir, serverName: '测试短剧' });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + app.server.address().port;
});
after(() => { app.server.close(); app.store.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

async function req(p, opts = {}) {
  const r = await fetch(base + p, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(token ? { 'x-emby-token': token } : {}), ...(opts.headers || {}) },
    redirect: 'manual',
  });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, headers: r.headers };
}

test('System/Info/Public 与未登录拦截', async () => {
  const info = await req('/System/Info/Public');
  assert.equal(info.status, 200);
  assert.equal(info.body.ServerName, '测试短剧');
  const denied = await req('/Users/x/Views');
  assert.equal(denied.status, 401);
});

test('面板登录建账号 + Emby 登录', async () => {
  const login = await req('/panel/api/login', { method: 'POST', body: JSON.stringify({ password: 'panel-pw' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie');
  assert.ok(cookie.includes('sdf_panel='));
  const created = await req('/panel/api/users', {
    method: 'POST', headers: { cookie }, body: JSON.stringify({ username: 'alice', password: 'pw123456' }),
  });
  assert.equal(created.status, 200);
  const auth = await req('/Users/AuthenticateByName', {
    method: 'POST', body: JSON.stringify({ Username: 'alice', Pw: 'pw123456' }),
  });
  assert.equal(auth.status, 200);
  token = auth.body.AccessToken;
  userId = auth.body.User.Id;
  assert.ok(token.startsWith('sess_'));
});

test('Views 含预置库且不含日历', async () => {
  const views = await req('/Users/' + userId + '/Views');
  assert.equal(views.status, 200);
  const names = views.body.Items.map(i => i.Name);
  assert.ok(names.length >= 1, names.join(','));
  assert.ok(!names.some(n => n.includes('日历')));
});

test('库列表/Genres 筛选/详情/120集/付费集', async () => {
  const views = await req('/Users/' + userId + '/Views');
  const lib = views.body.Items[0];
  const list = await req('/Users/' + userId + '/Items?ParentId=' + lib.Id + '&Limit=50');
  assert.equal(list.status, 200);
  assert.ok(list.body.Items.length >= 3);
  const first = list.body.Items.find(i => i.Name === '万妖图录传');
  assert.ok(first);
  // 翻页：TotalRecordCount 必须大于本页末尾，客户端才会继续拉下一页
  const page1 = await req('/Users/' + userId + '/Items?ParentId=' + lib.Id + '&StartIndex=0&Limit=2');
  assert.equal(page1.body.Items.length, 2);
  assert.ok(page1.body.TotalRecordCount > 2, 'total=' + page1.body.TotalRecordCount);
  const page2 = await req('/Users/' + userId + '/Items?ParentId=' + lib.Id + '&StartIndex=2&Limit=2');
  assert.equal(page2.body.Items.length, 2);
  assert.notEqual(page2.body.Items[0].Id, page1.body.Items[0].Id);

  const genres = await req('/Genres?ParentId=' + lib.Id);
  assert.equal(genres.status, 200);
  const xuanhuan = genres.body.Items.find(g => g.Name === '玄幻');
  if (xuanhuan) {
    const filtered = await req('/Users/' + userId + '/Items?ParentId=' + lib.Id + '&GenreIds=' + xuanhuan.Id);
    assert.ok(filtered.body.Items.every(i => i.Name.includes('万妖')));
    assert.ok(filtered.body.Items.length >= 2);
  }

  const detail = await req('/Users/' + userId + '/Items/' + first.Id);
  assert.equal(detail.body.ChildCount, 120);
  const seasons = await req('/Shows/' + first.Id + '/Seasons');
  assert.equal(seasons.body.Items[0].Name, '第 1 季');
  const eps = await req('/Shows/' + first.Id + '/Episodes?Limit=200');
  assert.equal(eps.body.TotalRecordCount, 120);
  assert.equal(eps.body.Items.length, 120);
  assert.ok(eps.body.Items[119].Name.includes('付费'));
  globalThis._first = first;
  globalThis._ep1 = eps.body.Items[0];
});

test('聚合搜索精确优先多季排序与无结果', async () => {
  const r = await req('/Users/' + userId + '/Items?SearchTerm=' + encodeURIComponent('万妖图录传'));
  assert.equal(r.body.Items[0].Name, '万妖图录传');
  assert.equal(r.body.Items[1].Name, '万妖图录传第二季');
  assert.ok(r.body.Items[0].Overview.includes('来源'));
  const none = await req('/Users/' + userId + '/Items?SearchTerm=' + encodeURIComponent('不存在的剧xyz'));
  assert.equal(none.body.Items.length, 0);
  const hints = await req('/Search/Hints?SearchTerm=' + encodeURIComponent('都市逆袭王'));
  assert.equal(hints.body.SearchHints[0].Name, '都市逆袭王');
});

test('PlaybackInfo 与 stream 302', async () => {
  const ep = globalThis._ep1;
  const info = await req('/Items/' + ep.Id + '/PlaybackInfo', { method: 'POST', body: '{}' });
  assert.equal(info.status, 200);
  assert.equal(info.body.MediaSources.length, 1);
  assert.equal(info.body.MediaSources[0].Container, 'mp4');
  const stream = await req('/Videos/' + ep.Id + '/stream?MediaSourceId=' + info.body.MediaSources[0].Id);
  assert.equal(stream.status, 302);
  assert.ok(stream.headers.get('location').endsWith('/ep1.mp4'));
  // SenPlayer 等播放器拉 stream 不带鉴权头，DirectStreamUrl 必须自带 api_key
  const direct = info.body.MediaSources[0].DirectStreamUrl;
  assert.ok(direct.includes('api_key='), direct);
  const noHeader = await fetch(direct.replace('/emby/', '/'), { redirect: 'manual' });
  assert.equal(noHeader.status, 302);
  // Path / TranscodingUrl 同样自带 api_key（不同客户端取不同字段）
  for (const f of ['Path', 'DirectStreamUrl', 'TranscodingUrl']) {
    assert.ok(info.body.MediaSources[0][f].includes('api_key='), f);
  }
  // 无 key 无头拉 stream 仍 401（鉴权不放松）
  const denied = await fetch(base + '/Videos/' + ep.Id + '/stream?MediaSourceId=' + info.body.MediaSources[0].Id,
    { redirect: 'manual' });
  assert.equal(denied.status, 401);
});

test('红果 data: 分片 m3u8 改写为带 key 分片端点（SenPlayer 401 回归）', async () => {
  const eps = await req('/Shows/' + globalThis._first.Id + '/Episodes?Limit=5');
  const ep2 = eps.body.Items[1];
  const info = await req('/Items/' + ep2.Id + '/PlaybackInfo', { method: 'POST', body: '{}' });
  assert.equal(info.status, 200);
  const direct = info.body.MediaSources[0].DirectStreamUrl;
  // 模拟 SenPlayer：不带任何鉴权头拉 DirectStreamUrl
  const pl = await fetch(direct);
  assert.equal(pl.status, 200);
  const text = await pl.text();
  assert.ok(text.includes('#EXTM3U'));
  assert.ok(!text.includes('data:'), 'playlist 不应再含 data: URI');
  const segUrls = [...text.matchAll(/(?:URI="|\n)(\/emby\/Videos\/[^"\n]+)/g)].map(m => m[1]);
  assert.ok(segUrls.length >= 3, text); // init + 2 分片
  for (const u of segUrls) {
    assert.ok(u.includes('api_key='), u);
    const seg = await fetch(base + u); // 无头
    assert.equal(seg.status, 200);
    assert.ok((await seg.arrayBuffer()).byteLength > 0);
    const noKey = await fetch(base + u.replace(/&api_key=[^&]+/, ''));
    assert.equal(noKey.status, 401);
  }
});

test('进度/收藏/已看/Resume/NextUp', async () => {
  const ep = globalThis._ep1;
  await req('/Sessions/Playing/Progress', { method: 'POST', body: JSON.stringify({ ItemId: ep.Id, PositionTicks: 300000000, RunTimeTicks: 600000000 }) });
  const fav = await req('/Users/' + userId + '/FavoriteItems/' + ep.Id, { method: 'POST', body: '{}' });
  assert.equal(fav.body.IsFavorite, true);
  const resume = await req('/Users/' + userId + '/Items/Resume');
  assert.ok(resume.body.Items.length >= 1);
  const next = await req('/Shows/NextUp');
  assert.ok(next.body.Items.length >= 1);
  assert.equal(next.body.Items[0].IndexNumber, 2);
  const played = await req('/Users/' + userId + '/PlayedItems/' + ep.Id, { method: 'POST', body: '{}' });
  assert.equal(played.body.Played, true);
});

test('NextSee 兼容：详情/选集带源、文件夹式浏览、剧 PlaybackInfo 非空', async () => {
  const first = globalThis._first;
  // 剧详情直接带 MediaSources/Path/MediaStreams（NextSee 据此判定可播放源）
  const detail = await req('/Users/' + userId + '/Items/' + first.Id +
    '?Fields=MediaSources,MediaStreams,Path,ChildCount');
  assert.equal(detail.status, 200);
  assert.equal(detail.body.Type, 'Series');
  assert.ok(Array.isArray(detail.body.MediaSources) && detail.body.MediaSources.length >= 1,
    'Series 详情应带 MediaSources');
  const ms = detail.body.MediaSources[0];
  assert.equal(ms.SupportsDirectPlay, true);
  assert.ok(ms.Path.includes('api_key='), ms.Path);
  assert.ok(ms.DirectStreamUrl.includes('/Videos/' + first.Id + '/stream'));
  assert.ok(detail.body.Path, '条目级 Path');
  assert.ok(detail.body.MediaStreams.some(s => s.Type === 'Video'));
  assert.ok(detail.body.MediaStreams.some(s => s.Type === 'Audio'));
  assert.equal(detail.body.ChildCount, 120);
  assert.equal(detail.body.RecursiveItemCount, 120);

  // 文件夹式浏览：ParentId=剧 -> 季，ParentId=季 -> 集（集带源）
  const seasons = await req('/Users/' + userId + '/Items?ParentId=' + first.Id +
    '&IncludeItemTypes=Season');
  assert.equal(seasons.body.Items.length, 1);
  assert.equal(seasons.body.Items[0].Type, 'Season');
  assert.equal(seasons.body.Items[0].ChildCount, 120);
  const seasonId = seasons.body.Items[0].Id;
  const epsByParent = await req('/Users/' + userId + '/Items?ParentId=' + seasonId +
    '&IncludeItemTypes=Episode&Limit=5');
  assert.equal(epsByParent.body.TotalRecordCount, 120);
  assert.equal(epsByParent.body.Items.length, 5);
  for (const ep of epsByParent.body.Items) {
    assert.ok(ep.MediaSources && ep.MediaSources.length >= 1, '选集条目应带 MediaSources');
    assert.ok(ep.MediaSources[0].DirectStreamUrl.includes('api_key='));
    assert.ok(ep.Path && ep.MediaStreams.length >= 2);
    assert.equal(ep.SeriesId, first.Id);
    assert.equal(ep.SeasonId, seasonId);
  }
  // SeriesId / SeasonId 查询形态
  const epsBySeries = await req('/Users/' + userId + '/Items?SeriesId=' + first.Id +
    '&IncludeItemTypes=Episode&Limit=3');
  assert.equal(epsBySeries.body.Items.length, 3);
  assert.ok(epsBySeries.body.Items[0].MediaSources.length >= 1);
  const epsBySeason = await req('/Items?SeasonId=' + seasonId + '&Limit=3');
  assert.equal(epsBySeason.body.Items.length, 3);

  // PlaybackInfo 对 Series ID：返回首集源不为空；Users 前缀变体也通
  const info = await req('/Items/' + first.Id + '/PlaybackInfo', { method: 'POST', body: '{}' });
  assert.equal(info.status, 200);
  assert.ok(info.body.MediaSources.length >= 1, 'Series PlaybackInfo 不应为空');
  assert.ok(info.body.MediaSources[0].DirectStreamUrl.includes('api_key='));
  assert.ok(info.body.PlaySessionId);
  const info2 = await req('/Users/' + userId + '/Items/' + globalThis._ep1.Id + '/PlaybackInfo',
    { method: 'POST', body: '{}' });
  assert.equal(info2.status, 200);
  assert.ok(info2.body.MediaSources.length >= 1);

  // 库列表 Fields=MediaSources 时条目带源；不带 Fields 不强塞（体积）
  const views = await req('/Users/' + userId + '/Views');
  const lib = views.body.Items[0];
  const withFields = await req('/Users/' + userId + '/Items?ParentId=' + lib.Id +
    '&Fields=MediaSources&Limit=2');
  assert.ok(withFields.body.Items[0].MediaSources.length >= 1);
});
