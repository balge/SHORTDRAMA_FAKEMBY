'use strict';
// 落盘数据缓存：列表/详情/搜索结果存 SQLite（data 目录），重启不丢。
// 策略：新鲜期内直接命中；过期先返回旧数据、后台刷新（stale-while-revalidate），
// 不阻塞请求；手动刷新强制拉新；播放解析不进缓存（签名会过期）。
// 容量上限：条目数与总字节双限，超限按最近最少使用（last_access）淘汰。
const DEFAULT_MAX_ENTRIES = 5000;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024; // 详情条目大，64MB 顶格淘汰重拉

class DataCache {
  constructor(store, opts = {}) {
    this.store = store;
    this.maxEntries = opts.maxEntries || DEFAULT_MAX_ENTRIES;
    this.maxBytes = opts.maxBytes || DEFAULT_MAX_BYTES;
    this.now = opts.now || (() => Date.now());
    this.inflight = new Map();
    this.stats = { hits: 0, misses: 0, stale: 0, refreshes: 0, errors: 0 };
    // 已解析值的内存 LRU：热命中不再每请求从 SQLite 读大 JSON 再 parse
    // （列表/详情可达数百 KB，parse 本身就是每请求十几毫秒）。
    this.mem = new Map(); this.memBytes = 0;
    this.memMaxBytes = opts.memMaxBytes || 64 * 1024 * 1024;
  }

  // 取缓存：返回 { value, fresh, updatedAt } 或 null
  memPut(key, entry) {
    const old = this.mem.get(key);
    if (old) this.memBytes -= old.size;
    this.mem.delete(key); this.mem.set(key, entry); this.memBytes += entry.size;
    while (this.memBytes > this.memMaxBytes && this.mem.size > 1) {
      const k = this.mem.keys().next().value;
      this.memBytes -= this.mem.get(k).size; this.mem.delete(k);
    }
  }
  peek(key) {
    const m = this.mem.get(key);
    if (m) {
      this.mem.delete(key); this.mem.set(key, m);
      return { value: m.value, fresh: this.now() < m.expiresAt, updatedAt: m.updatedAt, expiresAt: m.expiresAt };
    }
    const row = this.store.cacheGet(key);
    if (!row) return null;
    this.memPut(key, { value: row.value, updatedAt: row.updatedAt, expiresAt: row.expiresAt, size: row.size || 4096 });
    return { value: row.value, fresh: this.now() < row.expiresAt, updatedAt: row.updatedAt, expiresAt: row.expiresAt };
  }

  put(key, kind, value, ttlMs) {
    const now = this.now();
    const size = this.store.cacheSet(key, kind, value, now, now + ttlMs);
    this.memPut(key, { value, updatedAt: now, expiresAt: now + ttlMs, size: size || 4096 });
    this.store.cachePrune(this.maxEntries, this.maxBytes);
  }

  // 核心入口：命中新鲜直接返；过期返旧值并后台刷新；未命中等待拉取。
  // force=true 时强制拉新（手动刷新），拉取失败且有旧值则返旧值。
  async fetch(key, kind, ttlMs, loader, { force = false, shouldCache = null } = {}) {
    const hit = this.peek(key);
    if (hit && hit.fresh && !force) { this.stats.hits++; return hit.value; }
    if (hit && !force) {
      this.stats.stale++;
      this.refresh(key, kind, ttlMs, loader, shouldCache).catch(() => {});
      return hit.value;
    }
    if (!hit) this.stats.misses++;
    try {
      return await this.refresh(key, kind, ttlMs, loader, shouldCache);
    } catch (e) {
      if (hit) return hit.value; // 拉新失败保留旧数据
      throw e;
    }
  }

  refresh(key, kind, ttlMs, loader, shouldCache = null) {
    if (this.inflight.has(key)) return this.inflight.get(key);
    const job = (async () => {
      try {
        const value = await loader();
        // 不完整结果（如搜索有平台超时）不落缓存，避免污染后续命中
        if (!shouldCache || shouldCache(value)) this.put(key, kind, value, ttlMs);
        this.stats.refreshes++;
        return value;
      } catch (e) {
        this.stats.errors++;
        throw e;
      } finally { this.inflight.delete(key); }
    })();
    this.inflight.set(key, job);
    return job;
  }

  invalidate(prefix) {
    for (const k of [...this.mem.keys()]) if (!prefix || k.startsWith(prefix)) { this.memBytes -= this.mem.get(k).size; this.mem.delete(k); }
    return this.store.cacheDeletePrefix(prefix || '');
  }
  clear() { this.mem.clear(); this.memBytes = 0; return this.store.cacheClear(); }

  status() {
    const s = this.store.cacheStats();
    return {
      entries: s.entries, bytes: s.bytes, byKind: s.byKind,
      maxEntries: this.maxEntries, maxBytes: this.maxBytes,
      hits: this.stats.hits, misses: this.stats.misses, stale: this.stats.stale,
      refreshes: this.stats.refreshes, errors: this.stats.errors,
      inflight: this.inflight.size, memEntries: this.mem.size, memBytes: this.memBytes,
    };
  }
}

module.exports = { DataCache, DEFAULT_MAX_ENTRIES, DEFAULT_MAX_BYTES };
