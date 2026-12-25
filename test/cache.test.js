'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require('../src/store');
const { DataCache } = require('../src/cache');
const { createApp } = require('../src/app');
const { panelHtml } = require('../src/panel');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'sdf-cache-')); }

test('缓存命中/过期返旧后台刷新/手动刷新', async () => {
  const dir = tmpDir();
  const store = openStore(dir);
  let now = 1000000;
  const cache = new DataCache(store, { now: () => now });
  let calls = 0;
  const loader = async () => ({ n: ++calls });

  assert.deepEqual(await cache.fetch('list:a|1|{}', 'list', 1000, loader), { n: 1 });
  assert.deepEqual(await cache.fetch('list:a|1|{}', 'list', 1000, loader), { n: 1 }); // 新鲜命中
  assert.equal(calls, 1);
  assert.equal(cache.stats.hits, 1);

  now += 2000; // 过期：先返旧值，后台刷新
  assert.deepEqual(await cache.fetch('list:a|1|{}', 'list', 1000, loader), { n: 1 });
  assert.equal(cache.stats.stale, 1);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(await cache.fetch('list:a|1|{}', 'list', 1000, loader), { n: 2 });

  // 手动刷新强制拉新
  assert.deepEqual(await cache.fetch('list:a|1|{}', 'list', 1000, loader, { force: true }), { n: 3 });

  // 拉新失败保留旧值
  const bad = async () => { throw new Error('上游挂了'); };
  assert.deepEqual(await cache.fetch('list:a|1|{}', 'list', 1000, bad, { force: true }), { n: 3 });
  await assert.rejects(cache.fetch('list:missing', 'list', 1000, bad), /上游挂了/);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('缓存落盘重启不丢 + 容量淘汰', async () => {
  const dir = tmpDir();
  let store = openStore(dir);
  let cache = new DataCache(store, { maxEntries: 3, maxBytes: 1024 * 1024 });
  cache.put('list:a', 'list', [1, 2, 3], 60000);
  cache.put('detail:b', 'detail', { title: '剧' }, 60000);
  store.close();

  store = openStore(dir); // 重开同一 data 目录模拟重启
  cache = new DataCache(store, { maxEntries: 3, maxBytes: 1024 * 1024 });
  assert.deepEqual(cache.peek('list:a').value, [1, 2, 3]);
  assert.equal(cache.peek('detail:b').fresh, true);
  assert.equal(cache.status().entries, 2);

  cache.put('search:c', 'search', [], 60000);
  cache.put('search:d', 'search', [], 60000); // 超 3 条淘汰最久未用
  assert.equal(cache.status().entries, 3);
  assert.ok(cache.invalidate('search:') >= 1);
  assert.ok(cache.clear() >= 1);
  assert.equal(cache.status().entries, 0);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- 面板集成：封面路由 / UI / 缓存接口 ----------
let base, app, tmp, cookie;
before(async () => {
  tmp = tmpDir();
  const moduleDir = path.join(tmp, 'modules');
  fs.mkdirSync(moduleDir);
  fs.copyFileSync(path.join(__dirname, 'fixtures/fixture-module.js'), path.join(moduleDir, 'fixture.js'));
  app = createApp({ dataDir: path.join(tmp, 'data'), panelPassword: 'panel-pw', moduleDir, serverName: '测试短剧' });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + app.server.address().port;
  const login = await fetch(base + '/panel/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'panel-pw' }),
  });
  cookie = login.headers.get('set-cookie');
});
after(() => { app.server.close(); app.store.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('面板 UI 关键元素齐全', () => {
  const html = panelHtml('测试短剧');
  for (const marker of ['媒体库', '数据缓存', '模块包', 'Emby 账号', '导入自备模块',
    'coverUrl', '保存媒体库设置', '一键清理缓存', '刷新全部库', 'aspect-ratio:16/9']) {
    assert.ok(html.includes(marker), '缺少 UI 元素: ' + marker);
  }
});

test('面板库封面路由：登录态可拉 SVG，未登录拦截', async () => {
  const status = await (await fetch(base + '/panel/api/status', { headers: { cookie } })).json();
  assert.ok(status.libraries.length >= 1);
  assert.ok(status.cache && typeof status.cache.entries === 'number');
  const lib = status.libraries[0];
  assert.ok(lib.coverUrl.startsWith('/panel/api/libraries/'));

  const denied = await fetch(base + lib.coverUrl);
  assert.equal(denied.status, 401);

  const cover = await fetch(base + lib.coverUrl, { headers: { cookie } });
  assert.equal(cover.status, 200);
  assert.equal(cover.headers.get('content-type'), 'image/png');
  const png = Buffer.from(await cover.arrayBuffer());
  assert.ok(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), '面板封面应为 PNG');
});

test('面板缓存手动刷新与清理', async () => {
  const status = await (await fetch(base + '/panel/api/status', { headers: { cookie } })).json();
  const lib = status.libraries.find(l => l.enabled);
  const refreshed = await (await fetch(base + '/panel/api/cache/refresh', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ libraryKey: lib.key }),
  })).json();
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.results[0].ok, true);
  assert.ok(refreshed.results[0].total >= 1);
  assert.ok(refreshed.cache.entries >= 1);

  const afterStatus = await (await fetch(base + '/panel/api/status', { headers: { cookie } })).json();
  const same = afterStatus.libraries.find(l => l.key === lib.key);
  assert.ok(same.cachedAt, '刷新后应有列表缓存时间');

  const cleared = await (await fetch(base + '/panel/api/cache/clear', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
  })).json();
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cache.entries, 0);
});
