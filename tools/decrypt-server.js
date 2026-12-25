'use strict';

/**
 * Bundle distribution + decryption authorization service.
 *
 * Environment:
 *   BUNDLE_KEY  required; 64 hex chars or base64 of 32 bytes
 *   BUNDLE_DIR  directory containing bundle.enc / bundle.md5 / manifest.json
 *               (default: current working directory)
 *   PORT        default 18096 (0 = pick a free port)
 *   HOST        default 127.0.0.1
 *
 * Endpoints:
 *   GET  /bundle.md5    static file from BUNDLE_DIR
 *   GET  /manifest.json static file from BUNDLE_DIR
 *   GET  /bundle.enc    static file from BUNDLE_DIR
 *   GET  /health        { ok: true, version: <manifest version|null> }
 *   POST /decrypt       { md5 } -> decrypted bundle JSON
 *
 * /decrypt is NOT a general decryption oracle: it accepts no ciphertext.
 * It only decrypts the current official bundle on disk, and only when the
 * caller presents that bundle's current md5 (whitelist check). Requests
 * are rate limited per IP (10/minute).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { decryptBundle, parseKey, md5Hex } = require('../src/bundle');

const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;

// Only these fixed file names are ever served; request paths are matched
// against this table exactly, so path traversal is impossible.
const STATIC_FILES = {
  '/bundle.md5': { name: 'bundle.md5', contentType: 'text/plain; charset=utf-8' },
  '/manifest.json': { name: 'manifest.json', contentType: 'application/json; charset=utf-8' },
  '/bundle.enc': { name: 'bundle.enc', contentType: 'application/octet-stream' },
};

function sendJson(res, status, obj, extraHeaders) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function clientIp(req) {
  const raw = (req.socket && req.socket.remoteAddress) || 'unknown';
  const addr = raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw;
  // Behind a local reverse proxy every request arrives from loopback, which
  // would collapse the per-IP rate limit into one global bucket. Only trust
  // X-Forwarded-For when the direct peer is loopback (the proxy), and take
  // its first entry; the proxy must overwrite the header with $remote_addr.
  if (addr === '127.0.0.1' || addr === '::1') {
    const xff = req.headers && req.headers['x-forwarded-for'];
    if (typeof xff === 'string') {
      const first = xff.split(',')[0].trim().replace(/^::ffff:/, '');
      if (/^[0-9a-fA-F:.]+$/.test(first)) return first;
    }
  }
  return addr;
}

function createServer({ key, bundleDir }) {
  // ip -> array of request timestamps (ms) within the current window
  const rateBuckets = new Map();

  function checkRateLimit(ip) {
    const now = Date.now();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    let bucket = rateBuckets.get(ip);
    if (!bucket) {
      bucket = [];
      rateBuckets.set(ip, bucket);
    }
    while (bucket.length > 0 && bucket[0] <= cutoff) {
      bucket.shift();
    }
    if (bucket.length >= RATE_LIMIT_MAX) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((bucket[0] + RATE_LIMIT_WINDOW_MS - now) / 1000)
      );
      return { limited: true, retryAfterSec };
    }
    bucket.push(now);
    return { limited: false };
  }

  // Periodically drop stale buckets so the map cannot grow unboundedly.
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - RATE_LIMIT_WINDOW_MS;
    for (const [ip, bucket] of rateBuckets) {
      while (bucket.length > 0 && bucket[0] <= cutoff) {
        bucket.shift();
      }
      if (bucket.length === 0) {
        rateBuckets.delete(ip);
      }
    }
  }, RATE_LIMIT_WINDOW_MS);
  cleanupTimer.unref();

  function readBundleFile(name) {
    return fs.readFileSync(path.join(bundleDir, name));
  }

  function handleHealth(req, res) {
    let version = null;
    try {
      const manifest = JSON.parse(readBundleFile('manifest.json').toString('utf8'));
      if (manifest && typeof manifest.version === 'string') {
        version = manifest.version;
      }
    } catch {
      version = null;
    }
    sendJson(res, 200, { ok: true, version });
  }

  function handleStatic(req, res, entry) {
    let data;
    try {
      data = readBundleFile(entry.name);
    } catch {
      sendJson(res, 404, { error: `${entry.name} not found` });
      return;
    }
    res.writeHead(200, {
      'Content-Type': entry.contentType,
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  }

  function handleDecrypt(req, res) {
    const { limited, retryAfterSec } = checkRateLimit(clientIp(req));
    if (limited) {
      req.resume();
      sendJson(
        res,
        429,
        { error: 'rate limit exceeded: max 10 decrypt requests per minute' },
        { 'Retry-After': String(retryAfterSec) }
      );
      return;
    }

    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return; // keep draining but discard
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 400, { error: 'failed to read request body' });
      }
    });
    req.on('end', () => {
      if (res.headersSent) return;
      if (tooLarge) {
        sendJson(res, 413, { error: `request body too large (max ${MAX_BODY_BYTES} bytes)` });
        return;
      }

      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        sendJson(res, 400, { error: 'request body must be JSON: { "md5": "<bundle md5>" }' });
        return;
      }
      const presented = payload && typeof payload.md5 === 'string'
        ? payload.md5.trim().toLowerCase()
        : '';
      if (!/^[0-9a-f]{32}$/.test(presented)) {
        sendJson(res, 400, { error: 'md5 must be a 32-char hex string' });
        return;
      }

      let encBuffer;
      try {
        encBuffer = readBundleFile('bundle.enc');
      } catch {
        sendJson(res, 503, { error: 'bundle not available' });
        return;
      }

      // Whitelist check: only the current official bundle may be decrypted,
      // identified by its md5. Any other md5 is refused.
      const currentMd5 = md5Hex(encBuffer);
      const a = Buffer.from(presented, 'utf8');
      const b = Buffer.from(currentMd5, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        sendJson(res, 403, { error: 'md5 does not match the current bundle' });
        return;
      }

      let bundleObj;
      try {
        bundleObj = decryptBundle(encBuffer, key);
      } catch {
        sendJson(res, 500, { error: 'bundle decryption failed on server' });
        return;
      }
      sendJson(res, 200, bundleObj);
    });
  }

  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      sendJson(res, 400, { error: 'bad request URL' });
      return;
    }

    if (pathname === '/health') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
        return;
      }
      handleHealth(req, res);
      return;
    }

    if (pathname === '/decrypt') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
        return;
      }
      handleDecrypt(req, res);
      return;
    }

    const staticEntry = STATIC_FILES[pathname];
    if (staticEntry) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
        return;
      }
      handleStatic(req, res, staticEntry);
      return;
    }

    req.resume();
    sendJson(res, 404, { error: 'not found' });
  });

  server.on('close', () => clearInterval(cleanupTimer));
  return server;
}

function main() {
  const keyStr = process.env.BUNDLE_KEY;
  if (!keyStr) {
    console.error('decrypt-server: error: BUNDLE_KEY environment variable is required');
    process.exit(1);
  }
  let key;
  try {
    key = parseKey(keyStr);
  } catch (err) {
    console.error(`decrypt-server: error: BUNDLE_KEY is invalid: ${err.message}`);
    process.exit(1);
  }

  const bundleDir = path.resolve(process.env.BUNDLE_DIR || '.');
  const host = process.env.HOST || '127.0.0.1';
  const portRaw = process.env.PORT === undefined ? '18096' : process.env.PORT;
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`decrypt-server: error: invalid PORT: ${portRaw}`);
    process.exit(1);
  }

  const server = createServer({ key, bundleDir });
  server.on('error', (err) => {
    console.error(`decrypt-server: error: ${err.message}`);
    process.exit(1);
  });
  server.listen(port, host, () => {
    const addr = server.address();
    console.log(
      `decrypt-server listening on http://${addr.address}:${addr.port} (bundle dir: ${bundleDir})`
    );
  });
}

if (require.main === module) {
  main();
}

module.exports = { createServer };
