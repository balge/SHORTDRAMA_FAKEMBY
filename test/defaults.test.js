'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp, DEFAULT_BUNDLE_CONFIG } = require('../src/app');

const BUNDLE_ENV = ['BUNDLE_MD5_URL', 'BUNDLE_ENC_URL', 'DECRYPT_URL', 'PANEL_PASSWORD'];

test('零配置：内置包地址 + 面板密码自动生成并持久化', async () => {
  const savedEnv = {};
  for (const k of BUNDLE_ENV) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdf-defaults-'));
  try {
    assert.equal(DEFAULT_BUNDLE_CONFIG.bundleMd5Url, 'https://file.20110827.xyz/shortdrama-bundle/bundle.md5');
    assert.equal(DEFAULT_BUNDLE_CONFIG.bundleEncUrl, 'https://file.20110827.xyz/shortdrama-bundle/bundle.enc');
    assert.equal(DEFAULT_BUNDLE_CONFIG.decryptUrl, 'https://file.20110827.xyz/shortdrama-bundle');

    const app = createApp({ dataDir: path.join(tmp, 'data') });
    try {
      assert.deepEqual(app.getBundleConfig(), DEFAULT_BUNDLE_CONFIG);
      assert.equal(app.panelPasswordGenerated, true);
      const pwFile = path.join(tmp, 'data', 'panel-password.txt');
      const pw = fs.readFileSync(pwFile, 'utf8').trim();
      assert.ok(pw.length >= 20, '自动生成密码应足够长');
      if (process.platform !== 'win32') assert.equal(fs.statSync(pwFile).mode & 0o777, 0o600);

      await new Promise(r => app.server.listen(0, '127.0.0.1', r));
      const base = 'http://127.0.0.1:' + app.server.address().port;
      const login = await fetch(base + '/panel/api/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: pw }),
      });
      assert.equal(login.status, 200, '自动生成密码可登录面板');
      const cookie = login.headers.get('set-cookie');
      const status = await (await fetch(base + '/panel/api/status', { headers: { cookie } })).json();
      assert.deepEqual(status.config, DEFAULT_BUNDLE_CONFIG, '面板展示内置地址');
    } finally {
      app.server.close(); app.store.close();
    }

    // 重启复用已生成的密码，不重新生成
    const app2 = createApp({ dataDir: path.join(tmp, 'data') });
    try {
      assert.equal(app2.panelPasswordGenerated, false);
      assert.equal(fs.readFileSync(path.join(tmp, 'data', 'panel-password.txt'), 'utf8').trim().length >= 20, true);
    } finally { app2.store.close(); }

    // 环境变量可覆盖内置地址
    process.env.BUNDLE_MD5_URL = 'https://example.com/custom/bundle.md5';
    const app3 = createApp({ dataDir: path.join(tmp, 'data3'), panelPassword: 'pw' });
    try {
      assert.equal(app3.getBundleConfig().bundleMd5Url, 'https://example.com/custom/bundle.md5');
      assert.equal(app3.getBundleConfig().bundleEncUrl, DEFAULT_BUNDLE_CONFIG.bundleEncUrl);
    } finally { app3.store.close(); }
  } finally {
    for (const k of BUNDLE_ENV) {
      if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
