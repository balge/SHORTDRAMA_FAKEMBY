'use strict';
// SQLite 存储：用户/会话/用户数据/条目注册表/配置。零依赖，Node>=22.5 node:sqlite。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function openStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'shortdrama-fakemby.db'));
  // WAL + NORMAL：默认 journal=delete/synchronous=FULL 时每次写都 fsync，
  // NAS 机械盘上单次写 ~15ms，详情页批量注册分集会慢到数秒。WAL 下写合并刷盘，
  // 断电最多丢最近一笔未刷事务（进度/缓存类数据可接受），换数量级写入性能。
  try { db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA cache_size=-32000; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=268435456;'); } catch {}
  db.exec(`
    CREATE TABLE IF NOT EXISTS users(
      id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL,
      pass_salt TEXT NOT NULL, pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, device TEXT,
      created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS userdata(
      user_id TEXT NOT NULL, item_id TEXT NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(user_id, item_id));
    CREATE TABLE IF NOT EXISTS items(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, widget_id TEXT, platform TEXT,
      link TEXT, parent_id TEXT, ep_index INTEGER, ep_number INTEGER, ep_link TEXT,
      title TEXT, meta_json TEXT, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS config(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS data_cache(
      key TEXT PRIMARY KEY, kind TEXT NOT NULL, value TEXT NOT NULL,
      size INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, last_access INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_data_cache_kind ON data_cache(kind);
    CREATE INDEX IF NOT EXISTS idx_data_cache_access ON data_cache(last_access);
  `);

  const _prepare = db.prepare.bind(db);
  const _stmtCache = new Map();
  db.prepare = sql => {
    let st = _stmtCache.get(sql);
    if (!st) { st = _prepare(sql); _stmtCache.set(sql, st); }
    return st;
  };
  const _sessionCache = new Map(); // tokenHash -> {user, until}，图片连发不逐张查库
  const hashPassword = (password, salt) =>
    crypto.scryptSync(String(password), salt, 64).toString('hex');

  return {
    db,
    // ---- users ----
    createUser(username, password) {
      username = String(username || '').trim();
      if (!username || !password) throw new Error('用户名和密码不能为空');
      if (this.findUser(username)) throw new Error('用户已存在');
      const id = crypto.randomUUID().replace(/-/g, '');
      const salt = crypto.randomBytes(16).toString('hex');
      db.prepare('INSERT INTO users(id,username,pass_salt,pass_hash,created_at) VALUES(?,?,?,?,?)')
        .run(id, username, salt, hashPassword(password, salt), Date.now());
      return { id, username };
    },
    findUser(username) {
      return db.prepare('SELECT * FROM users WHERE username=?').get(String(username || '')) || null;
    },
    getUser(id) {
      const r = db.prepare('SELECT id,username,created_at FROM users WHERE id=?').get(String(id || ''));
      return r || null;
    },
    listUsers() {
      return db.prepare('SELECT id,username,created_at FROM users ORDER BY created_at').all();
    },
    deleteUser(id) {
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      db.prepare('DELETE FROM userdata WHERE user_id=?').run(id);
      return db.prepare('DELETE FROM users WHERE id=?').run(id).changes > 0;
    },
    verifyUser(username, password) {
      const u = this.findUser(username);
      if (!u) return null;
      const candidate = Buffer.from(hashPassword(password, u.pass_salt), 'hex');
      const stored = Buffer.from(u.pass_hash, 'hex');
      if (candidate.length !== stored.length || !crypto.timingSafeEqual(candidate, stored)) return null;
      return { id: u.id, username: u.username };
    },
    // ---- sessions ----
    createSession(userId, device, ttlDays = 180) {
      const token = 'sess_' + crypto.randomBytes(32).toString('hex');
      const hash = crypto.createHash('sha256').update(token).digest('hex');
      const now = Date.now();
      db.prepare('INSERT INTO sessions(token_hash,user_id,device,created_at,last_seen,expires_at) VALUES(?,?,?,?,?,?)')
        .run(hash, userId, String(device || ''), now, now, now + ttlDays * 86400000);
      return token;
    },
    userByToken(token) {
      if (!token) return null;
      const hash = crypto.createHash('sha256').update(String(token)).digest('hex');
      const cached = _sessionCache.get(hash);
      if (cached && cached.until > Date.now()) return cached.user;
      const r = db.prepare('SELECT * FROM sessions WHERE token_hash=?').get(hash);
      if (!r || r.expires_at < Date.now()) return null;
      // last_seen 节流更新：每请求写库是详情慢的帮凶之一，1 小时刷一次足够
      if (Date.now() - r.last_seen > 3600000) {
        db.prepare('UPDATE sessions SET last_seen=?, expires_at=? WHERE token_hash=?')
          .run(Date.now(), Date.now() + 180 * 86400000, hash);
      }
      const user = this.getUser(r.user_id);
      if (user) _sessionCache.set(hash, { user, until: Date.now() + 60000 });
      return user;
    },
    revokeUserSessions(userId) {
      _sessionCache.clear();
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);
    },
    // ---- userdata ----
    getUserData(userId, itemId) {
      const r = db.prepare('SELECT json FROM userdata WHERE user_id=? AND item_id=?').get(userId, itemId);
      return r ? JSON.parse(r.json) : null;
    },
    setUserData(userId, itemId, patch) {
      const cur = this.getUserData(userId, itemId) || {};
      const next = { ...cur, ...patch, LastActivityDate: Date.now() };
      db.prepare(`INSERT INTO userdata(user_id,item_id,json,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(user_id,item_id) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at`)
        .run(userId, itemId, JSON.stringify(next), Date.now());
      return next;
    },
    listUserData(userId) {
      return db.prepare('SELECT item_id,json,updated_at FROM userdata WHERE user_id=? ORDER BY updated_at DESC')
        .all(userId).map(r => ({ itemId: r.item_id, data: JSON.parse(r.json), updatedAt: r.updated_at }));
    },
    // ---- items registry ----
    putItem(rec) {
      db.prepare(`INSERT INTO items(id,kind,widget_id,platform,link,parent_id,ep_index,ep_number,ep_link,title,meta_json,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, widget_id=excluded.widget_id,
          platform=excluded.platform, link=excluded.link, parent_id=excluded.parent_id,
          ep_index=excluded.ep_index, ep_number=excluded.ep_number, ep_link=excluded.ep_link,
          title=excluded.title, meta_json=excluded.meta_json, updated_at=excluded.updated_at`)
        .run(rec.id, rec.kind, rec.widgetId || null, rec.platform || null, rec.link || null,
          rec.parentId || null, rec.epIndex ?? null, rec.epNumber ?? null, rec.epLink || null,
          rec.title || null, JSON.stringify(rec.meta || {}), Date.now());
      return rec.id;
    },
    // 批量注册条目：单事务写入（详情页 500 集逐条 autocommit 是秒级慢的主因）
    putItems(records) {
      if (!records || !records.length) return 0;
      const stmt = db.prepare(`INSERT INTO items(id,kind,widget_id,platform,link,parent_id,ep_index,ep_number,ep_link,title,meta_json,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, widget_id=excluded.widget_id,
          platform=excluded.platform, link=excluded.link, parent_id=excluded.parent_id,
          ep_index=excluded.ep_index, ep_number=excluded.ep_number, ep_link=excluded.ep_link,
          title=excluded.title, meta_json=excluded.meta_json, updated_at=excluded.updated_at`);
      const now = Date.now();
      db.exec('BEGIN');
      try {
        for (const rec of records) {
          stmt.run(rec.id, rec.kind, rec.widgetId || null, rec.platform || null, rec.link || null,
            rec.parentId || null, rec.epIndex ?? null, rec.epNumber ?? null, rec.epLink || null,
            rec.title || null, JSON.stringify(rec.meta || {}), now);
        }
        db.exec('COMMIT');
      } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
      return records.length;
    },
    getItem(id) {
      const r = db.prepare('SELECT * FROM items WHERE id=?').get(String(id || ''));
      if (!r) return null;
      return {
        id: r.id, kind: r.kind, widgetId: r.widget_id, platform: r.platform, link: r.link,
        parentId: r.parent_id, epIndex: r.ep_index, epNumber: r.ep_number, epLink: r.ep_link,
        title: r.title, meta: r.meta_json ? JSON.parse(r.meta_json) : {},
      };
    },
    // ---- config ----
    configGet(key, fallback = null) {
      const r = db.prepare('SELECT value FROM config WHERE key=?').get(key);
      if (!r) return fallback;
      try { return JSON.parse(r.value); } catch { return r.value; }
    },
    configSet(key, value) {
      db.prepare('INSERT INTO config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(key, JSON.stringify(value));
    },
    // ---- data cache（列表/详情/搜索/封面海报 URL，落盘重启不丢）----
    cacheGet(key) {
      const r = db.prepare('SELECT * FROM data_cache WHERE key=?').get(String(key));
      if (!r) return null;
      // last_access 节流：淘汰精度到分钟足够，避免每命中一次写一次库
      if (Date.now() - r.last_access > 60000) {
        db.prepare('UPDATE data_cache SET last_access=? WHERE key=?').run(Date.now(), String(key));
      }
      try {
        return { value: JSON.parse(r.value), kind: r.kind, updatedAt: r.updated_at, expiresAt: r.expires_at, size: r.size };
      } catch { return null; }
    },
    cacheSet(key, kind, value, updatedAt, expiresAt) {
      const text = JSON.stringify(value);
      db.prepare(`INSERT INTO data_cache(key,kind,value,size,updated_at,expires_at,last_access)
        VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(key) DO UPDATE SET kind=excluded.kind, value=excluded.value,
          size=excluded.size, updated_at=excluded.updated_at,
          expires_at=excluded.expires_at, last_access=excluded.last_access`)
        .run(String(key), String(kind), text, Buffer.byteLength(text), updatedAt, expiresAt, updatedAt);
      return Buffer.byteLength(text);
    },
    cacheDeletePrefix(prefix) {
      if (!prefix) return db.prepare('DELETE FROM data_cache').run().changes;
      return db.prepare('DELETE FROM data_cache WHERE key LIKE ? ESCAPE ?')
        .run(String(prefix).replace(/[%_\\]/g, c => '\\' + c) + '%', '\\').changes;
    },
    cacheClear() { return db.prepare('DELETE FROM data_cache').run().changes; },
    cacheStats() {
      const total = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS bytes FROM data_cache').get();
      const byKind = {};
      for (const r of db.prepare(
        'SELECT kind, COUNT(*) AS n, COALESCE(SUM(size),0) AS bytes, MAX(updated_at) AS latest FROM data_cache GROUP BY kind').all()) {
        byKind[r.kind] = { entries: r.n, bytes: r.bytes, latestAt: r.latest };
      }
      return { entries: total.n, bytes: total.bytes, byKind };
    },
    // 超容量按最近最少使用淘汰（last_access 最旧先删）
    cachePrune(maxEntries, maxBytes) {
      let removed = 0;
      for (;;) {
        const s = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS bytes FROM data_cache').get();
        if (s.n <= maxEntries && s.bytes <= maxBytes) break;
        const excess = Math.max(s.n - maxEntries, 1);
        const batch = Math.min(50, excess);
        const r = db.prepare(
          'DELETE FROM data_cache WHERE key IN (SELECT key FROM data_cache ORDER BY last_access ASC LIMIT ?)')
          .run(batch);
        if (!r.changes) break;
        removed += r.changes;
      }
      return removed;
    },
    close() { try { db.close(); } catch {} },
  };
}

module.exports = { openStore };
