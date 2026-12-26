'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { createApp } = require('../src/app');

let tmp, app, decryptProc, decryptBase, key, srcDir, outDir;
function build(version) {
  execFileSync(process.execPath, [path.join(__dirname, '../tools/build-bundle.js'),
    '--src', srcDir, '--out', outDir, '--version', version],
    { env: { ...process.env, BUNDLE_KEY: key }, stdio: 'pipe' });
}
before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdf-update-'));
  srcDir = path.join(tmp, 'src'); outDir = path.join(tmp, 'bundle');
  fs.mkdirSync(srcDir); fs.mkdirSync(outDir);
  fs.copyFileSync(path.join(__dirname, 'fixtures/fixture-module.js'), path.join(srcDir, 'fixture.js'));
  key = crypto.randomBytes(32).toString('hex');
  build('1.0.0');
  decryptProc = spawn(process.execPath, [path.join(__dirname, '../tools/decrypt-server.js')], {
    env: { ...process.env, BUNDLE_KEY: key, BUNDLE_DIR: outDir, PORT: '0', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  decryptBase = await new Promise((resolve, reject) => {
    let buf = '';
    decryptProc.stdout.on('data', d => {
      buf += d;
      const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(buf);
      if (m) resolve('http://127.0.0.1:' + m[1]);
    });
    decryptProc.on('exit', c => reject(new Error('decrypt-server exit ' + c)));
    const t = setTimeout(() => reject(new Error('decrypt-server start timeout: ' + buf)), 10000); t.unref();
  });
  app = createApp({ dataDir: path.join(tmp, 'data'), panelPassword: 'pw' });
  app.store.configSet('bundleConfig', {
    bundleMd5Url: decryptBase + '/bundle.md5',
    bundleEncUrl: decryptBase + '/bundle.enc',
    decryptUrl: decryptBase,
  });
});
after(() => {
  if (decryptProc) decryptProc.kill();
  app.store.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('首次拉包解密自检并加载模块', async () => {
  const r = await app.updater.checkAndUpdate();
  assert.equal(r.updated, true, JSON.stringify(r));
  assert.equal(r.version, '1.0.0');
  assert.ok(app.runtime.get('fixture.shortdrama'));
  const again = await app.updater.checkAndUpdate();
  assert.equal(again.upToDate, true);
});

test('坏包自检失败保留旧版', async () => {
  const bad = fs.readFileSync(path.join(srcDir, 'fixture.js'), 'utf8')
    .replace("return list.slice((page - 1) * 2, page * 2).map(card); // 每页 2 部，验媒体库翻页", "throw new Error('boom');");
  fs.writeFileSync(path.join(srcDir, 'fixture.js'), bad);
  build('2.0.0-bad');
  const r = await app.updater.checkAndUpdate();
  assert.ok(r.error, JSON.stringify(r));
  assert.equal(app.updater.status().version, '1.0.0');
  const list = await app.runtime.invoke('fixture.shortdrama', 'loadList', { page: 1 });
  assert.ok(Array.isArray(list) && list.length >= 2, '旧版模块仍可用');
});

test('好包更新切换新版', async () => {
  fs.copyFileSync(path.join(__dirname, 'fixtures/fixture-module.js'), path.join(srcDir, 'fixture.js'));
  const src = fs.readFileSync(path.join(srcDir, 'fixture.js'), 'utf8').replace("version: '1.0.0'", "version: '3.0.0'");
  fs.writeFileSync(path.join(srcDir, 'fixture.js'), src);
  build('3.0.0');
  const r = await app.updater.checkAndUpdate();
  assert.equal(r.updated, true, JSON.stringify(r));
  assert.equal(app.runtime.get('fixture.shortdrama').meta.version, '3.0.0');
});

test('重启后 md5 未变也要重新加载模块（运行时为空不能 upToDate）', async () => {
  const app2 = createApp({ dataDir: path.join(tmp, 'data'), panelPassword: 'pw' });
  try {
    assert.equal(app2.runtime.get('fixture.shortdrama'), undefined);
    const r = await app2.updater.checkAndUpdate();
    assert.equal(r.updated, true, JSON.stringify(r));
    assert.ok(app2.runtime.get('fixture.shortdrama'));
    const again = await app2.updater.checkAndUpdate();
    assert.equal(again.upToDate, true);
  } finally { app2.store.close(); }
});
