// Cloudflare Workers 入口（前端由 Workers Static Assets 直接托管，/api/* 路由至 SQLite-backed Durable Object）。
import { createHash } from 'node:crypto';
import type { CfEnv } from './env.js';
export { WeduBoardDO } from './durableObject.js';

const STATIC_CSP =
  "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; script-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

function resolveTenantId(request: Request, env: CfEnv): string {
  const mode = (env.WEDUBOARD_TENANT_MODE ?? 'single').trim().toLowerCase();
  if (mode !== 'per-code') return 'default';
  const code = (request.headers.get('x-access-code') ?? '').trim();
  if (!code) return 'default';
  const hash = createHash('sha256').update(code).digest('hex').slice(0, 16);
  return `code-${hash}`;
}

export default {
  async fetch(request: Request, env: CfEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      const tenantId = resolveTenantId(request, env);
      const id = env.WEDUBOARD_DO.idFromName(tenantId);
      const stub = env.WEDUBOARD_DO.get(id);

      const headers = new Headers(request.headers);
      headers.set('x-weduboard-tenant', tenantId);
      const forwarded = new Request(request, { headers });
      return stub.fetch(forwarded);
    }

    // 静态产物由 Workers Static Assets（web/dist）直接响应，附加与服务端一致的安全响应头
    const res = await env.ASSETS.fetch(request);
    const outHeaders = new Headers(res.headers);
    outHeaders.set('X-Content-Type-Options', 'nosniff');
    outHeaders.set('Referrer-Policy', 'no-referrer');
    outHeaders.set('X-Frame-Options', 'DENY');
    if ((outHeaders.get('content-type') ?? '').includes('text/html')) {
      outHeaders.set('Content-Security-Policy', STATIC_CSP);
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: outHeaders,
    });
  },
};
