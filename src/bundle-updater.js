'use strict';
// 加密包轮询更新：拉 md5 -> 变了才拉包 -> 请求解密服务 -> 沙箱自检 -> 全过才切换，失败保留旧版。
// 配置与代码分离：本模块只换模块运行时，不碰用户配置/库映射/用户数据。
const crypto = require('crypto');

const md5Hex = buf => crypto.createHash('md5').update(buf).digest('hex');

class BundleUpdater {
  constructor({ runtime, store, getConfig, createRuntime, log = console }) {
    this.runtime = runtime;
    this.store = store;
    this.getConfig = getConfig;         // () -> {bundleMd5Url, bundleEncUrl, decryptUrl}
    this.createRuntime = createRuntime; // () -> 新的 WidgetRuntime（自检用影子运行时）
    this.log = log;
    this.state = store.configGet('bundleState', { md5: null, version: null, updatedAt: null, lastError: null, lastCheckAt: null });
    this.timer = null;
    this.checking = false;
    this.loadedMd5 = null; // 本进程已加载进运行时的包 md5（重启后为空）
  }

  status() { return { ...this.state, checking: this.checking }; }

  saveState() { this.store.configSet('bundleState', this.state); }

  start(intervalMin = 360) {
    this.stop();
    if (!intervalMin || intervalMin <= 0) return;
    this.timer = setInterval(() => { this.checkAndUpdate().catch(() => {}); }, intervalMin * 60000);
    if (this.timer.unref) this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async fetchText(url) {
    const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error('GET ' + url + ' -> ' + r.status);
    return r.text();
  }

  // 自检：影子运行时加载全部模块，并对每个模块实调一次首个列表入口
  async selfTest(bundle) {
    const shadow = this.createRuntime();
    const loaded = [];
    for (const m of bundle.modules || []) {
      const id = shadow.loadSource(m.source, { file: m.file });
      loaded.push(id);
    }
    if (!loaded.length) throw new Error('包内无模块');
    for (const id of loaded) {
      const meta = shadow.get(id).meta;
      const entry = (meta.modules || []).find(e => e.functionName && !/danmu|calendar|upcoming/i.test(e.id + e.title + e.functionName));
      if (!entry) continue;
      const params = { page: 1 };
      for (const p of entry.params || []) {
        if (p.default !== undefined) params[p.name] = p.default;
        else if (p.value !== undefined && p.value !== '') params[p.name] = p.value;
      }
      const result = await shadow.invoke(id, entry.functionName, params, { timeoutMs: 45000 });
      if (!Array.isArray(result)) throw new Error(id + ' ' + entry.functionName + ' 未返回数组');
    }
    return loaded;
  }

  async checkAndUpdate({ force = false } = {}) {
    if (this.checking) return { skipped: 'checking' };
    const cfg = this.getConfig() || {};
    if (!cfg.bundleMd5Url || !cfg.decryptUrl) return { skipped: 'not-configured' };
    this.checking = true;
    this.state.lastCheckAt = Date.now();
    try {
      const remoteMd5 = (await this.fetchText(cfg.bundleMd5Url)).trim().split(/\s+/)[0].toLowerCase();
      if (!/^[a-f0-9]{32}$/.test(remoteMd5)) throw new Error('远端 md5 格式异常');
      // md5 没变且本进程已加载才算 upToDate；重启后运行时是空的，
      // 即使 md5 与落盘状态一致也要重新拉包加载，否则库全空。
      if (!force && remoteMd5 === this.state.md5 && this.loadedMd5 === remoteMd5) {
        this.saveState(); return { upToDate: true, md5: remoteMd5 };
      }
      const alreadyVerified = remoteMd5 === this.state.md5;

      if (cfg.bundleEncUrl) {
        const r = await fetch(cfg.bundleEncUrl, { signal: AbortSignal.timeout(60000) });
        if (!r.ok) throw new Error('下载加密包失败 ' + r.status);
        const enc = Buffer.from(await r.arrayBuffer());
        if (md5Hex(enc) !== remoteMd5) throw new Error('加密包 md5 校验不一致');
      }

      const dr = await fetch(cfg.decryptUrl.replace(/\/$/, '') + '/decrypt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ md5: remoteMd5 }),
        signal: AbortSignal.timeout(60000),
      });
      if (!dr.ok) throw new Error('解密服务返回 ' + dr.status);
      const bundle = await dr.json();
      if (!bundle || !Array.isArray(bundle.modules)) throw new Error('解密结果格式异常');

      // 同 md5 之前已自检通过（重启恢复场景）跳过自检，加快启动
      if (!alreadyVerified) {
        try { await this.selfTest(bundle); this.state.lastError = null; } // 更新场景失败抛错，旧版保留
        catch (e) {
          // 首次安装没有旧版可保留：单个平台接口临时不可达不应让整包装不上，
          // 先加载全部模块，该平台恢复后自愈；面板状态里保留告警。
          const firstInstall = !this.loadedMd5 && this.runtime.list().length === 0;
          if (!firstInstall) throw e;
          this.state.lastError = '首次安装自检未全过（已先行加载）: ' + String(e && e.message || e);
          this.log.error('[bundle]', this.state.lastError);
        }
      }

      // 切换：先加载新模块，再移除包里已不存在的旧模块
      const before = new Set(this.runtime.list().map(m => m.id));
      const loaded = bundle.modules.map(m => this.runtime.loadSource(m.source, { file: m.file }));
      this.loadedMd5 = remoteMd5;
      for (const id of before) if (!loaded.includes(id)) this.runtime.remove(id);

      this.state = {
        md5: remoteMd5, version: bundle.version || null,
        updatedAt: Date.now(), lastError: this.state.lastError || null, lastCheckAt: this.state.lastCheckAt,
        modules: loaded,
      };
      this.saveState();
      this.log.log('[bundle] 已更新到', this.state.version, loaded.join(','));
      return { updated: true, version: this.state.version, modules: loaded };
    } catch (e) {
      this.state.lastError = String(e && e.message || e);
      this.saveState();
      this.log.error('[bundle] 更新失败，保留旧版:', this.state.lastError);
      return { error: this.state.lastError };
    } finally {
      this.checking = false;
    }
  }
}

module.exports = { BundleUpdater, md5Hex };
