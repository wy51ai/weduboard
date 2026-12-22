// 轻量体验码：WEDUBOARD_ACCESS_CODES 为空时（本地开发默认）不校验。
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { config } from './config.js';
import { ApiError } from './errors.js';

export function authRequired() {
  return config.accessCodes.length > 0;
}

function same(a: string, b: string) {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export interface HeaderBearingRequest {
  headers: Record<string, string | string[] | undefined>;
}

/** 返回用于计量的身份标识（体验码哈希前缀，不保存明文）。 */
export function identify(req: HeaderBearingRequest): string {
  if (!authRequired()) return 'local-dev';
  const raw = req.headers['x-access-code'];
  const code = (Array.isArray(raw) ? raw[0] : raw ?? '').trim();
  if (!code) throw new ApiError('ACCESS_CODE_REQUIRED', '请输入体验码后再使用 AI 出题。', 401);
  if (!config.accessCodes.some((c) => same(c, code))) throw new ApiError('ACCESS_CODE_INVALID', '体验码无效，请检查后重试。', 401);
  return 'code-' + createHash('sha256').update(code).digest('hex').slice(0, 10);
}
