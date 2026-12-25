'use strict';
// TRUST_PROXY 回归：反代后绝对 URL 用 https，默认关时转发头不生效（防伪造）。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../src/app');

async function startApp(t, opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdf-proxy-'));
  const moduleDir = path.join(tmp, 'modules');
  fs.mkdirSync(moduleDir);
  fs.copyFileSync(path.join(__dirname, 'fixtures/fixture-module.js'), path.join(moduleDir, 'fixture.js'));
  const app = createApp({ dataDir: path.join(tmp, 'data'), panelPassword: 'panel-pw', moduleDir, ...opts });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  t.after(() => { app.server.close(); app.store.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  return 'http://127.0.0.1:' + app.server.address().port;
}

async function loginAndEpisode(base, headers = {}) {
  const login = await fetch(base + '/panel/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ password: 'panel-pw' }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie');
  await fetch(base + '/panel/api/users', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ username: 'alice', password: 'pw123456' }),
  });
  const auth = await (await fetch(base + '/Users/AuthenticateByName', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ Username: 'alice', Pw: 'pw123456' }),
  })).json();
  const h = { 'x-emby-token': auth.AccessToken, ...headers };
  const views = await (await fetch(base + '/Users/' + auth.User.Id + '/Views', { headers: h })).json();
  const list = await (await fetch(base + '/Users/' + auth.User.Id + '/Items?ParentId=' + views.Items[0].Id, { headers: h })).json();
  const eps = await (await fetch(base + '/Shows/' + list.Items[0].Id + '/Episodes', { headers: h })).json();
  const info = await (await fetch(base + '/Items/' + eps.Items[0].Id + '/PlaybackInfo', {
    method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: '{}',
  })).json();
  return { cookie, info };
}

test('TRUST_PROXY 开：LocalAddress 与 DirectStreamUrl 用 https 转发头', async (t) => {
  const base = await startApp(t, { trustProxy: true });
  const fwd = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'example.com' };
  const pub = await (await fetch(base + '/System/Info/Public', { headers: fwd })).json();
  assert.equal(pub.LocalAddress, 'https://example.com');
  const { cookie, info } = await loginAndEpisode(base, fwd);
  assert.ok(cookie.includes('; Secure'), cookie);
  assert.ok(info.MediaSources[0].DirectStreamUrl.startsWith('https://example.com/emby/Videos/'),
    info.MediaSources[0].DirectStreamUrl);
  assert.equal(info.MediaSources[0].Path, info.MediaSources[0].DirectStreamUrl);
});

test('TRUST_PROXY 默认关：转发头被忽略，局域网直连不变', async (t) => {
  const base = await startApp(t);
  const fwd = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example.com' };
  const pub = await (await fetch(base + '/System/Info/Public', { headers: fwd })).json();
  assert.ok(pub.LocalAddress.startsWith('http://127.0.0.1:'), pub.LocalAddress);
  const { cookie, info } = await loginAndEpisode(base, fwd);
  assert.ok(!cookie.includes('Secure'), cookie);
  assert.ok(info.MediaSources[0].DirectStreamUrl.startsWith('http://127.0.0.1:'),
    info.MediaSources[0].DirectStreamUrl);
});

test('TRUST_PROXY 开但转发头非法：回退 http 与 Host，不注入', async (t) => {
  const base = await startApp(t, { trustProxy: true });
  const pub = await (await fetch(base + '/System/Info/Public', {
    headers: { 'x-forwarded-proto': 'javascript', 'x-forwarded-host': 'a.com/evil?x=' },
  })).json();
  assert.ok(pub.LocalAddress.startsWith('http://127.0.0.1:'), pub.LocalAddress);
  // 多级反代取第一项
  const pub2 = await (await fetch(base + '/System/Info/Public', {
    headers: { 'x-forwarded-proto': 'https, http', 'x-forwarded-host': 'example.com, internal' },
  })).json();
  assert.equal(pub2.LocalAddress, 'https://example.com');
});
