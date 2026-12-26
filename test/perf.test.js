'use strict';
// 详情慢回归：热缓存详情曾因逐集写库（500 集=500 次 fsync）慢到数秒。
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { createApp } = require('../src/app');

let base, app, token, userId, tmp, seriesId;
before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdf-perf-'));
  const moduleDir = path.join(tmp, 'modules');
  fs.mkdirSync(moduleDir);
  fs.copyFileSync(path.join(__dirname, 'fixtures/fixture-module.js'), path.join(moduleDir, 'fixture.js'));
  app = createApp({ dataDir: path.join(tmp, 'data'), panelPassword: 'panel-pw', moduleDir, serverName: '测试短剧' });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + app.server.address().port;
  app.store.createUser('alice', 'pw123456');
  const auth = await (await fetch(base + '/Users/AuthenticateByName', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ Username: 'alice', Pw: 'pw123456' }),
  })).json();
  token = auth.AccessToken; userId = auth.User.Id;
  const views = await req('/Users/' + userId + '/Views');
  const list = await req('/Users/' + userId + '/Items?ParentId=' + views.body.Items[0].Id + '&Limit=50');
  seriesId = list.body.Items.find(i => i.Name === '万妖图录传').Id;
});
after(() => { app.server.close(); app.store.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

async function req(p, opts = {}) {
  const r = await fetch(base + p, {
    ...opts,
    headers: { ...(token ? { 'x-emby-token': token } : {}), ...(opts.headers || {}) },
  });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, headers: r.headers };
}

test('SQLite WAL 模式开启（写不再逐笔 fsync）', () => {
  const mode = app.store.db.prepare('PRAGMA journal_mode').get();
  assert.equal(Object.values(mode)[0], 'wal');
});

test('重复打开详情不重复注册分集（指纹跳过+批量事务）', async () => {
  let bulkCalls = 0;
  const orig = app.store.putItems;
  app.store.putItems = recs => { bulkCalls++; return orig(recs); };
  try {
    await req('/Users/' + userId + '/Items/' + seriesId); // 冷：注册一次
    const afterCold = bulkCalls;
    await req('/Users/' + userId + '/Items/' + seriesId);
    await req('/Shows/' + seriesId + '/Seasons');
    await req('/Shows/' + seriesId + '/Episodes?Limit=200');
    assert.equal(bulkCalls, afterCold, '热缓存详情不应再写分集注册表');
  } finally { app.store.putItems = orig; }
});

test('选集分页先切片、字段精简、总数完整', async () => {
  const page = await req('/Shows/' + seriesId + '/Episodes?StartIndex=100&Limit=10');
  assert.equal(page.body.TotalRecordCount, 120);
  assert.equal(page.body.Items.length, 10);
  assert.equal(page.body.Items[0].IndexNumber, 101);
  assert.equal(page.body.Items[0].Genres, undefined);
  assert.ok(page.body.Items[0].ImageTags.Primary);
  const all = await req('/Shows/' + seriesId + '/Episodes?Limit=500');
  assert.equal(all.body.Items.length, 120);
});

test('大 JSON 响应 gzip', async () => {
  const r = await fetch(base + '/Shows/' + seriesId + '/Episodes?Limit=500', {
    headers: { 'x-emby-token': token, 'accept-encoding': 'gzip' },
  });
  // fetch 会自动解压；用 raw 请求验证 content-encoding
  const http = require('http');
  const raw = await new Promise((resolve, reject) => {
    http.get(base + '/Shows/' + seriesId + '/Episodes?Limit=500',
      { headers: { 'x-emby-token': token, 'accept-encoding': 'gzip' } }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ headers: res.headers, buf: Buffer.concat(chunks) }));
      }).on('error', reject);
  });
  assert.equal(raw.headers['content-encoding'], 'gzip');
  const body = JSON.parse(zlib.gunzipSync(raw.buf).toString('utf8'));
  assert.equal(body.TotalRecordCount, 120);
  assert.ok(r.status === 200);
});

test('缓存内存层命中不读 SQLite 解析大 JSON', async () => {
  const { DataCache } = require('../src/cache');
  const c = new DataCache(app.store);
  await c.fetch('perf:mem', 'list', 60000, async () => ({ items: [1, 2, 3] }));
  const orig = app.store.cacheGet;
  let reads = 0;
  app.store.cacheGet = k => { reads++; return orig(k); };
  try {
    assert.deepEqual((await c.fetch('perf:mem', 'list', 60000, async () => ({ items: [] }))).items, [1, 2, 3]);
    assert.equal(reads, 0, '内存命中不应再读库');
  } finally { app.store.cacheGet = orig; }
});

test('不完整结果不落缓存（搜索超时平台不污染）', async () => {
  const { DataCache } = require('../src/cache');
  const c = new DataCache(app.store);
  let n = 0;
  const loader = async () => ({ items: [++n], complete: n > 1 });
  const opt = { shouldCache: v => v.complete };
  assert.equal((await c.fetch('perf:partial', 'search', 60000, loader, opt)).complete, false);
  assert.equal((await c.fetch('perf:partial', 'search', 60000, loader, opt)).complete, true);
  assert.equal((await c.fetch('perf:partial', 'search', 60000, loader, opt)).items[0], 2, '完整结果才命中缓存');
});

test('全量预热跑完并记录状态', async () => {
  const st = await app.warmHomepage('test');
  assert.equal(st.running, false);
  assert.ok(st.libsTotal >= 1 && st.libsDone === st.libsTotal);
  assert.ok(st.lastAt > 0);
});

test('冷解析慢时 PlaybackInfo 快速返回合成源，stream 等同一任务', async () => {
  const eps = await req('/Shows/' + seriesId + '/Episodes?StartIndex=2&Limit=1');
  const ep = eps.body.Items[0];
  assert.equal(ep.IndexNumber, 3);
  const t0 = Date.now();
  const info = await req('/Items/' + ep.Id + '/PlaybackInfo', { method: 'POST', body: '{}' });
  const ms = Date.now() - t0;
  assert.equal(info.status, 200);
  assert.ok(ms < 1000, '容器已知时 PlaybackInfo 应零等待合成源，实际 ' + ms + 'ms');
  assert.ok(info.body.MediaSources[0].DirectStreamUrl.includes('/stream'));
  const r = await fetch(info.body.MediaSources[0].DirectStreamUrl, { redirect: 'manual' });
  assert.equal(r.status, 302, 'stream 应等解析完成并跳转真实地址');
});

test('keep-alive 长连接开启', () => {
  assert.ok(app.server.keepAliveTimeout >= 60000);
});

test('预加载缓存命中 PlaybackInfo 零解析带 Size，响应带 content-length', async () => {
  const eps = await req('/Shows/' + seriesId + '/Episodes?StartIndex=4&Limit=1');
  const ep = eps.body.Items[0];
  const file = app.mediaFileOf(ep.Id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(123456, 1));
  const t0 = Date.now();
  const info = await req('/Items/' + ep.Id + '/PlaybackInfo', { method: 'POST', body: '{}' });
  assert.ok(Date.now() - t0 < 500, '缓存命中应立即返回');
  assert.equal(info.body.MediaSources[0].Size, 123456, '源应带 Size 免播放器探流');
  assert.ok(Number(info.headers.get('content-length')) > 0, '响应应带 content-length');
  const r = await fetch(info.body.MediaSources[0].DirectStreamUrl, { headers: { range: 'bytes=0-99' } });
  assert.equal(r.status, 206);
  assert.match(r.headers.get('cache-control') || '', /max-age=/, '明文缓存应允许客户端缓存');
  await r.arrayBuffer();
});
