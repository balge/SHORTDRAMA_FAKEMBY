'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  encryptBundle,
  decryptBundle,
  parseKey,
  md5Hex,
  sha256Hex,
} = require('../src/bundle');

const ROOT = path.join(__dirname, '..');
const BUILD_SCRIPT = path.join(ROOT, 'tools', 'build-bundle.js');
const SERVER_SCRIPT = path.join(ROOT, 'tools', 'decrypt-server.js');

function randomKeyHex() {
  return crypto.randomBytes(32).toString('hex');
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdfb-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const FIXTURE_A = [
  'const WidgetMetadata = {',
  "  id: 'fixture.alpha',",
  "  title: 'Alpha',",
  "  version: '1.2.3',",
  '};',
  '// UNIQUE_SOURCE_MARKER_ALPHA',
  'async function load() { return []; }',
  '',
].join('\n');

const FIXTURE_B = [
  'var WidgetMetadata = { id: "fixture.beta", version: "4.5.6" };',
  '// UNIQUE_SOURCE_MARKER_BETA',
  'async function load() { return []; }',
  '',
].join('\n');

/** Write two fixture modules and run build-bundle; returns paths + key. */
function buildFixtureBundle(t, { keyHex = randomKeyHex() } = {}) {
  const tmp = makeTempDir(t);
  const srcDir = path.join(tmp, 'src');
  const outDir = path.join(tmp, 'out');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'alpha.js'), FIXTURE_A);
  fs.writeFileSync(path.join(srcDir, 'beta.js'), FIXTURE_B);

  const result = spawnSync(
    process.execPath,
    [BUILD_SCRIPT, '--src', srcDir, '--out', outDir, '--version', '9.9.9-test'],
    {
      encoding: 'utf8',
      env: { ...process.env, BUNDLE_KEY: keyHex },
    }
  );
  assert.equal(result.status, 0, `build-bundle failed: ${result.stderr}\n${result.stdout}`);
  assert.ok(!result.stdout.includes(keyHex), 'build output must not contain the key');
  assert.ok(!result.stderr.includes(keyHex), 'build stderr must not contain the key');
  return { tmp, srcDir, outDir, keyHex, stdout: result.stdout };
}

/** Start decrypt-server on a random free port; resolves { base, child }. */
function startServer(t, { bundleDir, keyHex }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        ...process.env,
        BUNDLE_KEY: keyHex,
        BUNDLE_DIR: bundleDir,
        HOST: '127.0.0.1',
        PORT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => {
      if (!child.killed) child.kill('SIGKILL');
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`decrypt-server did not start in time. stdout=${stdout} stderr=${stderr}`));
    }, 10000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const m = stdout.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ base: `http://127.0.0.1:${m[1]}`, child });
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`decrypt-server exited early (code ${code}). stderr=${stderr}`));
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function postDecrypt(base, md5) {
  return fetch(`${base}/decrypt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ md5 }),
  });
}

// ---------------------------------------------------------------- bundle.js

test('encrypt/decrypt roundtrip preserves the bundle object', () => {
  const key = crypto.randomBytes(32);
  const bundleObj = {
    version: '1.0.0',
    createdAt: '2026-01-01T00:00:00.000Z',
    modules: [
      { id: 'a', file: 'a.js', version: '1.0.0', source: 'const x = "中文源码";' },
      { id: 'b', file: 'b.js', version: '2.0.0', source: '' },
    ],
  };
  const enc = encryptBundle(bundleObj, key);
  assert.ok(Buffer.isBuffer(enc));

  const envelope = JSON.parse(enc.toString('utf8'));
  assert.equal(envelope.magic, 'SDFB1');
  assert.equal(Buffer.from(envelope.iv, 'base64').length, 12);
  assert.equal(Buffer.from(envelope.tag, 'base64').length, 16);
  assert.ok(!enc.toString('utf8').includes('中文源码'), 'ciphertext must not leak source');

  assert.deepEqual(decryptBundle(enc, key), bundleObj);

  // Fresh IV each time: encrypting twice gives different bytes, both valid.
  const enc2 = encryptBundle(bundleObj, key);
  assert.notDeepEqual(enc2, enc);
  assert.deepEqual(decryptBundle(enc2, key), bundleObj);
});

test('decrypt fails on tampered ciphertext, tag, iv, magic, and wrong key', () => {
  const key = crypto.randomBytes(32);
  const enc = encryptBundle({ version: '1', createdAt: 'x', modules: [] }, key);

  const tamperField = (field) => {
    const envelope = JSON.parse(enc.toString('utf8'));
    const bytes = Buffer.from(envelope[field], 'base64');
    bytes[0] ^= 0xff;
    envelope[field] = bytes.toString('base64');
    return Buffer.from(JSON.stringify(envelope), 'utf8');
  };

  assert.throws(() => decryptBundle(tamperField('data'), key), /decryption failed/);
  assert.throws(() => decryptBundle(tamperField('tag'), key), /decryption failed/);
  assert.throws(() => decryptBundle(tamperField('iv'), key), /decryption failed/);
  assert.throws(() => decryptBundle(enc, crypto.randomBytes(32)), /decryption failed/);

  const badMagic = JSON.parse(enc.toString('utf8'));
  badMagic.magic = 'NOPE';
  assert.throws(
    () => decryptBundle(Buffer.from(JSON.stringify(badMagic), 'utf8'), key),
    /magic/
  );
  assert.throws(() => decryptBundle(Buffer.from('not json', 'utf8'), key), /not JSON/);
  assert.throws(() => decryptBundle(enc, Buffer.alloc(16)), /32-byte/);
});

test('parseKey accepts hex and base64, rejects everything else', () => {
  const raw = crypto.randomBytes(32);

  assert.deepEqual(parseKey(raw.toString('hex')), raw);
  assert.deepEqual(parseKey(raw.toString('hex').toUpperCase()), raw);
  assert.deepEqual(parseKey(`  ${raw.toString('hex')}  `), raw);
  assert.deepEqual(parseKey(raw.toString('base64')), raw);
  assert.deepEqual(parseKey(raw.toString('base64').replace(/=+$/, '')), raw);

  assert.throws(() => parseKey(''), /empty/);
  assert.throws(() => parseKey('   '), /empty/);
  assert.throws(() => parseKey('abcd'), /invalid key/);
  assert.throws(() => parseKey('z'.repeat(64)), /invalid key/);
  assert.throws(() => parseKey(crypto.randomBytes(16).toString('hex')), /invalid key/);
  assert.throws(() => parseKey(crypto.randomBytes(16).toString('base64')), /invalid key/);
  assert.throws(() => parseKey(crypto.randomBytes(33).toString('base64')), /invalid key/);
  assert.throws(() => parseKey('!!!not-a-key!!!'), /invalid key/);
  assert.throws(() => parseKey(undefined), /must be a string/);
  assert.throws(() => parseKey(null), /must be a string/);
});

test('md5Hex and sha256Hex match crypto digests', () => {
  const buf = Buffer.from('hello bundle', 'utf8');
  assert.equal(md5Hex(buf), crypto.createHash('md5').update(buf).digest('hex'));
  assert.equal(sha256Hex(buf), crypto.createHash('sha256').update(buf).digest('hex'));
});

// ------------------------------------------------------------ build-bundle

test('build-bundle produces bundle.enc, bundle.md5 and manifest.json', (t) => {
  const { outDir, keyHex } = buildFixtureBundle(t);

  const encPath = path.join(outDir, 'bundle.enc');
  const md5Path = path.join(outDir, 'bundle.md5');
  const manifestPath = path.join(outDir, 'manifest.json');
  for (const p of [encPath, md5Path, manifestPath]) {
    assert.ok(fs.existsSync(p), `expected ${p} to exist`);
  }

  const enc = fs.readFileSync(encPath);
  const expectedMd5 = md5Hex(enc);
  assert.equal(fs.readFileSync(md5Path, 'utf8'), `${expectedMd5}\n`);

  const manifestText = fs.readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestText);
  assert.equal(manifest.version, '9.9.9-test');
  assert.ok(typeof manifest.createdAt === 'string' && manifest.createdAt.length > 0);
  assert.equal(manifest.bundleMd5, expectedMd5);
  assert.equal(manifest.bundleSha256, sha256Hex(enc));
  assert.deepEqual(
    manifest.modules.map((m) => [m.id, m.file, m.version]),
    [
      ['fixture.alpha', 'alpha.js', '1.2.3'],
      ['fixture.beta', 'beta.js', '4.5.6'],
    ]
  );
  assert.equal(
    manifest.modules[0].sourceSha256,
    sha256Hex(Buffer.from(FIXTURE_A, 'utf8'))
  );

  // Manifest is plaintext metadata only: no source, no key.
  assert.ok(!manifestText.includes('UNIQUE_SOURCE_MARKER_ALPHA'));
  assert.ok(!manifestText.includes('UNIQUE_SOURCE_MARKER_BETA'));
  assert.ok(!manifestText.includes(keyHex));
  for (const m of manifest.modules) {
    assert.ok(!('source' in m));
  }

  // And the encrypted bundle decrypts back to the fixture sources.
  const bundleObj = decryptBundle(enc, parseKey(keyHex));
  assert.equal(bundleObj.version, '9.9.9-test');
  assert.equal(bundleObj.modules.length, 2);
  assert.equal(bundleObj.modules[0].source, FIXTURE_A);
  assert.equal(bundleObj.modules[1].source, FIXTURE_B);
});

test('build-bundle --files selects a subset and missing metadata warns', (t) => {
  const tmp = makeTempDir(t);
  const srcDir = path.join(tmp, 'src');
  const outDir = path.join(tmp, 'out');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'alpha.js'), FIXTURE_A);
  fs.writeFileSync(path.join(srcDir, 'plain.js'), 'const x = 1;\n');

  const result = spawnSync(
    process.execPath,
    [
      BUILD_SCRIPT,
      '--src', srcDir,
      '--out', outDir,
      '--version', '0.1.0',
      '--files', 'plain.js',
    ],
    { encoding: 'utf8', env: { ...process.env, BUNDLE_KEY: randomKeyHex() } }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /warning: plain\.js/);

  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.modules.length, 1);
  assert.equal(manifest.modules[0].id, 'plain'); // fell back to file name
  assert.equal(manifest.modules[0].version, 'unknown');
});

test('build-bundle fails without BUNDLE_KEY', (t) => {
  const tmp = makeTempDir(t);
  const env = { ...process.env };
  delete env.BUNDLE_KEY;
  const result = spawnSync(
    process.execPath,
    [BUILD_SCRIPT, '--src', tmp, '--out', path.join(tmp, 'out'), '--version', '1'],
    { encoding: 'utf8', env }
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /BUNDLE_KEY/);
});

// ---------------------------------------------------------- decrypt-server

test('decrypt-server serves static files, health, and whitelisted decrypt', async (t) => {
  const { outDir, keyHex } = buildFixtureBundle(t);
  const { base } = await startServer(t, { bundleDir: outDir, keyHex });

  const enc = fs.readFileSync(path.join(outDir, 'bundle.enc'));
  const expectedMd5 = md5Hex(enc);

  const md5Res = await fetch(`${base}/bundle.md5`);
  assert.equal(md5Res.status, 200);
  assert.equal((await md5Res.text()).trim(), expectedMd5);

  const manifestRes = await fetch(`${base}/manifest.json`);
  assert.equal(manifestRes.status, 200);
  const manifest = await manifestRes.json();
  assert.equal(manifest.version, '9.9.9-test');
  assert.equal(manifest.bundleMd5, expectedMd5);

  const encRes = await fetch(`${base}/bundle.enc`);
  assert.equal(encRes.status, 200);
  assert.deepEqual(Buffer.from(await encRes.arrayBuffer()), enc);

  const healthRes = await fetch(`${base}/health`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { ok: true, version: '9.9.9-test' });

  // Correct md5 -> decrypted bundle with module sources.
  const okRes = await postDecrypt(base, expectedMd5);
  assert.equal(okRes.status, 200);
  const bundleObj = await okRes.json();
  assert.equal(bundleObj.version, '9.9.9-test');
  assert.equal(bundleObj.modules.length, 2);
  assert.ok(bundleObj.modules[0].source.includes('UNIQUE_SOURCE_MARKER_ALPHA'));
  assert.ok(bundleObj.modules[1].source.includes('UNIQUE_SOURCE_MARKER_BETA'));

  // Wrong (but well-formed) md5 -> 403 whitelist refusal.
  const wrongMd5 = md5Hex(Buffer.from('some other bundle', 'utf8'));
  const forbiddenRes = await postDecrypt(base, wrongMd5);
  assert.equal(forbiddenRes.status, 403);

  // Malformed md5 -> 400, unknown paths -> 404 (incl. traversal attempts).
  assert.equal((await postDecrypt(base, 'not-an-md5')).status, 400);
  assert.equal((await fetch(`${base}/nope`)).status, 404);
  assert.equal((await fetch(`${base}/..%2f..%2fetc%2fpasswd`)).status, 404);
  assert.equal((await fetch(`${base}/decrypt`)).status, 405);
});

test('decrypt-server rate limits /decrypt to 10 requests per minute per IP', async (t) => {
  const { outDir, keyHex } = buildFixtureBundle(t);
  const { base } = await startServer(t, { bundleDir: outDir, keyHex });
  const expectedMd5 = md5Hex(fs.readFileSync(path.join(outDir, 'bundle.enc')));

  const statuses = [];
  for (let i = 0; i < 11; i++) {
    const res = await postDecrypt(base, expectedMd5);
    statuses.push(res.status);
    await res.arrayBuffer(); // drain
  }
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(200));
  assert.equal(statuses[10], 429);
});

test('decrypt-server rate limit buckets by X-Forwarded-For behind loopback proxy', async (t) => {
  const { outDir, keyHex } = buildFixtureBundle(t);
  const { base } = await startServer(t, { bundleDir: outDir, keyHex });
  const expectedMd5 = md5Hex(fs.readFileSync(path.join(outDir, 'bundle.enc')));
  const post = (xff) => fetch(`${base}/decrypt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': xff },
    body: JSON.stringify({ md5: expectedMd5 }),
  });

  // Same forwarded IP: 11th request is limited.
  let last;
  for (let i = 0; i < 11; i++) {
    const res = await post('203.0.113.7');
    last = res.status;
    await res.arrayBuffer();
  }
  assert.equal(last, 429);

  // A different forwarded IP has its own bucket.
  const other = await post('203.0.113.8');
  assert.equal(other.status, 200);
  await other.arrayBuffer();
});

test('decrypt-server refuses to start without BUNDLE_KEY', (t) => {
  const tmp = makeTempDir(t);
  const env = { ...process.env, BUNDLE_DIR: tmp, HOST: '127.0.0.1', PORT: '0' };
  delete env.BUNDLE_KEY;
  const result = spawnSync(process.execPath, [SERVER_SCRIPT], {
    encoding: 'utf8',
    env,
    timeout: 10000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /BUNDLE_KEY/);
});
