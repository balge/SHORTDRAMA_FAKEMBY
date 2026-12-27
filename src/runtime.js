'use strict';

/**
 * WidgetRuntime — runs Rex/Forward-style widget modules inside a node:vm
 * sandbox and exposes their top-level functions (loadList / loadDetail /
 * loadResource / search / dynamic enum functions) to the host.
 *
 * Zero dependencies, Node >= 22.5 (uses global fetch + webcrypto).
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const util = require('node:util');
const nodeCrypto = require('node:crypto');

const { webcrypto } = nodeCrypto;

const MAX_LOG_ENTRIES = 100;
const DEFAULT_SCRIPT_TIMEOUT_MS = 10000;
const DEFAULT_HTTP_TIMEOUT_MS = 30000;
const WIDGET_VERSION = '1.0.0';

// Appended to every module source. The arrow function closes over the
// script's lexical scope, so a direct eval inside it can resolve top-level
// const/let/function declarations that never land on the global object.
const EPILOGUE = `
;Object.defineProperty(globalThis, '__fakemby_capture__', {
  value: function (name) {
    try { return eval(name); } catch (e) { return undefined; }
  },
  configurable: true,
  writable: true,
});
`;

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

// 可重试判定：网络层错误码、fetch 失败、HTTP 429/5xx、上游请求超时。
// invoke 自身超时（模块卡死）与参数/业务错误不重试。
const RETRYABLE_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EAI_AGAIN',
  'ENOTFOUND', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
function isRetryableInvokeError(err) {
  if (!err) return false;
  const msg = String(err.message || err);
  if (/^invoke .* timed out after/.test(msg)) return false;
  if (/invoke: (widget not found|function .* not found|invalid function name)/.test(msg)) return false;
  if (err.code && RETRYABLE_CODES.has(String(err.code))) return true;
  if (err.cause && err.cause.code && RETRYABLE_CODES.has(String(err.cause.code))) return true;
  if (/\bHTTP (429|5\d\d)\b/.test(msg)) return true;
  if (/\bHTTP 4\d\d\b/.test(msg)) return false;
  return /fetch failed|socket hang up|network|timed out|timeout|请求失败|网络|超时|连接(失败|重置|中断|被拒绝)|上游.*(失败|不可用)|service unavailable|bad gateway|gateway time-?out/i.test(msg);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  // Cross-realm safe: objects created inside the vm have that realm's
  // Object.prototype, whose own prototype is null.
  const proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/** Bring vm-realm data back into the host realm (plain objects/arrays get
 *  host prototypes, so deepStrictEqual / instanceof behave for callers).
 *  Values structuredClone cannot handle (functions etc.) pass through. */
function normalize(value) {
  if (value === null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

function readJsonFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return {};
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    // Missing or corrupt file: start from an empty store rather than
    // breaking every module that touches storage/cache.
    return {};
  }
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${nodeCrypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function safeFileName(id) {
  const cleaned = String(id).replace(/[^A-Za-z0-9._-]/g, '_');
  if (cleaned === String(id) && cleaned !== '' && cleaned !== '.' && cleaned !== '..') {
    return cleaned;
  }
  // Sanitization changed the id (or it was unusable): suffix a short hash so
  // distinct ids cannot collide on the same file.
  const hash = nodeCrypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 8);
  const base = cleaned === '' || cleaned === '.' || cleaned === '..' ? 'widget' : cleaned;
  return `${base}-${hash}`;
}

/** Best-effort pre-scan so top-level Widget.storage calls during module
 *  evaluation already land in the right per-widget file. The authoritative
 *  id is read from WidgetMetadata after the script runs. */
function prescanWidgetId(source) {
  const metaIdx = source.indexOf('WidgetMetadata');
  if (metaIdx === -1) return null;
  const windowText = source.slice(metaIdx, metaIdx + 4000);
  const match = windowText.match(/\bid\s*:\s*(['"`])((?:\\.|(?!\1).)*)\1/);
  return match ? match[2] : null;
}

function globalParamDefaults(globalParams) {
  const defaults = {};
  if (Array.isArray(globalParams)) {
    for (const param of globalParams) {
      if (!param || typeof param !== 'object' || typeof param.name !== 'string') continue;
      if ('default' in param) defaults[param.name] = param.default;
      else if ('value' in param) defaults[param.name] = param.value;
    }
  } else if (isPlainObject(globalParams)) {
    for (const [name, param] of Object.entries(globalParams)) {
      if (isPlainObject(param)) {
        if ('default' in param) defaults[name] = param.default;
        else if ('value' in param) defaults[name] = param.value;
      } else {
        defaults[name] = param;
      }
    }
  }
  return defaults;
}

// ---------------------------------------------------------------------------
// crypto shim: webcrypto + Node-style createHash etc.
// (webcrypto accessors brand-check `this`, so delegate through getters /
// bound wrappers instead of Object.create(webcrypto).)
// ---------------------------------------------------------------------------

function makeCrypto() {
  return {
    get subtle() {
      return webcrypto.subtle;
    },
    randomUUID() {
      return webcrypto.randomUUID();
    },
    getRandomValues(array) {
      return webcrypto.getRandomValues(array);
    },
    // Compatibility shims for modules written against Node's crypto.
    createHash(algorithm, options) {
      return nodeCrypto.createHash(algorithm, options);
    },
    createHmac(algorithm, key, options) {
      return nodeCrypto.createHmac(algorithm, key, options);
    },
    randomBytes(size, callback) {
      return nodeCrypto.randomBytes(size, callback);
    },
  };
}

// ---------------------------------------------------------------------------
// Widget.html / Widget.tmdb stubs: fail loudly, never fake data.
// ---------------------------------------------------------------------------

function cheerioError() {
  return new Error(
    'Widget.html.load is not available: cheerio is not bundled in this runtime, ' +
      'so HTML selector queries cannot be performed'
  );
}

function makeHtmlStub() {
  return {
    load() {
      const target = function () {
        throw cheerioError();
      };
      return new Proxy(target, {
        apply() {
          throw cheerioError();
        },
        get(obj, prop) {
          if (typeof prop === 'symbol' || prop === 'then') return undefined;
          return function () {
            throw cheerioError();
          };
        },
      });
    },
  };
}

function makeTmdbStub() {
  const fail = () => {
    throw new Error('Widget.tmdb is not available: this project does not use TMDB');
  };
  return new Proxy(
    {},
    {
      get(_obj, prop) {
        if (typeof prop === 'symbol' || prop === 'then') return undefined;
        return fail;
      },
    }
  );
}

// ---------------------------------------------------------------------------
// WidgetRuntime
// ---------------------------------------------------------------------------

class WidgetRuntime {
  constructor({ dataDir, scriptTimeoutMs = DEFAULT_SCRIPT_TIMEOUT_MS } = {}) {
    this.dataDir = dataDir ? path.resolve(dataDir) : path.resolve('data');
    this.scriptTimeoutMs = scriptTimeoutMs;
    this.storageDir = path.join(this.dataDir, 'storage');
    this.cacheFile = path.join(this.dataDir, 'cache.json');
    this.widgets = new Map(); // id -> entry
    this._invokeSeq = 0;
    fs.mkdirSync(this.storageDir, { recursive: true });
  }

  // -- loading -------------------------------------------------------------

  loadSource(sourceCode, { file, timeoutMs } = {}) {
    if (typeof sourceCode !== 'string' || sourceCode.length === 0) {
      throw new Error('loadSource: sourceCode must be a non-empty string');
    }

    const entry = {
      id: prescanWidgetId(sourceCode),
      meta: null,
      logs: [],
      timers: new Set(),
      sandbox: null,
      capture: null,
    };

    const sandbox = this._makeSandbox(entry);
    entry.sandbox = sandbox;
    vm.createContext(sandbox);

    const script = new vm.Script(sourceCode + EPILOGUE, {
      filename: file || `${entry.id || 'widget'}.js`,
    });
    script.runInContext(sandbox, { timeout: timeoutMs || this.scriptTimeoutMs });

    entry.capture =
      typeof sandbox.__fakemby_capture__ === 'function'
        ? sandbox.__fakemby_capture__
        : () => undefined;

    const meta = entry.capture('WidgetMetadata') || sandbox.WidgetMetadata;
    if (!meta || typeof meta !== 'object' || typeof meta.id !== 'string' || meta.id === '') {
      this._clearTimers(entry);
      throw new Error(
        `loadSource${file ? ` (${file})` : ''}: WidgetMetadata.id is missing or not a non-empty string`
      );
    }

    entry.id = meta.id;
    entry.meta = meta;

    const previous = this.widgets.get(meta.id);
    if (previous && previous !== entry) this._clearTimers(previous);
    this.widgets.set(meta.id, entry);
    return meta.id;
  }

  loadFile(filePath) {
    const sourceCode = fs.readFileSync(filePath, 'utf8');
    return this.loadSource(sourceCode, { file: filePath });
  }

  remove(widgetId) {
    const entry = this.widgets.get(widgetId);
    if (!entry) return false;
    this._clearTimers(entry);
    this.widgets.delete(widgetId);
    return true;
  }

  get(widgetId) {
    const entry = this.widgets.get(widgetId);
    if (!entry) return undefined;
    return { id: entry.id, meta: normalize(entry.meta), logs: entry.logs.slice() };
  }

  list() {
    return Array.from(this.widgets.values(), (entry) => ({
      id: entry.id,
      title: entry.meta.title || entry.meta.name || entry.id,
      version: entry.meta.version != null ? entry.meta.version : null,
      modules: normalize(entry.meta.modules || []),
      search: normalize(entry.meta.search || null),
      globalParams: normalize(entry.meta.globalParams || null),
    }));
  }

  // -- invocation ----------------------------------------------------------

  // 上游拉失败自动重试：列表/详情/解析/搜索/动态选项都经 invoke，中央层
  // 统一覆盖。只重试可恢复的网络/上游错误（连接重置、DNS、HTTP 429/5xx、
  // 上游超时），参数无效/函数不存在/4xx 不重试；最多 2 次重试，指数退避
  // 600ms→1800ms 带抖动；单次尝试已耗时 >20s 不再重试，避免拖慢切集。
  async invoke(widgetId, functionName, params, { timeoutMs = 60000, retries = 2 } = {}) {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const started = Date.now();
      try {
        return await this._invokeOnce(widgetId, functionName, params, { timeoutMs });
      } catch (err) {
        lastErr = err;
        const elapsed = Date.now() - started;
        if (attempt >= retries || elapsed > 20000 || !isRetryableInvokeError(err)) throw err;
        const backoff = 600 * Math.pow(3, attempt) + Math.random() * 300;
        await new Promise(r => setTimeout(r, backoff));
      }
    }
    throw lastErr;
  }

  async _invokeOnce(widgetId, functionName, params, { timeoutMs = 60000 } = {}) {
    const entry = this.widgets.get(widgetId);
    if (!entry) throw new Error(`invoke: widget not found: ${widgetId}`);
    if (typeof functionName !== 'string' || !IDENTIFIER_RE.test(functionName)) {
      throw new Error(`invoke: invalid function name: ${String(functionName)}`);
    }

    let fn = entry.capture(functionName);
    if (typeof fn !== 'function' && typeof entry.sandbox[functionName] === 'function') {
      fn = entry.sandbox[functionName];
    }
    if (typeof fn !== 'function') {
      throw new Error(`invoke: function ${functionName} not found in widget ${widgetId}`);
    }

    let arg;
    if (typeof params === 'string' || Array.isArray(params)) {
      arg = params;
    } else if (isPlainObject(params) || params == null) {
      arg = { ...globalParamDefaults(entry.meta.globalParams), ...(params || {}) };
    } else {
      arg = params;
    }

    // Run the synchronous part through vm so a blocking infinite loop is
    // interrupted by the vm timeout; the async part is bounded by a race.
    const holderKey = `__fakemby_invoke_${++this._invokeSeq}__`;
    entry.sandbox[holderKey] = { fn, arg };
    let result;
    try {
      const script = new vm.Script(`(0, ${holderKey}.fn)(${holderKey}.arg)`, {
        filename: `invoke:${widgetId}:${functionName}`,
      });
      result = script.runInContext(entry.sandbox, {
        timeout: Math.max(1, Math.floor(timeoutMs)),
      });
    } catch (err) {
      if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
        throw new Error(
          `invoke ${functionName} on widget ${widgetId} timed out after ${timeoutMs}ms`
        );
      }
      throw err;
    } finally {
      delete entry.sandbox[holderKey];
    }

    if (!result || typeof result.then !== 'function') return normalize(result);

    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `invoke ${functionName} on widget ${widgetId} timed out after ${timeoutMs}ms`
          )
        );
      }, timeoutMs);
    });
    try {
      return normalize(await Promise.race([result, timeout]));
    } finally {
      clearTimeout(timer);
    }
  }

  // -- sandbox construction ------------------------------------------------

  _clearTimers(entry) {
    for (const id of entry.timers) {
      clearTimeout(id);
      clearInterval(id);
    }
    entry.timers.clear();
  }

  _makeSandbox(entry) {
    const pushLog = (level) => (...args) => {
      entry.logs.push({
        level,
        message: util.format(...args),
        time: Date.now(),
      });
      if (entry.logs.length > MAX_LOG_ENTRIES) {
        entry.logs.splice(0, entry.logs.length - MAX_LOG_ENTRIES);
      }
    };

    const sandboxSetTimeout = (callback, delay, ...rest) => {
      const id = setTimeout(
        (...cbArgs) => {
          entry.timers.delete(id);
          callback(...cbArgs);
        },
        delay,
        ...rest
      );
      entry.timers.add(id);
      return id;
    };
    const sandboxSetInterval = (callback, delay, ...rest) => {
      const id = setInterval(callback, delay, ...rest);
      // Background polling must not keep the host process alive.
      if (typeof id.unref === 'function') id.unref();
      entry.timers.add(id);
      return id;
    };
    const sandboxClearTimer = (id) => {
      entry.timers.delete(id);
      clearTimeout(id);
      clearInterval(id);
    };

    const widget = {
      version: WIDGET_VERSION,
      http: this._makeHttp(),
      storage: this._makeStorage(entry),
      sharedCache: this._makeSharedCache(),
      html: makeHtmlStub(),
      tmdb: makeTmdbStub(),
      callAsync() {
        throw new Error(
          'Widget.callAsync is not implemented in this runtime; ' +
            'modules should fall back to Widget.http.request'
        );
      },
    };

    return {
      console: {
        log: pushLog('log'),
        info: pushLog('info'),
        warn: pushLog('warn'),
        error: pushLog('error'),
        debug: pushLog('debug'),
        trace: pushLog('trace'),
      },
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      atob,
      btoa,
      setTimeout: sandboxSetTimeout,
      clearTimeout: sandboxClearTimer,
      setInterval: sandboxSetInterval,
      clearInterval: sandboxClearTimer,
      queueMicrotask,
      AbortController,
      AbortSignal,
      structuredClone,
      Buffer,
      crypto: makeCrypto(),
      Widget: widget,
    };
  }

  // -- Widget.http ---------------------------------------------------------

  _makeHttp() {
    const request = (options) => this._httpRequest(options || {});
    const normalize = (urlOrOptions, maybeOptions) => {
      if (urlOrOptions && typeof urlOrOptions === 'object') return { ...urlOrOptions };
      return { ...(maybeOptions || {}), url: urlOrOptions };
    };
    return {
      request,
      get(urlOrOptions, options) {
        return request({ ...normalize(urlOrOptions, options), method: 'GET' });
      },
      post(urlOrOptions, dataOrOptions, maybeOptions) {
        if (urlOrOptions && typeof urlOrOptions === 'object') {
          return request({ ...urlOrOptions, method: 'POST' });
        }
        // post(url, data, options) or post(url, optionsWithData)
        if (
          maybeOptions === undefined &&
          isPlainObject(dataOrOptions) &&
          ('data' in dataOrOptions || 'headers' in dataOrOptions || 'params' in dataOrOptions)
        ) {
          return request({ ...dataOrOptions, url: urlOrOptions, method: 'POST' });
        }
        return request({
          ...(maybeOptions || {}),
          url: urlOrOptions,
          data: dataOrOptions,
          method: 'POST',
        });
      },
    };
  }

  async _httpRequest(options) {
    const {
      url,
      method = 'GET',
      headers = {},
      data,
      params,
      timeout,
      base64Data = false,
      allow_redirects,
      allowRedirects,
    } = options;

    if (!url || typeof url !== 'string') {
      throw new Error('Widget.http.request: url is required');
    }
    const verb = String(method).toUpperCase();

    const target = new URL(url);
    const query = { ...(isPlainObject(params) ? params : {}) };
    let body = data;
    if ((verb === 'GET' || verb === 'HEAD') && isPlainObject(body)) {
      // fetch forbids a body on GET/HEAD; treat object data as query params.
      Object.assign(query, body);
      body = undefined;
    }
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) target.searchParams.append(key, String(item));
      } else {
        target.searchParams.append(key, String(value));
      }
    }

    const finalHeaders = {};
    for (const [key, value] of Object.entries(headers || {})) {
      if (value !== undefined && value !== null) finalHeaders[key] = String(value);
    }
    const hasHeader = (name) =>
      Object.keys(finalHeaders).some((k) => k.toLowerCase() === name);
    const contentType = () => {
      const key = Object.keys(finalHeaders).find((k) => k.toLowerCase() === 'content-type');
      return key ? finalHeaders[key].toLowerCase() : '';
    };

    let fetchBody;
    if (body !== undefined && body !== null && verb !== 'GET' && verb !== 'HEAD') {
      if (typeof body === 'string' || body instanceof URLSearchParams) {
        fetchBody = body;
      } else if (
        Buffer.isBuffer(body) ||
        ArrayBuffer.isView(body) ||
        Object.prototype.toString.call(body) === '[object ArrayBuffer]'
      ) {
        fetchBody = body;
      } else if (isPlainObject(body) || Array.isArray(body)) {
        if (contentType().includes('application/x-www-form-urlencoded')) {
          const form = new URLSearchParams();
          for (const [key, value] of Object.entries(body)) {
            if (value !== undefined && value !== null) form.append(key, String(value));
          }
          fetchBody = form;
        } else {
          fetchBody = JSON.stringify(body);
          if (!hasHeader('content-type')) finalHeaders['Content-Type'] = 'application/json';
        }
      } else {
        fetchBody = String(body);
      }
    }

    // Rex modules write timeout in seconds (e.g. timeout: 25). Values up to
    // 120 are treated as seconds; larger values are already milliseconds.
    let timeoutMs = DEFAULT_HTTP_TIMEOUT_MS;
    if (timeout !== undefined && timeout !== null) {
      const numeric = Number(timeout);
      if (Number.isFinite(numeric)) {
        if (numeric === 0) timeoutMs = 0; // no timeout
        else if (numeric > 0 && numeric <= 120) timeoutMs = numeric * 1000;
        else timeoutMs = numeric;
      }
    }

    const allowRedirect = allow_redirects !== undefined ? allow_redirects : allowRedirects;
    const httpT0 = Date.now();
    let response;
    try {
      response = await fetch(target, {
        method: verb,
        headers: finalHeaders,
        body: fetchBody,
        redirect: allowRedirect === false ? 'manual' : 'follow',
        signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
      });
    } catch (err) {
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new Error(
          `Widget.http.request timed out after ${timeoutMs}ms: ${verb} ${target.href}`
        );
      }
      throw err;
    }

    const httpMs = Date.now() - httpT0;
    if (httpMs > 2000) console.log('[http-slow]', verb, target.host + target.pathname, response.status, httpMs + 'ms');
    const responseHeaders = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    if (typeof response.headers.getSetCookie === 'function') {
      const cookies = response.headers.getSetCookie();
      if (cookies.length > 0) responseHeaders['set-cookie'] = cookies.join(', ');
    }

    let responseData;
    if (base64Data) {
      responseData = Buffer.from(await response.arrayBuffer()).toString('base64');
    } else {
      const text = await response.text();
      const type = (responseHeaders['content-type'] || '').toLowerCase();
      if (type.includes('json') && text) {
        try {
          responseData = JSON.parse(text);
        } catch {
          responseData = text;
        }
      } else {
        responseData = text;
      }
    }

    return { data: responseData, status: response.status, headers: responseHeaders };
  }

  // -- Widget.storage ------------------------------------------------------

  _storageFile(entry) {
    if (!entry.id) {
      throw new Error('Widget.storage used before WidgetMetadata.id was known');
    }
    return path.join(this.storageDir, `${safeFileName(entry.id)}.json`);
  }

  _makeStorage(entry) {
    const runtime = this;
    return {
      get(key, defaultValue) {
        const store = readJsonFile(runtime._storageFile(entry));
        return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : defaultValue;
      },
      set(key, value) {
        const file = runtime._storageFile(entry);
        const store = readJsonFile(file);
        if (value === undefined) delete store[key];
        else store[key] = value;
        writeJsonFile(file, store);
      },
      remove(key) {
        const file = runtime._storageFile(entry);
        const store = readJsonFile(file);
        delete store[key];
        writeJsonFile(file, store);
      },
      clear() {
        writeJsonFile(runtime._storageFile(entry), {});
      },
      keys() {
        return Object.keys(readJsonFile(runtime._storageFile(entry)));
      },
    };
  }

  // -- Widget.sharedCache --------------------------------------------------

  _makeSharedCache() {
    const runtime = this;
    const load = () => readJsonFile(runtime.cacheFile);
    const prune = (cache) => {
      const now = Date.now();
      let changed = false;
      for (const ns of Object.keys(cache)) {
        if (!isPlainObject(cache[ns])) {
          delete cache[ns];
          changed = true;
          continue;
        }
        for (const key of Object.keys(cache[ns])) {
          const item = cache[ns][key];
          if (!item || typeof item !== 'object' || (item.expiresAt && item.expiresAt <= now)) {
            delete cache[ns][key];
            changed = true;
          }
        }
        if (Object.keys(cache[ns]).length === 0) {
          delete cache[ns];
          changed = true;
        }
      }
      return changed;
    };

    return {
      get(ns, key) {
        if (key === undefined) {
          key = ns;
          ns = 'default';
        }
        const cache = load();
        const changed = prune(cache);
        if (changed) writeJsonFile(runtime.cacheFile, cache);
        const bucket = cache[ns];
        return bucket && Object.prototype.hasOwnProperty.call(bucket, key)
          ? bucket[key].value
          : undefined;
      },
      set(ns, key, value, ttlSeconds) {
        const cache = load();
        prune(cache);
        if (!isPlainObject(cache[ns])) cache[ns] = {};
        cache[ns][key] = {
          value,
          expiresAt:
            ttlSeconds !== undefined && ttlSeconds !== null && Number(ttlSeconds) > 0
              ? Date.now() + Number(ttlSeconds) * 1000
              : null,
        };
        writeJsonFile(runtime.cacheFile, cache);
      },
      remove(ns, key) {
        const cache = load();
        prune(cache);
        if (cache[ns]) {
          delete cache[ns][key];
          if (Object.keys(cache[ns]).length === 0) delete cache[ns];
        }
        writeJsonFile(runtime.cacheFile, cache);
      },
      keys(ns) {
        const cache = load();
        if (prune(cache)) writeJsonFile(runtime.cacheFile, cache);
        if (ns === undefined) return Object.keys(cache);
        return cache[ns] ? Object.keys(cache[ns]) : [];
      },
    };
  }
}

module.exports = { WidgetRuntime, isRetryableInvokeError };
