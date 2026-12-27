'use strict';
// 图片缓存层：首页一屏几十张图，慢因是体积与重复回源，不是接口本身。
// - 宽度分档：客户端 maxWidth 千奇百怪，按档位归一，缓存命中率拉满
// - 落盘缓存：data/image-cache，重启不丢（此前海报只内存、库封面 base64 塞 SQLite）
// - 请求合并：同图并发只回源一次；回源并发限流，几十张图不互相抢 CPU/带宽
// - ETag 稳定，配合 immutable 缓存头让客户端本地缓存，二次打开零流量
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const WIDTH_TIERS = [240, 320, 400, 480, 640, 800, 1080, 1280, 1600, 1920];
function bucketWidth(want, fallback = 480) {
  const w = Number(want) || fallback;
  for (const t of WIDTH_TIERS) if (w <= t) return t;
  return WIDTH_TIERS[WIDTH_TIERS.length - 1];
}

const EXT_BY_CT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

class ImageStore {
  constructor(dir, opts = {}) {
    this.dir = dir;
    this.ttlMs = opts.ttlMs || 7 * 24 * 3600000;
    this.maxBytes = opts.maxBytes || 1024 * 1024 * 1024; // 1GB：11 库分页+搜索+多档位工作集远超旧 300MB
    this.maxFiles = opts.maxFiles || 10000;
    this.concurrency = opts.concurrency || 16; // 冷图抓取+转码并发，首页几十张不排长队
    this.mem = new Map(); // key -> {buf, ct, etag, at}
    this.memBytes = 0;
    this.memMaxBytes = opts.memMaxBytes || 64 * 1024 * 1024;
    this.inflight = new Map(); // key -> Promise
    this.running = 0;
    this.queue = [];
    this.stats = { memHits: 0, diskHits: 0, produced: 0, coalesced: 0 };
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  }

  fileFor(key) {
    const hash = crypto.createHash('sha1').update(key).digest('hex');
    return { hash, base: path.join(this.dir, hash) };
  }

  memPut(key, img) {
    const old = this.mem.get(key);
    if (old) this.memBytes -= old.buf.length;
    this.mem.delete(key);
    this.mem.set(key, img);
    this.memBytes += img.buf.length;
    while (this.memBytes > this.memMaxBytes && this.mem.size > 1) {
      const oldest = this.mem.keys().next().value;
      this.memBytes -= this.mem.get(oldest).buf.length;
      this.mem.delete(oldest);
    }
  }

  async diskGet(key) {
    const { base } = this.fileFor(key);
    try {
      const meta = JSON.parse(await fs.promises.readFile(base + '.json', 'utf8'));
      if (Date.now() - meta.at > this.ttlMs) return null;
      const buf = await fs.promises.readFile(base + '.' + (EXT_BY_CT[meta.ct] || 'bin'));
      if (!buf.length) return null;
      return { buf, ct: meta.ct, etag: meta.etag, at: meta.at };
    } catch { return null; }
  }

  async diskPut(key, img) {
    const { base } = this.fileFor(key);
    const ext = EXT_BY_CT[img.ct] || 'bin';
    try {
      const tmp = base + '.' + ext + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
      await fs.promises.writeFile(tmp, img.buf);
      await fs.promises.rename(tmp, base + '.' + ext);
      await fs.promises.writeFile(base + '.json',
        JSON.stringify({ ct: img.ct, etag: img.etag, at: img.at, key: key.slice(0, 200) }));
    } catch { /* 落盘失败不拖垮图片响应，内存缓存还在 */ }
    this.pruneSoon();
  }

  pruneSoon() {
    if (this._pruning || Math.random() > 0.02) return;
    this._pruning = true;
    setImmediate(async () => {
      try {
        const names = await fs.promises.readdir(this.dir);
        const files = [];
        let total = 0;
        for (const n of names) {
          if (n.endsWith('.json') || n.includes('.tmp-')) continue;
          const st = await fs.promises.stat(path.join(this.dir, n)).catch(() => null);
          if (!st) continue;
          files.push({ n, size: st.size, mtime: st.mtimeMs });
          total += st.size;
        }
        files.sort((a, b) => a.mtime - b.mtime);
        while (files.length > this.maxFiles || total > this.maxBytes) {
          const f = files.shift();
          if (!f) break;
          total -= f.size;
          await fs.promises.unlink(path.join(this.dir, f.n)).catch(() => {});
          await fs.promises.unlink(path.join(this.dir, f.n.replace(/\.[^.]+$/, '.json'))).catch(() => {});
        }
      } catch {} finally { this._pruning = false; }
    });
  }

  // 并发限流：回源+转码最多 concurrency 路并行，其余排队
  runLimited(fn) {
    return new Promise((resolve, reject) => {
      const job = async () => {
        this.running++;
        try { resolve(await fn()); }
        catch (e) { reject(e); }
        finally {
          this.running--;
          const next = this.queue.shift();
          if (next) next();
        }
      };
      if (this.running < this.concurrency) job();
      else this.queue.push(job);
    });
  }

  // 取图：内存 -> 落盘 -> 合并回源。producer 返回 {buf, ct} 或 null。
  async get(key, producer) {
    const hit = this.mem.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) {
      this.mem.delete(key); this.mem.set(key, hit);
      this.stats.memHits++;
      return hit;
    }
    if (this.inflight.has(key)) {
      this.stats.coalesced++;
      return this.inflight.get(key);
    }
    const job = (async () => {
      const disk = await this.diskGet(key);
      if (disk) {
        this.stats.diskHits++;
        this.memPut(key, disk);
        return disk;
      }
      const produced = await this.runLimited(producer);
      if (!produced || !produced.buf || !produced.buf.length) return null;
      const img = {
        buf: produced.buf, ct: produced.ct || 'image/jpeg', at: Date.now(),
        etag: '"' + crypto.createHash('sha1').update(produced.buf).digest('hex').slice(0, 16) + '"',
      };
      this.stats.produced++;
      this.memPut(key, img);
      this.diskPut(key, img).catch(() => {});
      return img;
    })();
    this.inflight.set(key, job);
    try { return await job; }
    finally { this.inflight.delete(key); }
  }

  clear() {
    this.mem.clear();
    this.memBytes = 0;
    try {
      for (const n of fs.readdirSync(this.dir)) {
        try { fs.unlinkSync(path.join(this.dir, n)); } catch {}
      }
    } catch {}
  }
}

// 统一图片响应：长缓存+immutable+ETag，客户端二次打开直接本地命中或 304
function sendImage(req, res, img) {
  const headers = {
    'content-type': img.ct,
    'cache-control': 'public, max-age=604800, immutable',
    etag: img.etag,
  };
  const inm = req && req.headers && req.headers['if-none-match'];
  if (inm && inm.split(',').map(s => s.trim()).includes(img.etag)) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  headers['content-length'] = img.buf.length;
  res.writeHead(200, headers);
  res.end(img.buf);
  return true;
}

module.exports = { WIDTH_TIERS, bucketWidth, ImageStore, sendImage };
