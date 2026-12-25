'use strict';
// 落盘数据缓存：列表/详情/搜索结果存 SQLite（data 目录），重启不丢。
// 策略：新鲜期内直接命中；过期先返回旧数据、后台刷新（stale-while-revalidate），
// 不阻塞请求；手动刷新强制拉新；播放解析不进缓存（签名会过期）。
// 容量上限：条目数与总字节双限，超限按最近最少使用（last_access）淘汰。
const DEFAULT_MAX_ENTRIES = 2000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

class DataCache {
  constructor(store, opts = {}) {
    this.store = store;
    this.maxEntries = opts.maxEntries || DEFAULT_MAX_ENTRIES;
    this.maxBytes = opts.maxBytes || DEFAULT_MAX_BYTES;
    this.now = opts.now || (() => Date.now());
    this.inflight = new Map();
    this.stats = { hits: 0, misses: 0, stale: 0, refreshes: 0, errors: 0 };
  }

  // 取缓存：返回 { value, fresh, updatedAt } 或 null
  peek(key) {
    const row = this.store.cacheGet(key);
    if (!row) return null;
    return { value: row.value, fresh: this.now() < row.expiresAt, updatedAt: row.updatedAt, expiresAt: row.expiresAt };
  }

  put(key, kind, value, ttlMs) {
    const now = this.now();
    this.store.cacheSet(key, kind, value, now, now + ttlMs);
    this.store.cachePrune(this.maxEntries, this.maxBytes);
  }

  // 核心入口：命中新鲜直接返；过期返旧值并后台刷新；未命中等待拉取。
  // force=true 时强制拉新（手动刷新），拉取失败且有旧值则返旧值。
  async fetch(key, kind, ttlMs, loader, { force = false } = {}) {
    const hit = this.peek(key);
    if (hit && hit.fresh && !force) { this.stats.hits++; return hit.value; }
    if (hit && !force) {
      this.stats.stale++;
      this.refresh(key, kind, ttlMs, loader).catch(() => {});
      return hit.value;
    }
    if (!hit) this.stats.misses++;
    try {
      return await this.refresh(key, kind, ttlMs, loader);
    } catch (e) {
      if (hit) return hit.value; // 拉新失败保留旧数据
      throw e;
    }
  }

  refresh(key, kind, ttlMs, loader) {
    if (this.inflight.has(key)) return this.inflight.get(key);
    const job = (async () => {
      try {
        const value = await loader();
        this.put(key, kind, value, ttlMs);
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

  invalidate(prefix) { return this.store.cacheDeletePrefix(prefix || ''); }
  clear() { return this.store.cacheClear(); }

  status() {
    const s = this.store.cacheStats();
    return {
      entries: s.entries, bytes: s.bytes, byKind: s.byKind,
      maxEntries: this.maxEntries, maxBytes: this.maxBytes,
      hits: this.stats.hits, misses: this.stats.misses, stale: this.stats.stale,
      refreshes: this.stats.refreshes, errors: this.stats.errors,
      inflight: this.inflight.size,
    };
  }
}

module.exports = { DataCache, DEFAULT_MAX_ENTRIES, DEFAULT_MAX_BYTES };
