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

test('面板记住密码：勾选长效 cookie，未勾选会话级，页面含本地填充', async () => {
  const plain = await req('/panel/api/login', { method: 'POST', body: JSON.stringify({ password: 'panel-pw' }) });
  assert.ok(!/Max-Age=/i.test(plain.headers.get('set-cookie') || ''), '未勾选不应长效');
  const remembered = await req('/panel/api/login', {
    method: 'POST', body: JSON.stringify({ password: 'panel-pw', remember: true }),
  });
  assert.match(remembered.headers.get('set-cookie') || '', /Max-Age=2592000/);
  const out = await req('/panel/api/logout', { method: 'POST', body: '{}' });
  assert.match(out.headers.get('set-cookie') || '', /Max-Age=0/);
  const page = await req('/');
  assert.match(String(page.body), /记住密码/);
  assert.match(String(page.body), /sdf_panel_pw/);
  // 未登录：登录页可见、后台隐藏
  assert.match(String(page.body), /id="loginView" class="login-wrap">/);
  assert.match(String(page.body), /id="appView" style="display:none"/);
  // 长效 cookie 有效：服务端直接渲染后台，不展示登录界面
  const cookie = remembered.headers.get('set-cookie').split(';')[0];
  const authedPage = await req('/', { headers: { cookie } });
  assert.match(String(authedPage.body), /id="loginView" class="login-wrap" style="display:none"/);
  assert.match(String(authedPage.body), /id="appView" style="display:block"/);
  assert.match(String(authedPage.body), /window\._panelAuthed=true/);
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

test('组合建库：跨入口参数组合预览/创建/合并列表/编辑/删除', async () => {
  const login = await req('/panel/api/login', { method: 'POST', body: JSON.stringify({ password: 'panel-pw' }) });
  const cookie = login.headers.get('set-cookie');
  const status = await req('/panel/api/status', { headers: { cookie } });
  assert.ok(Array.isArray(status.body.builder) && status.body.builder.length >= 1, 'builder meta');
  const entryTitles = status.body.builder[0].entries.map(e => e.title);
  assert.ok(!entryTitles.some(t => t.includes('日历')), '日历入口不进构建器');
  const payload = {
    name: '玄幻精选', nameEn: 'FANTASY PICKS', sortMode: 'interleave', sort: 10,
    sources: [
      { widgetId: 'fixture.shortdrama', functionName: 'loadList', params: { category: 'xuanhuan' } },
      { widgetId: 'fixture.shortdrama', functionName: 'loadRank', params: {} },
    ],
  };
  const preview = await req('/panel/api/libraries/preview', {
    method: 'POST', headers: { cookie }, body: JSON.stringify(payload),
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body).slice(0, 200));
  assert.ok(preview.body.items.length >= 2);
  assert.ok(preview.body.cover.startsWith('data:image/png;base64,'));
  const created = await req('/panel/api/libraries/custom', {
    method: 'POST', headers: { cookie }, body: JSON.stringify(payload),
  });
  assert.equal(created.status, 200);
  const views = await req('/Users/' + userId + '/Views');
  const lib = views.body.Items.find(i => i.Name === '玄幻精选');
  assert.ok(lib, '自建库出现在 Views');
  const list = await req('/Users/' + userId + '/Items?ParentId=' + lib.Id + '&Limit=50');
  const names = list.body.Items.map(i => i.Name);
  assert.ok(names.includes('万妖图录传') && names.includes('山村小神医'), names.join(','));
  assert.equal(new Set(names).size, names.length, '合并去重');
  // 编辑改名+英文名
  const edited = await req('/panel/api/libraries/custom', {
    method: 'POST', headers: { cookie },
    body: JSON.stringify({ ...payload, id: created.body.id, name: '玄幻精选2', nameEn: 'FANTASY 2' }),
  });
  assert.equal(edited.status, 200);
  const views2 = await req('/Users/' + userId + '/Views');
  assert.ok(views2.body.Items.some(i => i.Name === '玄幻精选2'));
  // 删除
  const del = await req('/panel/api/libraries/custom/' + created.body.id, {
    method: 'DELETE', headers: { cookie },
  });
  assert.equal(del.status, 200);
  const views3 = await req('/Users/' + userId + '/Views');
  assert.ok(!views3.body.Items.some(i => i.Name.startsWith('玄幻精选')));
  // 非法来源拒绝
  const bad = await req('/panel/api/libraries/custom', {
    method: 'POST', headers: { cookie },
    body: JSON.stringify({ name: 'x', sources: [{ widgetId: 'fixture.shortdrama', functionName: 'loadCalendar', params: {} }] }),
  });
  assert.equal(bad.status, 400);
});

test('预置库编辑筛选：改参数+中英文名，库ID不变', async () => {
  const login = await req('/panel/api/login', { method: 'POST', body: JSON.stringify({ password: 'panel-pw' }) });
  const cookie = login.headers.get('set-cookie');
  const views = await req('/Users/' + userId + '/Views');
  const before = views.body.Items[0];
  const status = await req('/panel/api/status', { headers: { cookie } });
  const lib = status.body.libraries.find(l => l.id === before.Id);
  assert.ok(lib && Array.isArray(lib.sources) && lib.sources.length >= 1, '预置库带可编辑来源');
  const payload = {
    key: lib.key, name: lib.name, nameEn: 'EDITED EN', sortMode: 'interleave', sort: lib.sort,
    sources: [{ widgetId: 'fixture.shortdrama', functionName: 'loadList', params: { category: 'dushi' } }],
  };
  const preview = await req('/panel/api/libraries/preview', {
    method: 'POST', headers: { cookie }, body: JSON.stringify(payload),
  });
  assert.equal(preview.status, 200);
  assert.ok(preview.body.items.every(i => ['都市逆袭王', '山村小神医'].includes(i.title)),
    preview.body.items.map(i => i.title).join(','));
  const saved = await req('/panel/api/libraries/override', {
    method: 'POST', headers: { cookie }, body: JSON.stringify(payload),
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.id, before.Id, '库ID不变');
  const views2 = await req('/Users/' + userId + '/Views');
  const after = views2.body.Items.find(i => i.Id === before.Id);
  assert.ok(after, '编辑后库仍在且ID不变');
  const list = await req('/Users/' + userId + '/Items?ParentId=' + before.Id + '&Limit=50');
  assert.ok(list.body.Items.every(i => ['都市逆袭王', '山村小神医'].includes(i.Name)),
    list.body.Items.map(i => i.Name).join(','));
});

test('编辑回填一致性：status 来源原样回存不丢参数/入口/排序方式', async () => {
  const login = await req('/panel/api/login', { method: 'POST', body: JSON.stringify({ password: 'panel-pw' }) });
  const cookie = login.headers.get('set-cookie');
  const payload = {
    name: '回填验证', nameEn: 'REFILL CHECK', sortMode: 'concat', sort: 42,
    sources: [
      { widgetId: 'fixture.shortdrama', functionName: 'loadRank', entryTitle: '排行榜', params: {} },
      { widgetId: 'fixture.shortdrama', functionName: 'loadList', entryTitle: '剧场', params: { category: 'xuanhuan' } },
    ],
  };
  const created = await req('/panel/api/libraries/custom', {
    method: 'POST', headers: { cookie }, body: JSON.stringify(payload),
  });
  assert.equal(created.status, 200);
  const status = await req('/panel/api/status', { headers: { cookie } });
  const lib = status.body.libraries.find(l => l.customId === created.body.id);
  assert.ok(lib, '自建库在 status 里');
  // 模拟面板编辑回填后原样保存：字段逐项一致
  assert.equal(lib.name, '回填验证'); assert.equal(lib.nameEn, 'REFILL CHECK');
  assert.equal(lib.sortMode, 'concat'); assert.equal(lib.sort, 42);
  assert.deepEqual(lib.sources.map(s => [s.widgetId, s.functionName, s.entryTitle, s.params]),
    payload.sources.map(s => [s.widgetId, s.functionName, s.entryTitle, s.params]),
    '多来源顺序/入口/参数完整回填');
  const resaved = await req('/panel/api/libraries/custom', {
    method: 'POST', headers: { cookie },
    body: JSON.stringify({ id: created.body.id, name: lib.name, nameEn: lib.nameEn,
      sortMode: lib.sortMode, sort: lib.sort, sources: lib.sources }),
  });
  assert.equal(resaved.status, 200);
  const status2 = await req('/panel/api/status', { headers: { cookie } });
  const lib2 = status2.body.libraries.find(l => l.customId === created.body.id);
  assert.deepEqual(lib2.sources, lib.sources, '重开编辑来源不变');
  assert.equal(lib2.sortMode, 'concat');
  await req('/panel/api/libraries/custom/' + created.body.id, { method: 'DELETE', headers: { cookie } });
  // 面板弹窗与回填逻辑存在（居中弹窗、已保存值保留、entryTitle 随 payload）
  const page = await req('/');
  const html = String(page.body);
  assert.match(html, /builderModal/); assert.match(html, /align-items:center;justify-content:center/);
  assert.match(html, /setSavedValue/); assert.match(html, /entryTitle:opt\?opt\.dataset\.title/);
  assert.match(html, /max-height:calc\(100dvh/);
  // 内嵌脚本语法有效（转义错误会让整个面板 JS 失效）
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
});

test('组合建库：抖音分类短剧 category 是选择框（旧包面板侧适配）', async () => {
  app.runtime.loadSource(`
    const WidgetMetadata = { id: 'forward.meiyao.short-drama', title: '抖音短剧', version: '2.0.8',
      modules: [
        { id: 'catalog', title: '筛选剧库', functionName: 'loadCatalog', params: [
          { name: 'genre', title: '情节', type: 'enumeration', value: '0',
            enumOptions: [{ title: '全部情节', value: '0' }],
            dynamicOptions: { functionName: 'loadOptions_catalog_genre' } } ] },
        { id: 'discover', title: '分类短剧', functionName: 'loadList', params: [
          { name: 'category', title: '分类', type: 'input', value: '' } ] },
      ] };
    async function loadCatalog() { return []; }
    async function loadList() { return []; }
    async function loadOptions_catalog_genre() {
      return [{ title: '全部情节', value: '0' }, { title: '逆袭', value: '101' }];
    }
  `, { file: 'douyin-fixture.js' });
  const login = await req('/panel/api/login', { method: 'POST', body: JSON.stringify({ password: 'panel-pw' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const status = await req('/panel/api/status', { headers: { cookie } });
  const douyin = status.body.builder.find(m => m.widgetId === 'forward.meiyao.short-drama');
  const discover = douyin.entries.find(e => e.functionName === 'loadList');
  const category = discover.params.find(p => p.name === 'category');
  assert.equal(category.type, 'enumeration');
  assert.equal(category.dynamic, 'loadOptions_catalog_genre');
  assert.deepEqual(category.options, [{ title: '全部分类', value: '' }]);
  const opts = await req('/panel/api/builder/options', {
    method: 'POST', headers: { cookie },
    body: JSON.stringify({ widgetId: 'forward.meiyao.short-drama',
      functionName: 'loadList', entryTitle: '分类短剧', paramName: 'category' }),
  });
  assert.equal(opts.body.ok, true);
  assert.deepEqual(opts.body.options[0], { title: '全部分类', value: '' });
  assert.ok(opts.body.options.some(o => o.title === '逆袭' && o.value === '101'));
  // 面板必须动态优先：有静态兜底 options 时也不能跳过动态拉取，
  // 否则下拉只剩「全部分类」一项（2026-12-26 真机 bug）
  const page = await req('/');
  const html = String(page.body);
  assert.match(html, /loadDynOptions\(s3,lab,m,e,pp,0\)/);
  assert.ok(html.indexOf('if(pp.dynamic)') < html.indexOf('else if(pp.options||'),
    '动态分支必须排在静态 options 分支之前');
  assert.match(html, /选项加载失败/);
  app.runtime.remove('forward.meiyao.short-drama'); // 不污染后续用例的库列表
});

test('删除历史库：预置/候选库删除后不再列出，围观参数对齐选择框', async () => {
  app.runtime.loadSource(`
    const WidgetMetadata = { id: 'forward.weiguan.short-drama', title: '围观短剧', version: '1.0.5',
      modules: [
        { id: 'discover', title: '剧库', functionName: 'loadList', params: [
          { name: 'category', title: '题材', type: 'input', value: '' },
          { name: 'audience', title: '受众', type: 'input', value: '全部' },
          { name: 'shortPlayType', title: '剧种', type: 'input', value: '' },
          { name: 'order', title: '排序', type: 'input', value: '最新' } ] },
      ] };
    async function loadList() { return []; }
  `, { file: 'weiguan-fixture.js' });
  const login = await req('/panel/api/login', { method: 'POST', body: JSON.stringify({ password: 'panel-pw' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const status = await req('/panel/api/status', { headers: { cookie } });
  const weiguan = status.body.builder.find(m => m.widgetId === 'forward.weiguan.short-drama');
  const params = Object.fromEntries(weiguan.entries[0].params.map(p => [p.name, p]));
  assert.equal(params.audience.type, 'enumeration');
  assert.deepEqual(params.audience.options.map(o => o.value), ['全部', '男频', '女频']);
  assert.equal(params.order.type, 'enumeration');
  assert.ok(params.order.options.some(o => o.value === '最多收藏'));
  assert.equal(params.shortPlayType.type, 'enumeration');
  assert.equal(params.category.type, 'input', '题材是自由词保持输入框');
  // 删除候选库后不再列出，组合建库入口仍在
  const cand = status.body.libraries.find(l => l.widgetId === 'forward.weiguan.short-drama' && !l.custom);
  assert.ok(cand, '候选库存在');
  const del = await req('/panel/api/libraries/delete', {
    method: 'POST', headers: { cookie }, body: JSON.stringify({ key: cand.key }),
  });
  assert.equal(del.body.ok, true);
  const status2 = await req('/panel/api/status', { headers: { cookie } });
  assert.ok(!status2.body.libraries.some(l => l.key === cand.key), '删除后不再列出');
  assert.ok(status2.body.builder.some(m => m.widgetId === 'forward.weiguan.short-drama'),
    '组合建库入口候选仍可重新创建');
  app.runtime.remove('forward.weiguan.short-drama');
});
