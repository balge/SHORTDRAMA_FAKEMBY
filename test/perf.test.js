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
