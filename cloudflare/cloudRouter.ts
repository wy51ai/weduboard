// 零 eval / 零 new Function 的轻量 Web-Native 路由器（专为 Cloudflare Workers / Durable Objects 设计）。
// 实现了服务端 routes/*.ts 所需的 FastifyInstance 最小子集：
// - get/post/put/patch/delete + 静态段优先于 :param 段的确定性路由匹配；
// - register(plugin, { prefix }) 作用域隔离（前缀、preHandler 钩子、二进制 Content-Type 解析器）；
// - onRequest / preHandler / onSend / onClose / preClose 钩子；
// - reply.status / header / type / send 与绑定到 request.signal 的 reply.raw.on('close') 断连取消；
// - 无需打包 Fastify / find-my-way / ajv，彻底规避 workerd 的 EvalError 并显著减小 Worker 体积。
import type { FastifyInstance } from 'fastify';
import { ApiError } from '../server/src/errors.js';

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

interface RouteOptions {
  bodyLimit?: number;
  onRequest?: ((req: CloudRequest, reply: CloudReply) => unknown) | Array<(req: CloudRequest, reply: CloudReply) => unknown>;
  preHandler?: ((req: CloudRequest, reply: CloudReply) => unknown) | Array<(req: CloudRequest, reply: CloudReply) => unknown>;
}

type RouteHandler = (req: CloudRequest, reply: CloudReply) => unknown;

interface RegisteredRoute {
  method: HttpMethod;
  pattern: string;
  segments: string[];
  score: number;
  bodyLimit: number;
  onRequest: Array<(req: CloudRequest, reply: CloudReply) => unknown>;
  preHandler: Array<(req: CloudRequest, reply: CloudReply) => unknown>;
  binaryTypes: Set<string>;
  binaryLimit: number;
  handler: RouteHandler;
}

export interface CloudRequest {
  method: string;
  url: string;
  ip: string;
  headers: Record<string, string | undefined>;
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
}

export class CloudReply {
  statusCode = 200;
  readonly headers = new Headers();
  sent = false;
  payload: unknown = undefined;
  readonly raw: {
    writableFinished: boolean;
    on: (ev: string, fn: () => void) => void;
    once: (ev: string, fn: () => void) => void;
  };
  private readonly closeCallbacks = new Set<() => void>();

  constructor(signal?: AbortSignal) {
    const self = this;
    this.raw = {
      writableFinished: false,
      on(ev: string, fn: () => void) {
        if (ev === 'close') self.closeCallbacks.add(fn);
      },
      once(ev: string, fn: () => void) {
        if (ev === 'close') self.closeCallbacks.add(fn);
      },
    };
    if (signal) {
      const onAbort = () => {
        for (const fn of self.closeCallbacks) {
          try {
            fn();
          } catch {
            /* ignore */
          }
        }
        self.closeCallbacks.clear();
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  code(code: number): this {
    return this.status(code);
  }

  header(name: string, value: string | number | string[]): this {
    if (Array.isArray(value)) {
      this.headers.delete(name);
      for (const v of value) this.headers.append(name, v);
    } else {
      this.headers.set(name, String(value));
    }
    return this;
  }

  type(contentType: string): this {
    this.headers.set('content-type', contentType);
    return this;
  }

  send(payload?: unknown): this {
    this.payload = payload;
    this.sent = true;
    return this;
  }

  hijack(): this {
    return this;
  }

  markFinished() {
    this.raw.writableFinished = true;
    this.closeCallbacks.clear();
  }
}

function splitSegments(path: string): string[] {
  const clean = path.replace(/^\/+|\/+$/g, '');
  return clean ? clean.split('/') : [];
}

function joinPath(prefix: string, path: string): string {
  const p = prefix.replace(/\/+$/, '');
  const s = path.startsWith('/') ? path : `/${path}`;
  if (!p) return s;
  if (s === '/') return p || '/';
  return `${p}${s}`;
}

function computeScore(segments: string[]): number {
  let score = 0;
  for (let i = 0; i < segments.length; i++) {
    score = score * 3 + (segments[i]!.startsWith(':') ? 1 : 2);
  }
  return score;
}

function toHookList(h?: ((req: CloudRequest, reply: CloudReply) => unknown) | Array<(req: CloudRequest, reply: CloudReply) => unknown>) {
  if (!h) return [];
  return Array.isArray(h) ? h : [h];
}

interface ScopeState {
  prefix: string;
  onRequest: Array<(req: CloudRequest, reply: CloudReply) => unknown>;
  preHandler: Array<(req: CloudRequest, reply: CloudReply) => unknown>;
  binaryTypes: Set<string>;
  binaryLimit: number;
}

export class CloudRouter {
  private readonly routes: RegisteredRoute[] = [];
  private readonly pendingPlugins: Promise<unknown>[] = [];
  private readonly onSendHooks: Array<(req: CloudRequest, reply: CloudReply, payload: unknown) => Promise<unknown> | unknown> = [];
  private readonly onCloseHooks: Array<() => Promise<unknown> | unknown> = [];
  private readonly defaultBodyLimit: number;

  constructor(opts: { bodyLimit?: number } = {}) {
    this.defaultBodyLimit = opts.bodyLimit ?? 10 * 1024 * 1024;
  }

  /** 返回兼容 FastifyInstance 最小子集的注册句柄，供现有 routes/*.ts 直接复用。 */
  asFastify(): FastifyInstance {
    return this.createScope({
      prefix: '',
      onRequest: [],
      preHandler: [],
      binaryTypes: new Set(),
      binaryLimit: this.defaultBodyLimit,
    }) as unknown as FastifyInstance;
  }

  private createScope(scope: ScopeState) {
    const router = this;
    const addRoute = (method: HttpMethod, path: string, optsOrHandler: RouteOptions | RouteHandler, maybeHandler?: RouteHandler) => {
      const opts = typeof optsOrHandler === 'function' ? {} : optsOrHandler;
      const handler = typeof optsOrHandler === 'function' ? optsOrHandler : maybeHandler!;
      const fullPath = joinPath(scope.prefix, path);
      const segments = splitSegments(fullPath);
      router.routes.push({
        method,
        pattern: fullPath,
        segments,
        score: computeScore(segments),
        bodyLimit: opts.bodyLimit ?? router.defaultBodyLimit,
        onRequest: [...scope.onRequest, ...toHookList(opts.onRequest)],
        preHandler: [...scope.preHandler, ...toHookList(opts.preHandler)],
        binaryTypes: new Set(scope.binaryTypes),
        binaryLimit: scope.binaryLimit,
        handler,
      });
    };

    const instance: Record<string, unknown> = {
      log: {
        info: () => {},
        warn: (...args: unknown[]) => console.warn(...args),
        error: (...args: unknown[]) => console.error(...args),
      },
      get: (p: string, a: RouteOptions | RouteHandler, b?: RouteHandler) => addRoute('GET', p, a, b),
      post: (p: string, a: RouteOptions | RouteHandler, b?: RouteHandler) => addRoute('POST', p, a, b),
      put: (p: string, a: RouteOptions | RouteHandler, b?: RouteHandler) => addRoute('PUT', p, a, b),
      patch: (p: string, a: RouteOptions | RouteHandler, b?: RouteHandler) => addRoute('PATCH', p, a, b),
      delete: (p: string, a: RouteOptions | RouteHandler, b?: RouteHandler) => addRoute('DELETE', p, a, b),
      addHook(name: string, fn: (...args: any[]) => unknown) {
        if (name === 'onRequest') scope.onRequest.push(fn);
        else if (name === 'preHandler') scope.preHandler.push(fn);
        else if (name === 'onSend') router.onSendHooks.push(fn);
        else if (name === 'onClose' || name === 'preClose') router.onCloseHooks.push(fn);
      },
      addContentTypeParser(types: string | string[], opts: { parseAs?: string; bodyLimit?: number } | unknown) {
        const list = Array.isArray(types) ? types : [types];
        const o = (opts && typeof opts === 'object' ? opts : {}) as { parseAs?: string; bodyLimit?: number };
        if (o.parseAs === 'buffer') {
          for (const t of list) scope.binaryTypes.add(t.toLowerCase());
          if (typeof o.bodyLimit === 'number') scope.binaryLimit = o.bodyLimit;
        }
      },
      register(plugin: (f: unknown) => Promise<void> | void, opts?: { prefix?: string }) {
        const childScope: ScopeState = {
          prefix: joinPath(scope.prefix, opts?.prefix ?? ''),
          onRequest: [...scope.onRequest],
          preHandler: [...scope.preHandler],
          binaryTypes: new Set(scope.binaryTypes),
          binaryLimit: scope.binaryLimit,
        };
        const child = router.createScope(childScope);
        const p = Promise.resolve(plugin(child));
        router.pendingPlugins.push(p);
        return p;
      },
    };
    return instance;
  }

  async ready(): Promise<void> {
    while (this.pendingPlugins.length > 0) {
      const batch = this.pendingPlugins.splice(0);
      await Promise.all(batch);
    }
    // 同长度路径下，静态段多的排在前面（确保 /boards/full 优先于 /boards/:id）
    this.routes.sort((a, b) => b.score - a.score);
  }

  private match(method: HttpMethod, pathname: string): { route: RegisteredRoute; params: Record<string, string> } | null {
    const segs = splitSegments(pathname);
    for (const r of this.routes) {
      if (r.method !== method) continue;
      if (r.segments.length !== segs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const pat = r.segments[i]!;
        const val = segs[i]!;
        if (pat.startsWith(':')) {
          try {
            params[pat.slice(1)] = decodeURIComponent(val);
          } catch {
            params[pat.slice(1)] = val;
          }
        } else if (pat !== val) {
          ok = false;
          break;
        }
      }
      if (ok) return { route: r, params };
    }
    return null;
  }

  async dispatch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase() as HttpMethod;
    const headers: Record<string, string | undefined> = {};
    request.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => {
      query[k] = v;
    });
    const ip = headers['cf-connecting-ip'] ?? headers['x-forwarded-for']?.split(',')[0]?.trim() ?? '0.0.0.0';

    const reply = new CloudReply(request.signal);
    const matched = this.match(method, url.pathname);
    if (!matched) {
      return this.buildJsonError(new ApiError('BAD_REQUEST', '接口不存在。', 404));
    }

    const { route, params } = matched;
    const req: CloudRequest = {
      method,
      url: url.pathname + url.search,
      ip,
      headers,
      params,
      query,
      body: undefined,
    };

    try {
      for (const hook of route.onRequest) {
        await hook(req, reply);
        if (reply.sent) return this.finalize(req, reply);
      }

      if (method !== 'GET' && method !== 'HEAD') {
        const contentType = (headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
        const isBinary = contentType && route.binaryTypes.has(contentType);
        const limit = isBinary ? Math.max(route.bodyLimit, route.binaryLimit) : route.bodyLimit;
        const ab = await request.arrayBuffer();
        if (ab.byteLength > limit) {
          throw new ApiError('IMAGE_TOO_LARGE', '请求体过大，请缩小圈选范围。', 413);
        }
        if (ab.byteLength > 0) {
          if (isBinary) {
            req.body = Buffer.from(ab);
          } else if (!contentType || contentType === 'application/json' || contentType.endsWith('+json')) {
            const text = new TextDecoder().decode(ab);
            try {
              req.body = JSON.parse(text);
            } catch {
              throw new ApiError('BAD_REQUEST', '请求格式不正确。', 400);
            }
          } else {
            req.body = new TextDecoder().decode(ab);
          }
        }
      }

      for (const hook of route.preHandler) {
        await hook(req, reply);
        if (reply.sent) return this.finalize(req, reply);
      }

      const ret = await route.handler(req, reply);
      if (!reply.sent && ret !== reply) {
        reply.payload = ret;
        reply.sent = true;
      }
      return await this.finalize(req, reply);
    } catch (err) {
      reply.markFinished();
      if (err instanceof ApiError) return this.buildJsonError(err);
      const e = err as { statusCode?: number; message?: string };
      if (e?.statusCode && e.statusCode < 500) {
        return this.buildJsonError(new ApiError('BAD_REQUEST', '请求格式不正确。', e.statusCode));
      }
      console.error('[WeduBoardDO] unhandled error:', err);
      return this.buildJsonError(new ApiError('INTERNAL', '服务内部错误。', 500));
    }
  }

  private async finalize(req: CloudRequest, reply: CloudReply): Promise<Response> {
    reply.markFinished();
    let payload = reply.payload;
    for (const hook of this.onSendHooks) {
      payload = await hook(req, reply, payload);
    }

    reply.headers.set('X-Content-Type-Options', 'nosniff');
    reply.headers.set('Referrer-Policy', 'no-referrer');
    reply.headers.set('X-Frame-Options', 'DENY');
    if (!reply.headers.has('Cache-Control')) {
      reply.headers.set('Cache-Control', 'no-store');
    }

    if (req.method === 'HEAD' || reply.statusCode === 204 || reply.statusCode === 304) {
      return new Response(null, { status: reply.statusCode, headers: reply.headers });
    }

    if (payload === undefined || payload === null) {
      return new Response(null, { status: reply.statusCode, headers: reply.headers });
    }

    if (payload instanceof Uint8Array) {
      return new Response(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength).slice(), {
        status: reply.statusCode,
        headers: reply.headers,
      });
    }

    if (typeof payload === 'string') {
      if (!reply.headers.has('content-type')) {
        reply.headers.set('content-type', 'text/plain; charset=utf-8');
      }
      return new Response(payload, { status: reply.statusCode, headers: reply.headers });
    }

    if (!reply.headers.has('content-type')) {
      reply.headers.set('content-type', 'application/json; charset=utf-8');
    }
    return new Response(JSON.stringify(payload), { status: reply.statusCode, headers: reply.headers });
  }

  private buildJsonError(err: ApiError): Response {
    return new Response(JSON.stringify(err.toBody()), {
      status: err.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
      },
    });
  }
}
