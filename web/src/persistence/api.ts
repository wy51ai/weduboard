// /api/data 的 HTTP 客户端。区分三类失败：
// - OfflineError：网络不通、超时、服务器 5xx（除 507）或网关错误 —— 改动进入待同步队列，稍后自动重试；
// - ConflictError（409）：别处改过 —— 由 storage.ts 按「两份都保留」处理；
// - DataApiError：其他 4xx / 507（存储空间不足等）—— 明确报错。
import { getAccessCode } from '../ai/api';

export class OfflineError extends Error {
  constructor(message = '服务器暂时连不上') {
    super(message);
    this.name = 'OfflineError';
  }
}
export class DataApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'DataApiError';
  }
}

const BASE = '/api/data';
const TIMEOUT_MS = 15_000;

export interface Req {
  method?: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE';
  json?: unknown;
  body?: Blob | ArrayBuffer | Uint8Array;
  contentType?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** 可替换的传输层（check:sqlite 用它把请求直接接到服务端路由上，不走网络）。 */
export type Transport = (url: string, init: RequestInit) => Promise<Response>;
let transport: Transport = (url, init) => fetch(url, init);
export function setTransport(t: Transport | null) {
  transport = t ?? ((url, init) => fetch(url, init));
}

export async function request(path: string, r: Req = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(r.headers ?? {}) };
  const code = safeAccessCode();
  if (code) headers['X-Access-Code'] = code;
  let body: BodyInit | undefined;
  if (r.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(r.json);
  } else if (r.body) {
    headers['Content-Type'] = r.contentType ?? 'application/octet-stream';
    body = r.body as BodyInit;
  }
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ac ? setTimeout(() => ac.abort(), r.timeoutMs ?? TIMEOUT_MS) : null;
  let res: Response;
  try {
    res = await transport(BASE + path, { method: r.method ?? 'GET', headers, body, signal: ac?.signal });
  } catch (e) {
    // iPad 壳的请求短路（ios/shell/shell.js）会带上 offlineNote，透传成更具体的离线提示
    const note = (e as { offlineNote?: string } | null)?.offlineNote;
    throw new OfflineError(note ?? (e instanceof Error && e.name === 'AbortError' ? '服务器响应超时' : '服务器暂时连不上'));
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (res.ok) return res;
  // 开发模式 Vite 代理在后端未启动时返回 502/504；后端本身的 500/503 也视为暂时性故障
  if (res.status >= 500 && res.status !== 507) throw new OfflineError(`服务器暂时不可用（HTTP ${res.status}）`);
  let err: { code?: string; message?: string; detail?: unknown } = {};
  try {
    err = ((await res.json()) as { error?: typeof err }).error ?? {};
  } catch {
    /* 非 JSON */
  }
  throw new DataApiError(res.status, err.code ?? `HTTP_${res.status}`, err.message ?? `请求失败（HTTP ${res.status}）`, err.detail);
}

export async function getJson<T>(path: string): Promise<T> {
  return (await (await request(path)).json()) as T;
}
export async function sendJson<T>(path: string, method: 'PUT' | 'POST' | 'PATCH' | 'DELETE', json?: unknown, headers?: Record<string, string>): Promise<T> {
  return (await (await request(path, { method, json, headers })).json()) as T;
}

function safeAccessCode(): string {
  try {
    return getAccessCode();
  } catch {
    return '';
  }
}

export const isOffline = (e: unknown) => e instanceof OfflineError;
export const isNotFound = (e: unknown) => e instanceof DataApiError && e.status === 404;
export const isConflict = (e: unknown) => e instanceof DataApiError && e.status === 409;
export const isAuthError = (e: unknown) => e instanceof DataApiError && e.status === 401;
