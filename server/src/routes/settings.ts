// 客户端模型路由中心与教学上下文护栏配置接口。
// 安全原则：
// 1. 永远不向客户端返回明文 API Key（仅返回掩码 apiKeyMask 与布尔值 hasKey）；
// 2. 若未开启体验码且未携带桌面端令牌，则仅允许本机回环地址（127.0.0.1 / ::1）读写模型设置，防止局域网误暴露。
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authRequired, identify } from '../auth.js';
import { config, missingModelEnv } from '../config.js';
import { ApiError } from '../errors.js';
import { maskApiKey } from '../harness/crypto.js';
import {
  PROVIDER_PRESETS,
  describeVisionCapability,
  effectiveSelfCheck,
  isLikelyImageOnlyModel,
  probeModelEndpoint,
  resolveModelEndpoint,
  scanProviderModels,
} from '../harness/modelRouter.js';
import { priceDate, tokenPrices } from '../harness/tokenPrices.js';
import type { HarnessStore } from '../harness/store.js';
import { startModelActivity } from '../modelActivity.js';
import { resetLlmCompat } from '../llm.js';
import { parseBody } from './common.js';

function isLoopback(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === 'localhost';
}

function assertSettingsAuthorized(req: FastifyRequest, hasDesktopToken: boolean, allowRemoteSettings: boolean) {
  const identity = identify(req);
  if (!hasDesktopToken && !allowRemoteSettings && !authRequired() && !isLoopback(req.ip)) {
    throw new ApiError('FORBIDDEN', '局域网访问下修改模型配置需先在服务端启用体验码鉴权，或在本机操作。', 403);
  }
  return identity;
}

const providerUpsertSchema = z.object({
  id: z.string().max(80).optional(),
  name: z.string().min(1).max(60),
  baseUrl: z
    .string()
    .min(4)
    .max(300)
    .regex(/^https?:\/\//i, '接口地址需以 http:// 或 https:// 开头'),
  apiKey: z.string().max(500).optional(),
  allowEmptyKey: z.boolean().optional(),
  models: z.array(z.string().min(1).max(120)).max(100),
  extra: z
    .object({
      temperature: z.number().min(0).max(2).nullable().optional(),
      maxTokens: z.number().int().min(256).max(64000).optional(),
      reasoningHeadroom: z.number().int().min(0).max(32000).optional(),
      responseFormat: z.enum(['json_schema', 'json_object', 'none']).optional(),
    })
    .optional(),
});

const slotSchema = z
  .object({
    providerId: z.string().min(1).max(80),
    model: z.string().min(1).max(120),
  })
  .nullable();

const routingSchema = z.object({
  defaultSlot: slotSchema,
  visionSlot: slotSchema.optional().default(null),
  reasoningSlot: slotSchema.optional().default(null),
  fastSlot: slotSchema.optional().default(null),
  imageSlot: slotSchema.optional().default(null),
  selfCheck: z.boolean().nullable().optional().default(null),
});

const probeSchema = z.object({
  providerId: z.string().max(80).optional(),
  baseUrl: z.string().max(300).optional(),
  apiKey: z.string().max(500).optional(),
  allowEmptyKey: z.boolean().optional(),
  model: z.string().min(1).max(120),
});

const scanSchema = z.object({
  providerId: z.string().max(80).optional(),
  baseUrl: z.string().min(4).max(300),
  apiKey: z.string().max(500).optional(),
  allowEmptyKey: z.boolean().optional(),
});

const contextUpsertSchema = z.object({
  id: z.string().max(80).optional(),
  name: z.string().min(1).max(60),
  subject: z.enum(['math', 'physics', 'chemistry']),
  grade: z.string().max(30).optional().default(''),
  textbook: z.string().max(80).optional().default(''),
  allowedScope: z.string().max(400).optional().default(''),
  forbiddenPoints: z.array(z.string().min(1).max(40)).max(30).optional().default([]),
  styleRules: z.string().max(400).optional().default(''),
  autoFigure: z.boolean().optional().default(true),
  maxRepairs: z.number().int().min(0).max(2).optional().default(2),
  isActive: z.boolean().optional().default(false),
});

const activateContextSchema = z.object({
  subject: z.enum(['math', 'physics', 'chemistry']),
  id: z.string().max(80).nullable(),
});

export function registerSettings(
  app: FastifyInstance,
  store: HarnessStore,
  opts: { hasDesktopToken?: boolean; allowRemoteSettings?: boolean } = {},
) {
  const hasDesktopToken = Boolean(opts.hasDesktopToken);
  const allowRemote = Boolean(opts.allowRemoteSettings ?? config.allowRemoteSettings);
  const checkAuth = (req: FastifyRequest) => assertSettingsAuthorized(req, hasDesktopToken, allowRemote);

  app.get('/api/settings/models/usage', async (req) => {
    checkAuth(req);
    const { days } = parseBody(z.object({ days: z.enum(['1', '7', '30', '0']).default('7') }), req.query);
    const rows = store.tokenUsage(Number(days)).map(({ baseUrl, priceJson, ...row }) => {
      const base = row.providerId === 'env' ? config.ai.baseUrl : baseUrl;
      const preset = PROVIDER_PRESETS.find((p) => p.category !== 'image' && p.baseUrl === base);
      const rates = preset && tokenPrices[preset.id]?.[String(row.model)];
      return {
        ...row,
        subscription: preset?.id === 'opencode-go',
        reference: Array.isArray(rates) ? { currency: 'USD', input: rates[0], output: rates[1] } : null,
        customPrice: typeof priceJson === 'string' ? JSON.parse(priceJson) : null,
      };
    });
    return { rows, priceDate };
  });

  app.put('/api/settings/models/usage/price', async (req) => {
    checkAuth(req);
    const rate = z.number().min(0).max(1_000_000);
    const body = parseBody(z.object({
      providerId: z.string().min(1).max(80),
      model: z.string().min(1).max(512),
      price: z.object({ currency: z.enum(['USD', 'CNY']), input: rate, output: rate }).nullable(),
    }), req.body);
    store.setTokenPrice(body.providerId, body.model, body.price);
    return { ok: true };
  });

  app.get('/api/settings/models', async (req) => {
    checkAuth(req);
    const providers = store.listProviders();
    const routing = store.getRouting();
    const envConfigured = missingModelEnv().length === 0;
    return {
      providers,
      routing,
      effectiveSelfCheck: effectiveSelfCheck(store),
      envFallback: {
        configured: envConfigured,
        baseUrl: config.ai.baseUrl,
        model: config.ai.model,
        apiKeyMask: envConfigured ? maskApiKey(config.ai.apiKey) : '',
      },
      resolved: {
        default: summarizeEndpoint(resolveModelEndpoint('default', store)),
        vision: summarizeEndpoint(resolveModelEndpoint('vision', store)),
        reasoning: summarizeEndpoint(resolveModelEndpoint('reasoning', store)),
        fast: summarizeEndpoint(resolveModelEndpoint('fast', store)),
        image: summarizeEndpoint(resolveModelEndpoint('image', store)),
      },
      visionCapability: describeVisionCapability(store),
      presets: PROVIDER_PRESETS,
    };
  });

  app.put('/api/settings/models/providers', async (req) => {
    checkAuth(req);
    const body = parseBody(providerUpsertSchema, req.body);
    const saved = store.upsertProvider(body);
    resetLlmCompat();
    return { provider: saved, routing: store.getRouting() };
  });

  app.delete<{ Params: { id: string } }>('/api/settings/models/providers/:id', async (req) => {
    checkAuth(req);
    const deleted = store.deleteProvider(req.params.id);
    resetLlmCompat();
    return { ok: deleted, routing: store.getRouting() };
  });

  app.put('/api/settings/models/routing', async (req) => {
    checkAuth(req);
    const body = parseBody(routingSchema, req.body);
    const routing = store.setRouting(body);
    resetLlmCompat();
    return { routing, effectiveSelfCheck: effectiveSelfCheck(store) };
  });

  app.post('/api/settings/models/test', async (req) => {
    const identity = checkAuth(req);
    const body = parseBody(probeSchema, req.body);
    let provider = { providerId: 'probe', providerName: '未保存服务 · 连通性测试' };
    let baseUrl = body.baseUrl?.trim() ?? '';
    let apiKey = body.apiKey?.trim() ?? '';
    let allowEmptyKey = body.allowEmptyKey ?? false;

    if (body.providerId) {
      const saved = store.getProviderSecret(body.providerId);
      if (saved) {
        if (!baseUrl) baseUrl = saved.baseUrl;
        if (baseUrl.replace(/\/+$/, '') === saved.baseUrl) {
          provider = { providerId: saved.id, providerName: saved.name };
        }
        if (!apiKey) apiKey = saved.apiKey;
        if (body.allowEmptyKey === undefined) allowEmptyKey = saved.allowEmptyKey;
      }
    }
    const activity = isLikelyImageOnlyModel(body.model) ? null : startModelActivity(identity, body.model);
    const result = await probeModelEndpoint({ provider, baseUrl, apiKey, allowEmptyKey, model: body.model, onUsage: activity?.usage });
    activity?.finish(result.ok);
    return result;
  });

  app.post('/api/settings/models/scan', async (req) => {
    checkAuth(req);
    const body = parseBody(scanSchema, req.body);
    let apiKey = body.apiKey?.trim() ?? '';
    let allowEmptyKey = body.allowEmptyKey ?? false;
    if (body.providerId && !apiKey) {
      const saved = store.getProviderSecret(body.providerId);
      if (saved) {
        apiKey = saved.apiKey;
        if (body.allowEmptyKey === undefined) allowEmptyKey = saved.allowEmptyKey;
      }
    }
    try {
      return await scanProviderModels({ baseUrl: body.baseUrl, apiKey, allowEmptyKey });
    } catch (e) {
      throw new ApiError('MODEL_UPSTREAM_ERROR', e instanceof Error ? e.message : String(e), 502);
    }
  });

  // ===================== 教学上下文护栏卡接口 =====================

  app.get<{ Querystring: { subject?: string } }>('/api/settings/contexts', async (req) => {
    const identity = identify(req);
    const subject = req.query.subject?.trim();
    return {
      items: store.listTeachingContexts(subject || undefined),
    };
  });

  app.put('/api/settings/contexts', async (req) => {
    checkAuth(req);
    const body = parseBody(contextUpsertSchema, req.body);
    const saved = store.upsertTeachingContext(body);
    return { context: saved, items: store.listTeachingContexts(body.subject) };
  });

  app.post('/api/settings/contexts/activate', async (req) => {
    checkAuth(req);
    const body = parseBody(activateContextSchema, req.body);
    const active = store.activateTeachingContext(body.subject, body.id);
    return { active, items: store.listTeachingContexts(body.subject) };
  });

  app.delete<{ Params: { id: string } }>('/api/settings/contexts/:id', async (req) => {
    checkAuth(req);
    const ok = store.deleteTeachingContext(req.params.id);
    return { ok };
  });
}

function summarizeEndpoint(ep: ReturnType<typeof resolveModelEndpoint>) {
  if (!ep) return null;
  return {
    source: ep.source,
    providerId: ep.providerId,
    providerName: ep.providerName,
    model: ep.model,
  };
}
