'use strict';
// 下一集预加载回归：Playing 触发、季末跨季、无下一集不触发、开关关闭、去重。
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../src/app');

const MODULE = `
const WidgetMetadata = { id: 'fixture.preload', title: '预加载测试', version: '1.0.0', author: 't',
  modules: [{ id: 'discover', title: '剧场', functionName: 'loadList', params: [{ name: 'page', title: '页码', type: 'page' }] }],
  search: { title: '搜索', functionName: 'search' } };
async function loadList() {
  return [{ id: 's1', title: '跨季剧', mediaType: 'tv', link: 'fixture://s1',
    posterPath: 'https://example.com/p.jpg' }];
}
async function search() { return loadList(); }
async function loadDetail() {
  const eps = [
    { season: 1, episode: 1 }, { season: 1, episode: 2 },
    { season: 2, episode: 1 }, { season: 2, episode: 2 },
  ].map((e, i) => ({ id: 's1:' + (i + 1), title: '第' + (i + 1) + '集',
    episode: e.episode, episodeNumber: i + 1, season: e.season,
    link: 'fixture://s1', mediaType: 'tv' }));
  return { id: 's1', title: '跨季剧', mediaType: 'tv', link: 'fixture://s1', episodeItems: eps };
}
async function loadResource(params = {}) {
  const ep = params.episode || params.episodeNumber || 1;
  return [{ name: '线路', url: 'https://example.com/video/ep' + ep + '.mp4' }];
}
`;

let app, base, token, seriesId, epIds;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdf-preload-'));

async function api(p, opts = {}) {
  const r = await fetch(base + p, {
    method: opts.method || 'GET',
    headers: { 'content-type': 'application/json', 'x-emby-token': token, ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: r.status, body, headers: r.headers };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(50); }
  return fn();
}

before(async () => {
  const moduleDir = path.join(tmp, 'modules');
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(path.join(moduleDir, 'preload-fixture.js'), MODULE);
  app = createApp({ dataDir: path.join(tmp, 'data'), panelPassword: 'panel-pw', moduleDir, serverName: '测试短剧' });
  app.store.createUser('u', 'pw');
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + app.server.address().port + '/emby';
  const auth = await (await fetch(base + '/Users/AuthenticateByName', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ Username: 'u', Pw: 'pw' }),
  })).json();
  token = auth.AccessToken;
  const views = await api('/Users/' + auth.User.Id + '/Views');
  const libId = views.body.Items[0].Id;
  const items = await api('/Users/' + auth.User.Id + '/Items?ParentId=' + libId + '&Limit=10');
  seriesId = items.body.Items[0].Id;
  const eps = await api('/Shows/' + seriesId + '/Episodes?Limit=10');
  epIds = eps.body.Items.map(i => i.Id);
  assert.equal(epIds.length, 4);
  // 选集打开会预取前 2 集，等它跑完再测，避免干扰计数
  await waitFor(() => !app.preloadState.active);
  await sleep(300);
});
after(() => { app.server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('Sessions/Playing 触发下一集预加载，季末跨季', async () => {
  const before1 = app.preloadState.triggered;
  // 播第 2 集（第一季季末）-> 应预加载第 3 集（第二季首集）
  await api('/Sessions/Playing', { method: 'POST', body: { ItemId: epIds[1], PositionTicks: 0 } });
  assert.ok(await waitFor(() => app.preloadState.last.some(r => r.fromEp === 2 && r.toEp === 3)),
    '应记录 2->3 预加载');
  const rec = app.preloadState.last.find(r => r.fromEp === 2);
  assert.equal(rec.season, 2, '跨到第二季');
  assert.equal(rec.status, '完成');
  assert.ok(app.preloadState.triggered > before1);
});

test('同集重复 Playing 去重，不重复触发', async () => {
  const t = app.preloadState.triggered;
  await api('/Sessions/Playing', { method: 'POST', body: { ItemId: epIds[1], PositionTicks: 100 } });
  await api('/Sessions/Playing/Progress', { method: 'POST', body: { ItemId: epIds[1], PositionTicks: 200 } });
  await sleep(400);
  assert.equal(app.preloadState.triggered, t);
});

test('最后一集无下一集不触发', async () => {
  const t = app.preloadState.triggered;
  const n = app.preloadState.last.length;
  await api('/Sessions/Playing', { method: 'POST', body: { ItemId: epIds[3], PositionTicks: 0 } });
  await sleep(500);
  assert.equal(app.preloadState.triggered, t);
  assert.equal(app.preloadState.last.length, n);
});

test('切到已预加载集计命中', async () => {
  const hits = app.preloadState.hits;
  await api('/Items/' + epIds[2] + '/PlaybackInfo', { method: 'POST', body: {} });
  assert.ok(app.preloadState.hits > hits, '命中计数应增加');
});

test('预加载限速足够快且切集转前台不限速', async () => {
  // 800KB/s 让 13.5MB 下一集下了 32.7s（真机），切集时没下完等于没预加载
  assert.ok(app.preloadCaps.active >= 8 * 1024 * 1024, '播放中预加载上限至少 8MB/s');
  assert.ok(app.preloadCaps.idle >= app.preloadCaps.active);
  const job = { background: true, done: false };
  app.mediaJobs.set(app.mediaFileOf(epIds[2]), job);
  try {
    await api('/Items/' + epIds[2] + '/PlaybackInfo', { method: 'POST', body: {} });
    assert.equal(job.background, false, 'PlaybackInfo 应把后台预加载任务转前台');
  } finally {
    app.mediaJobs.delete(app.mediaFileOf(epIds[2]));
  }
});

test('面板开关关闭后不预加载且落盘', async () => {
  const login = await fetch(base.replace('/emby', '') + '/panel/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'panel-pw' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const off = await fetch(base.replace('/emby', '') + '/panel/api/preload', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal((await off.json()).enabled, false);
  assert.equal(app.store.configGet('preloadNext').enabled, false);
  const t = app.preloadState.triggered;
  await api('/Sessions/Playing', { method: 'POST', body: { ItemId: epIds[0], PositionTicks: 0 } });
  await sleep(500);
  assert.equal(app.preloadState.triggered, t, '关闭后不触发');
  const status = await (await fetch(base.replace('/emby', '') + '/panel/api/status',
    { headers: { cookie } })).json();
  assert.equal(status.preload.enabled, false);
  assert.ok(Array.isArray(status.preload.last));
});
