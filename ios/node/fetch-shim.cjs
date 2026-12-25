// nodejs-mobile iOS 运行时专用的最小 fetch 实现。
// 背景：nodejs-mobile 的 V8 以 jitless 构建，没有 WebAssembly 全局，而 Node 内置 fetch（undici）
// 的 HTTP 解析器是 WebAssembly 版 llhttp —— 出站请求全部报「WebAssembly is not defined」。
// 入站（node:http 服务端）用原生解析器不受影响，所以只有 fetch 需要垫片。
//
// 覆盖后端实际用到的能力（见 scripts/check-embedded.mts 的垫片断言）：
// - 入参：string URL；init: method / headers（普通对象）/ body（string、Buffer、FormData）/ signal；
// - AbortSignal（含 AbortSignal.timeout）触发时以 AbortError 拒绝并销毁连接；
// - 301/302/303/307/308 重定向跟随（303 及 301/302 对 POST 改写为 GET）；
// - 响应：ok / status / headers.get / json() / text() / arrayBuffer() / body（web ReadableStream，供 SSE 流式）。
// 不支持：Request/Response 对象入参、HTTP/2、自动解压（后端不发送 Accept-Encoding，无影响）。
// 桌面与普通服务器 Node 有完整 WebAssembly，不会走到这里（entry.cjs 做了特性检测）。
'use strict';

const http = require('node:http');
const https = require('node:https');
const { Readable, addAbortSignal } = require('node:stream');

function abortReason(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error) return reason;
  return new DOMException('This operation was aborted', 'AbortError');
}

function normalizeHeaders(input) {
  const headers = {};
  if (input && typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined || v === null) continue;
      headers[String(k).toLowerCase()] = Array.isArray(v) ? v.map(String).join(', ') : String(v);
    }
  }
  return headers;
}

async function serializeFormData(form) {
  const boundary = `----WeduBoardShim${Math.random().toString(16).slice(2)}`;
  const chunks = [];
  for (const [name, value] of form.entries()) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"`, 'utf8'));
    if (value && typeof value === 'object' && typeof value.arrayBuffer === 'function') {
      const filename = typeof value.name === 'string' && value.name ? value.name : 'blob';
      const type = value.type || 'application/octet-stream';
      chunks.push(Buffer.from(`; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`, 'utf8'));
      chunks.push(Buffer.from(await value.arrayBuffer()));
      chunks.push(Buffer.from('\r\n', 'utf8'));
    } else {
      chunks.push(Buffer.from(`\r\n\r\n${String(value)}\r\n`, 'utf8'));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

function requestOnce(url, method, headers, body, signal) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (err) {
      reject(new TypeError('fetch failed', { cause: err instanceof Error ? err : new Error(String(err)) }));
      return;
    }
    const mod = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!mod) {
      reject(new TypeError('fetch failed', { cause: new Error(`不支持的协议：${u.protocol}`) }));
      return;
    }
    if (signal && signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    let settled = false;
    let onAbort = null;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) signal.removeEventListener?.('abort', onAbort);
      fn(arg);
    };
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers,
      },
      (res) => finish(resolve, res),
    );
    req.on('error', fail);
    if (signal) {
      onAbort = () => {
        const reason = abortReason(signal);
        try {
          req.destroy(reason);
        } catch {
          /* 已结束 */
        }
        finish(reject, reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    function fail(err) {
      finish(reject, new TypeError('fetch failed', { cause: err }));
    }
    if (body && method !== 'GET' && method !== 'HEAD') req.write(body);
    req.end();
  });
}

function toResponse(res, url) {
  const headers = {};
  for (const [k, v] of Object.entries(res.headers)) {
    headers[String(k).toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
  }
  const status = res.statusCode || 0;
  const collect = async () => {
    const chunks = [];
    for await (const chunk of res) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    return Buffer.concat(chunks);
  };
  let webBody = null;
  const response = {
    url,
    status,
    ok: status >= 200 && status < 300,
    redirected: false,
    headers: {
      get(name) {
        return headers[String(name).toLowerCase()] ?? null;
      },
      has(name) {
        return String(name).toLowerCase() in headers;
      },
    },
    get body() {
      if (!webBody) webBody = Readable.toWeb(res);
      return webBody;
    },
    json: async () => JSON.parse((await collect()).toString('utf8')),
    text: async () => (await collect()).toString('utf8'),
    arrayBuffer: async () => (await collect()).buffer,
  };
  return response;
}

function createFetchShim() {
  return async function fetch(input, init = {}) {
    let url = String(input);
    let method = (init.method || 'GET').toUpperCase();
    const headers = normalizeHeaders(init.headers);
    let body = null;
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body === 'string') {
        body = Buffer.from(init.body, 'utf8');
      } else if (Buffer.isBuffer(init.body)) {
        body = init.body;
      } else if (typeof FormData !== 'undefined' && init.body instanceof FormData) {
        const form = await serializeFormData(init.body);
        body = form.body;
        if (!headers['content-type']) headers['content-type'] = form.contentType;
      } else if (init.body instanceof Uint8Array) {
        body = Buffer.from(init.body);
      } else {
        throw new TypeError('fetch shim: 不支持的 body 类型（仅 string / Buffer / FormData）');
      }
    }
    if (body && !headers['content-length']) headers['content-length'] = String(body.length);

    const signal = init.signal || null;
    for (let hop = 0; ; hop++) {
      const res = await requestOnce(url, method, headers, body, signal);
      const location = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(res.statusCode || 0) && location && hop < 5) {
        res.resume();
        const nextUrl = new URL(location, url);
        if (nextUrl.origin !== new URL(url).origin) {
          throw new TypeError('fetch failed', { cause: new Error('不允许跨源重定向') });
        }
        url = nextUrl.toString();
        if (method === 'POST' && res.statusCode !== 307 && res.statusCode !== 308) {
          method = 'GET';
          body = null;
          delete headers['content-length'];
          delete headers['content-type'];
        }
        continue;
      }
      if (signal) addAbortSignal(signal, res);
      return toResponse(res, url);
    }
  };
}

function installFetchShim({ force = false } = {}) {
  if (!force && typeof WebAssembly !== 'undefined') return false;
  const shim = createFetchShim();
  shim.__weduboardShim = true;
  globalThis.fetch = shim;
  return true;
}

module.exports = { installFetchShim };
