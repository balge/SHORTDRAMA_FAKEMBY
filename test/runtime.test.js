'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const nodeCrypto = require('node:crypto');

const { WidgetRuntime } = require('../src/runtime');

function makeDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fakemby-runtime-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FIXTURE = `
const WidgetMetadata = {
  id: 'fixture-widget',
  title: 'Fixture Widget',
  version: '1.2.3',
  modules: [
    {
      title: 'List',
      functionName: 'loadList',
      params: [
        { name: 'genre', type: 'enum', enumOptions: [] },
      ],
    },
  ],
  search: { title: 'Search', functionName: 'search' },
  globalParams: [
    { name: 'region', value: 'cn' },
    { name: 'page', default: 1 },
  ],
};

const loadList = async (params) => {
  console.log('loadList called', params.region);
  return [{ id: 'a', params }];
};

async function loadDetail(link) {
  return { link, type: typeof link };
}

const loadResource = async (params) => ({ resource: params });

const search = async (params) => [{ keyword: params.keyword, region: params.region }];

const getGenres = async () => [{ title: 'Drama', value: 'drama' }];

const hang = () => new Promise(() => {});
const syncHang = () => { while (true) {} };

const tryCallAsync = () => Widget.callAsync('whatever', {});
const tryHtml = () => {
  const $ = Widget.html.load('<div class="x">hi</div>');
  return $('.x');
};
const tryTmdb = () => Widget.tmdb.get('/movie/1');

const storageSet = (params) => { Widget.storage.set(params.key, params.value); return true; };
const storageGet = (key) => Widget.storage.get(key);
const storageKeys = () => Widget.storage.keys();

const cacheSet = (params) => {
  Widget.sharedCache.set(params.ns, params.key, params.value, params.ttl);
  return true;
};
const cacheGet = (params) => Widget.sharedCache.get(params.ns, params.key);

const fetchSlow = async (url) => {
  const res = await Widget.http.request({ url, timeout: 2 });
  return res;
};
const postJson = async (url) => {
  const res = await Widget.http.post(url, { hello: 'world' }, { timeout: 5 });
  return res;
};
const fetchBase64 = async (url) => {
  const res = await Widget.http.request({ url, base64Data: true, timeout: 5 });
  return res;
};

const logMany = () => {
  for (let i = 0; i < 150; i++) console.log('line', i);
  return true;
};
`;

test('loadSource + list + invoke loadList/loadDetail/loadResource/search/enum', async (t) => {
  const rt = new WidgetRuntime({ dataDir: makeDataDir(t) });
  const id = rt.loadSource(FIXTURE);
  assert.equal(id, 'fixture-widget');

  const list = rt.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'fixture-widget');
  assert.equal(list[0].title, 'Fixture Widget');
  assert.equal(list[0].version, '1.2.3');
  assert.equal(list[0].modules[0].functionName, 'loadList');
  assert.equal(list[0].search.functionName, 'search');
  assert.equal(list[0].globalParams.length, 2);

  // Object params: globalParams defaults (value + default fields) merged,
  // explicit params win.
  const items = await rt.invoke(id, 'loadList', { page: 3 });
  assert.equal(items[0].id, 'a');
  assert.deepEqual(items[0].params, { region: 'cn', page: 3 });

  // String params pass through untouched (loadDetail(link) shape).
  const detail = await rt.invoke(id, 'loadDetail', 'https://example.invalid/item/1');
  assert.deepEqual(detail, { link: 'https://example.invalid/item/1', type: 'string' });

  const resource = await rt.invoke(id, 'loadResource', { id: 'x', region: 'us' });
  assert.deepEqual(resource, { resource: { region: 'us', page: 1, id: 'x' } });

  const found = await rt.invoke(id, 'search', { keyword: 'abc' });
  assert.deepEqual(found, [{ keyword: 'abc', region: 'cn' }]);

  // Dynamic enum function declared as top-level const is reachable.
  assert.deepEqual(await rt.invoke(id, 'getGenres', {}), [{ title: 'Drama', value: 'drama' }]);

  // console output is collected into logs.
  const entry = rt.get(id);
  assert.equal(entry.id, id);
  assert.ok(entry.logs.some((l) => l.message.includes('loadList called cn')));
});

test('crypto.subtle.digest SHA-512 and AES-CBC decrypt inside sandbox', async (t) => {
  const key = nodeCrypto.randomBytes(32);
  const iv = nodeCrypto.randomBytes(16);
  const plaintext = 'hello fakemby sandbox';
  const cipher = nodeCrypto.createCipheriv('aes-256-cbc', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

  const source = `
    const WidgetMetadata = { id: 'crypto-widget', title: 'Crypto', version: '0.1.0' };
    const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const sha512Hex = async (text) => {
      const digest = await crypto.subtle.digest('SHA-512', new TextEncoder().encode(text));
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    };
    const aesDecrypt = async () => {
      const cryptoKey = await crypto.subtle.importKey(
        'raw', b64ToBytes('${key.toString('base64')}'), { name: 'AES-CBC' }, false, ['decrypt']
      );
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-CBC', iv: b64ToBytes('${iv.toString('base64')}') },
        cryptoKey,
        b64ToBytes('${ciphertext.toString('base64')}')
      );
      return new TextDecoder().decode(plain);
    };
    const misc = () => ({
      uuid: crypto.randomUUID(),
      randomLength: crypto.getRandomValues(new Uint8Array(8)).length,
      hashShim: crypto.createHash('sha256').update('abc').digest('hex'),
    });
  `;

  const rt = new WidgetRuntime({ dataDir: makeDataDir(t) });
  const id = rt.loadSource(source);

  const expectedSha512 = nodeCrypto.createHash('sha512').update('abc').digest('hex');
  assert.equal(await rt.invoke(id, 'sha512Hex', 'abc'), expectedSha512);
  assert.equal(await rt.invoke(id, 'aesDecrypt', {}), plaintext);

  const misc = await rt.invoke(id, 'misc', {});
  assert.match(misc.uuid, /^[0-9a-f-]{36}$/);
  assert.equal(misc.randomLength, 8);
  assert.equal(misc.hashShim, nodeCrypto.createHash('sha256').update('abc').digest('hex'));
});

test('Widget.http.request timeout is in seconds and JSON is parsed', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Test': 'yes' });
        res.end(JSON.stringify({ ok: true, delayed: 300 }));
      }, 300);
    } else if (req.url === '/echo') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, body: JSON.parse(body) }));
      });
    } else if (req.url === '/bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from([0, 1, 2, 250, 255]));
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const rt = new WidgetRuntime({ dataDir: makeDataDir(t) });
  const id = rt.loadSource(FIXTURE);

  // timeout: 2 means 2 seconds; as milliseconds it would abort long before
  // the 300ms-delayed response arrives.
  const slow = await rt.invoke(id, 'fetchSlow', `${base}/slow`);
  assert.equal(slow.status, 200);
  assert.deepEqual(slow.data, { ok: true, delayed: 300 });
  assert.equal(slow.headers['x-test'], 'yes');

  const posted = await rt.invoke(id, 'postJson', `${base}/echo`);
  assert.equal(posted.status, 201);
  assert.deepEqual(posted.data, { method: 'POST', body: { hello: 'world' } });

  const bin = await rt.invoke(id, 'fetchBase64', `${base}/bin`);
  assert.equal(bin.data, Buffer.from([0, 1, 2, 250, 255]).toString('base64'));
});

test('Widget.storage persists across runtimes with the same dataDir', async (t) => {
  const dataDir = makeDataDir(t);
  const rt1 = new WidgetRuntime({ dataDir });
  const id = rt1.loadSource(FIXTURE);
  await rt1.invoke(id, 'storageSet', { key: 'token', value: { nested: [1, 2, 3] } });

  assert.ok(fs.existsSync(path.join(dataDir, 'storage', 'fixture-widget.json')));

  const rt2 = new WidgetRuntime({ dataDir });
  const id2 = rt2.loadSource(FIXTURE);
  assert.deepEqual(await rt2.invoke(id2, 'storageGet', 'token'), { nested: [1, 2, 3] });
  assert.deepEqual(await rt2.invoke(id2, 'storageKeys', {}), ['token']);
});

test('Widget.sharedCache persists and honours TTL', async (t) => {
  const dataDir = makeDataDir(t);
  const rt1 = new WidgetRuntime({ dataDir });
  const id = rt1.loadSource(FIXTURE);
  await rt1.invoke(id, 'cacheSet', { ns: 'ns1', key: 'k', value: 'v', ttl: 60 });
  await rt1.invoke(id, 'cacheSet', { ns: 'ns1', key: 'short', value: 'gone', ttl: 0.05 });

  const rt2 = new WidgetRuntime({ dataDir });
  const id2 = rt2.loadSource(FIXTURE);
  assert.equal(await rt2.invoke(id2, 'cacheGet', { ns: 'ns1', key: 'k' }), 'v');

  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(await rt2.invoke(id2, 'cacheGet', { ns: 'ns1', key: 'short' }), undefined);
});

test('Widget.callAsync / html.load / tmdb throw explicit errors', async (t) => {
  const rt = new WidgetRuntime({ dataDir: makeDataDir(t) });
  const id = rt.loadSource(FIXTURE);
  await assert.rejects(rt.invoke(id, 'tryCallAsync', {}), /callAsync is not implemented/);
  await assert.rejects(rt.invoke(id, 'tryHtml', {}), /cheerio is not bundled/);
  await assert.rejects(rt.invoke(id, 'tryTmdb', {}), /does not use TMDB/);
});

test('invoke timeout throws and names the function (async and sync)', async (t) => {
  const rt = new WidgetRuntime({ dataDir: makeDataDir(t) });
  const id = rt.loadSource(FIXTURE);
  await assert.rejects(
    rt.invoke(id, 'hang', {}, { timeoutMs: 100 }),
    /hang.*timed out after 100ms/
  );
  await assert.rejects(
    rt.invoke(id, 'syncHang', {}, { timeoutMs: 200 }),
    /syncHang.*timed out after 200ms/
  );
});

test('missing WidgetMetadata.id throws; reload overwrites; remove works', async (t) => {
  const rt = new WidgetRuntime({ dataDir: makeDataDir(t) });
  assert.throws(() => rt.loadSource('const x = 1;'), /WidgetMetadata\.id is missing/);

  const id = rt.loadSource(FIXTURE);
  const updated = FIXTURE.replace("version: '1.2.3'", "version: '2.0.0'");
  assert.equal(rt.loadSource(updated), id);
  assert.equal(rt.list().length, 1);
  assert.equal(rt.list()[0].version, '2.0.0');

  assert.equal(rt.remove(id), true);
  assert.equal(rt.get(id), undefined);
  assert.equal(rt.list().length, 0);
  await assert.rejects(rt.invoke(id, 'loadList', {}), /widget not found/);
  assert.equal(rt.remove(id), false);
});

test('logs are capped at the most recent 100 entries', async (t) => {
  const rt = new WidgetRuntime({ dataDir: makeDataDir(t) });
  const id = rt.loadSource(FIXTURE);
  await rt.invoke(id, 'logMany', {});
  const { logs } = rt.get(id);
  assert.equal(logs.length, 100);
  assert.equal(logs[logs.length - 1].message, 'line 149');
});

test('loadFile loads a module from disk', async (t) => {
  const dataDir = makeDataDir(t);
  const file = path.join(dataDir, 'mod.js');
  fs.writeFileSync(file, FIXTURE);
  const rt = new WidgetRuntime({ dataDir });
  assert.equal(rt.loadFile(file), 'fixture-widget');
  const detail = await rt.invoke('fixture-widget', 'loadDetail', 'abc');
  assert.deepEqual(detail, { link: 'abc', type: 'string' });
});

test('invoke 上游失败自动重试：网络/5xx 重试，业务错误不重试', async (t) => {
  const { isRetryableInvokeError } = require('../src/runtime');
  assert.equal(isRetryableInvokeError(new Error('fetch failed')), true);
  assert.equal(isRetryableInvokeError(new Error('HTTP 503: unavailable')), true);
  assert.equal(isRetryableInvokeError(new Error('HTTP 404: not found')), false);
  assert.equal(isRetryableInvokeError(new Error('抖音分类无效')), false);
  assert.equal(isRetryableInvokeError(new Error('invoke loadList on widget x timed out after 60000ms')), false);

  const rt = new WidgetRuntime({ dataDir: makeDataDir(t) });
  const id = rt.loadSource(`
    const WidgetMetadata = { id: 'retry-widget', title: 'Retry', version: '1.0.0',
      modules: [{ title: 'List', functionName: 'loadList', params: [] }] };
    let flakyCalls = 0, bizCalls = 0, downCalls = 0;
    async function loadList() {
      flakyCalls++;
      if (flakyCalls < 3) throw new Error('fetch failed');
      return [{ id: 'ok', calls: flakyCalls }];
    }
    async function loadDetail() { bizCalls++; throw new Error('分类无效'); }
    async function search() { downCalls++; throw new Error('HTTP 502: bad gateway'); }
    async function loadResource() { return { flakyCalls, bizCalls, downCalls }; }
  `);
  const items = await rt.invoke(id, 'loadList', {});
  assert.deepEqual(items, [{ id: 'ok', calls: 3 }]);
  await assert.rejects(rt.invoke(id, 'loadDetail', 'x'), /分类无效/);
  await assert.rejects(rt.invoke(id, 'search', {}), /HTTP 502/);
  const counts = await rt.invoke(id, 'loadResource', {});
  assert.deepEqual(counts, { flakyCalls: 3, bizCalls: 1, downCalls: 3 });
});
