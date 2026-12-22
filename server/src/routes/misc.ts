import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { authRequired, identify } from '../auth.js';
import { SERVER_ROOT, missingModelEnv } from '../config.js';
import { ApiError } from '../errors.js';
import { describeVisionCapability, effectiveSelfCheck, isAnyModelConfigured, resolveModelEndpoint } from '../harness/modelRouter.js';
import { cancelJob, getJob } from '../jobs.js';
import { subscribeModelActivity } from '../modelActivity.js';
import { usageFor } from '../usage.js';
import { attachFastifySse, type SseSetup } from './sse.js';

function readPackageVersion(): string {
  const candidates: string[] = [];
  if (typeof import.meta.url === 'string' && import.meta.url.startsWith('file:')) {
    const here = dirname(fileURLToPath(import.meta.url));
    candidates.push(resolve(here, '..', '..', '..', 'package.json'), resolve(here, '..', '..', 'package.json'));
  }
  candidates.push(resolve(SERVER_ROOT, '..', 'package.json'), resolve(SERVER_ROOT, 'package.json'));
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
    } catch {
      /* ignore */
    }
  }
  return '0.0.0';
}

export const VERSION = readPackageVersion();

function parseSemver(raw: string): [number, number, number, string] | null {
  const m = raw.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ''];
}

export function isNewerVersion(latest: string, current: string): boolean {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return (a[i] as number) > (b[i] as number);
  }
  if (!a[3] && b[3]) return true;
  if (a[3] && !b[3]) return false;
  return a[3] > b[3];
}

let cachedLatest: { checkedAt: number; version: string; releaseUrl: string } | null = null;
const LATEST_CACHE_TTL_MS = 10 * 60 * 1000;

export function prepareUsageLiveSse(
  req: { headers: Record<string, string | string[] | undefined> },
  onRegisterClose?: (close: () => void) => () => void,
): SseSetup {
  const identity = identify(req);
  return (writer) => {
    const unsubscribe = subscribeModelActivity(identity, (value) => {
      writer.writeRaw(`data: ${JSON.stringify(value)}\n\n`);
    });
    const ping = setInterval(() => writer.writeRaw(': ping\n\n'), 15_000);
    const untrack = onRegisterClose?.(() => writer.close());
    writer.onClose(() => {
      untrack?.();
      clearInterval(ping);
      unsubscribe();
    });
  };
}

export function registerMisc(app: FastifyInstance, version = VERSION) {
  // 健康检查：不触发任何模型调用
  app.get('/api/health', async () => {
    const configured = isAnyModelConfigured();
    const def = resolveModelEndpoint('default');
    const vis = resolveModelEndpoint('vision');
    const rea = resolveModelEndpoint('reasoning');
    const fst = resolveModelEndpoint('fast');
    const img = resolveModelEndpoint('image');
    return {
      ok: true,
      modelConfigured: configured,
      imageModelConfigured: Boolean(img),
      authRequired: authRequired(),
      missingEnv: configured ? [] : missingModelEnv(),
      selfCheck: effectiveSelfCheck(),
      activeModel: def ? { providerName: def.providerName, model: def.model, source: def.source } : null,
      slots: {
        vision: vis ? `${vis.providerName} · ${vis.model}` : null,
        reasoning: rea ? `${rea.providerName} · ${rea.model}` : null,
        fast: fst ? `${fst.providerName} · ${fst.model}` : null,
        image: img ? `${img.providerName} · ${img.model}` : null,
      },
      visionCapability: describeVisionCapability(),
      version,
    };
  });

  // 静默检查官方最新版本（供浏览器端/开发态启动提醒；离线或超时静默降级，不阻塞启动）
  app.get('/api/version/latest', async () => {
    const now = Date.now();
    if (cachedLatest && now - cachedLatest.checkedAt < LATEST_CACHE_TTL_MS) {
      return {
        ok: true,
        currentVersion: version,
        latestVersion: cachedLatest.version,
        updateAvailable: isNewerVersion(cachedLatest.version, version),
        releaseUrl: cachedLatest.releaseUrl,
      };
    }
    const base = (process.env.WEDUBOARD_RELEASE_BASE_URL?.trim() || 'https://dl.weduboard.com/releases').replace(/\/+$/, '');
    try {
      const res = await fetch(`${base}/latest.json`, {
        signal: AbortSignal.timeout(4000),
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        return { ok: false, currentVersion: version, latestVersion: '', updateAvailable: false, releaseUrl: 'https://weduboard.com' };
      }
      const data = (await res.json()) as { version?: unknown };
      const latestVersion = typeof data?.version === 'string' ? data.version.trim().replace(/^v/i, '') : '';
      if (!latestVersion) {
        return { ok: false, currentVersion: version, latestVersion: '', updateAvailable: false, releaseUrl: 'https://weduboard.com' };
      }
      cachedLatest = { checkedAt: now, version: latestVersion, releaseUrl: 'https://weduboard.com' };
      return {
        ok: true,
        currentVersion: version,
        latestVersion,
        updateAvailable: isNewerVersion(latestVersion, version),
        releaseUrl: 'https://weduboard.com',
      };
    } catch {
      return { ok: false, currentVersion: version, latestVersion: '', updateAvailable: false, releaseUrl: 'https://weduboard.com' };
    }
  });

  const streams = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const close of streams) close();
  });
  app.get('/api/usage/live', async (req, reply) => {
    const setup = prepareUsageLiveSse(req, (close) => {
      streams.add(close);
      return () => {
        streams.delete(close);
      };
    });
    attachFastifySse(reply, setup, { 'Cache-Control': 'no-store, no-transform' });
  });

  app.get('/api/usage', async (req) => usageFor(identify(req)));

  app.post<{ Params: { id: string } }>('/api/jobs/:id/cancel', async (req) => {
    const identity = identify(req);
    const job = getJob(req.params.id);
    if (!job || job.identity !== identity) throw new ApiError('JOB_NOT_FOUND', '任务不存在或已过期。', 404);
    cancelJob(job);
    return { ok: true, status: job.status };
  });
}
