// 动态多模型路由器（Model Router）：
// - 支持四角色槽位：default（主模型）、vision（板书/截屏识别）、reasoning（命题/复杂编排）、fast（独立验算/知识点补全）；
// - 优先解析客户端在 SQLite 中保存的供应商与槽位路由，未配置时 100% 无缝回退到 WEDUBOARD_AI_* 环境变量；
// - 支持本地 Ollama（127.0.0.1:11434）与通用 OpenAI 兼容 /models 接口的模型列表探测及连通性测试。
import { randomUUID } from 'node:crypto';
import { config, missingModelEnv, type ResponseFormatMode } from '../config.js';
import { isMacDesktop } from '../platform.js';
import type { HarnessStore, ModelRole, SlotBinding } from './store.js';

export function openCodeHeaders(baseUrl: string, sessionId?: string): Record<string, string> {
  if (!/^https:\/\/opencode\.ai\/(?:inference|zen)\/go(?:\/|$)/i.test(baseUrl)) return {};
  return { 'User-Agent': 'WeduBoard', 'x-opencode-session': sessionId ?? randomUUID() };
}

export function modelErrorMessage(message: string): string {
  if (/every provider serving this model trains on request data/i.test(message)) {
    return '该模型的所有服务商都会使用请求数据训练，当前工作区隐私设置已阻止调用。请换用不使用请求数据训练的模型。';
  }
  return message;
}

export interface ProviderPreset {
  id: string;
  name: string;
  baseUrl: string;
  allowEmptyKey: boolean;
  suggestedModels: string[];
  hint: string;
  category?: 'chat' | 'image';
}

function chatPreset(
  id: string,
  name: string,
  baseUrl: string,
  suggestedModels: string[],
  hint = '请使用该平台的 API Key，可扫描模型列表或手动输入已开通的模型 ID。',
): ProviderPreset {
  return { id, name, baseUrl, allowEmptyKey: false, suggestedModels, hint, category: 'chat' };
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'openai-compat',
    name: 'OpenAI / 通用兼容网关',
    baseUrl: 'https://api.openai.com/v1',
    allowEmptyKey: false,
    suggestedModels: ['gpt-4o', 'gpt-4.1', 'gpt-4.1-mini', 'o4-mini'],
    hint: '适用于任何兼容 /v1/chat/completions 的平台或校内网关',
    category: 'chat',
  },
  {
    id: 'dashscope',
    name: '通义千问 (阿里云百炼)',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    allowEmptyKey: false,
    suggestedModels: ['qwen-vl-max', 'qwen-plus', 'qwen-turbo', 'qwq-plus'],
    hint: '板书识别推荐 qwen-vl-max，命题推荐 qwen-plus / qwq-plus',
    category: 'chat',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    allowEmptyKey: false,
    suggestedModels: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner'],
    hint: '推荐 deepseek-flash 识别板书和出题，deepseek-v4-pro 仅支持文字输入。',
    category: 'chat',
  },
  {
    id: 'siliconflow',
    name: '硅基流动 (SiliconFlow)',
    baseUrl: 'https://api.siliconflow.cn/v1',
    allowEmptyKey: false,
    suggestedModels: ['Qwen/Qwen2.5-VL-72B-Instruct', 'deepseek-ai/DeepSeek-R1', 'deepseek-ai/DeepSeek-V3'],
    hint: '一站式提供多模态 VL 与推理模型，适合三槽位分工',
    category: 'chat',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    allowEmptyKey: false,
    suggestedModels: ['google/gemini-2.5-pro', 'google/gemini-2.5-flash', 'anthropic/claude-sonnet-4'],
    hint: '单密钥聚合主流多模态与推理模型',
    category: 'chat',
  },
  chatPreset('opencode-go', 'OpenCode Go', 'https://opencode.ai/inference/go/openai/v1',
    ['deepseek-v4.1-flash', 'glm-5.3', 'kimi-k3.1-pro', 'step-5'],
    '填写已开通 Go 的 OpenCode 工作区 API Key。手动输入模型 ID 时无需添加 opencode-go/ 前缀。'),
  {
    id: 'ollama',
    name: '本机 Ollama（离线免密）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    allowEmptyKey: true,
    suggestedModels: ['qwen2.5vl:7b', 'qwen3:8b', 'deepseek-r1:8b'],
    hint: '自动连接本机 11434 端口，无需 API Key，支持一键扫描已下载模型',
    category: 'chat',
  },
  chatPreset('volcengine', '豆包（火山方舟）', 'https://ark.cn-beijing.volces.com/api/v3',
    ['doubao-seed-2-1-lite-260915', 'doubao-seed-2-1-pro-260628'], '可选择已开通的模型，或输入方舟控制台中的 ep-… 接入点 ID。'),
  chatPreset('moonshotai-cn', 'Kimi（Moonshot AI 中国）', 'https://api.moonshot.cn/v1', ['kimi-k3', 'kimi-k2.6']),
  chatPreset('moonshotai', 'Kimi（Moonshot AI 国际）', 'https://api.moonshot.ai/v1', ['kimi-k3', 'kimi-k2.6']),
  chatPreset('zhipuai', '智谱 GLM（国内）', 'https://open.bigmodel.cn/api/paas/v4', ['glm-5.2', 'glm-5v-turbo', 'glm-4.7-flash']),
  chatPreset('zai', 'Z.ai GLM（国际）', 'https://api.z.ai/api/paas/v4', ['glm-5.2', 'glm-5v-turbo', 'glm-4.7-flash']),
  chatPreset('minimax-cn', 'MiniMax（国内）', 'https://api.minimaxi.com/v1', ['MiniMax-M3', 'MiniMax-M4']),
  chatPreset('minimax', 'MiniMax（国际）', 'https://api.minimax.io/v1', ['MiniMax-M3', 'MiniMax-M4']),
  chatPreset('xiaomi', '小米 MiMo（Xiaomi）', 'https://api.xiaomimimo.com/v1', ['mimo-v2.6-flash', 'mimo-v2.6-pro']),
  chatPreset('stepfun', '阶跃星辰（StepFun）', 'https://api.stepfun.com/v1', ['step-3.7-flash', 'step-5']),
  chatPreset('modelscope', '魔搭社区（ModelScope）', 'https://api-inference.modelscope.cn/v1',
    ['Qwen/Qwen3-30B-A3B-Instruct-2507', 'ZhipuAI/GLM-4.6']),
  chatPreset('dashscope-intl', '通义千问（阿里云百炼国际）', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    ['qwen-plus', 'qwen3.6-plus']),
  chatPreset('google', 'Google Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai',
    ['gemini-flash-latest', 'gemini-pro-latest'], '使用 Google AI Studio 的 Gemini API Key。'),
  chatPreset('anthropic', 'Anthropic Claude', 'https://api.anthropic.com/v1',
    ['claude-sonnet-4-6', 'claude-haiku-4-5-20251001'], '通过 Claude 的 OpenAI 兼容接口调用，可直接填写模型 ID。'),
  chatPreset('amazon-bedrock', 'Amazon Bedrock', 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1',
    ['openai.gpt-oss-120b-1:0', 'openai.gpt-oss-20b-1:0'], '填写 Bedrock API Key，并将地址中的 us-east-1 改为已开通模型的 AWS 区域。'),
  chatPreset('baseten', 'Baseten', 'https://inference.baseten.co/v1', ['openai/gpt-oss-120b', 'zai-org/GLM-5.2']),
  chatPreset('cerebras', 'Cerebras', 'https://api.cerebras.ai/v1', ['gpt-oss-120b', 'qwen-3.8-27b']),
  chatPreset('fireworks', 'Fireworks AI', 'https://api.fireworks.ai/inference/v1',
    ['accounts/fireworks/models/minimax-m3', 'accounts/fireworks/models/deepseek-v4p1-flash']),
  chatPreset('groq', 'Groq', 'https://api.groq.com/openai/v1', ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']),
  chatPreset('huggingface', 'Hugging Face', 'https://router.huggingface.co/v1', ['openai/gpt-oss-120b', 'zai-org/GLM-5.2']),
  chatPreset('mistral', 'Mistral AI', 'https://api.mistral.ai/v1', ['mistral-small-latest', 'mistral-large-latest']),
  chatPreset('nvidia', 'NVIDIA NIM', 'https://integrate.api.nvidia.com/v1',
    ['nvidia/nemotron-3-ultra-550b-a55b', 'nvidia/nemotron-3.5-super-vl-120b-a12b']),
  chatPreset('together', 'Together AI', 'https://api.together.xyz/v1', ['zai-org/GLM-5.2', 'Qwen/Qwen3.6-Plus']),
  chatPreset('vercel-ai-gateway', 'Vercel AI Gateway', 'https://ai-gateway.vercel.sh/v1',
    ['openai/gpt-oss-120b', 'alibaba/qwen3.6-plus']),
  chatPreset('xai', 'xAI Grok', 'https://api.x.ai/v1', ['grok-4.7', 'grok-4.3']),
  {
    id: 'lm-studio',
    name: '本机 LM Studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    allowEmptyKey: true,
    suggestedModels: [],
    hint: '启动 LM Studio 本地服务器后，扫描模型列表或填写本机模型 ID。',
    category: 'chat',
  },
  {
    id: 'qwen-image',
    name: '通义千问 · 生图 (Qwen-Image)',
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
    allowEmptyKey: false,
    suggestedModels: [
      'qwen-image-3.0-pro',
      'qwen-image-3.0',
      'qwen-image-2.0-pro',
      'qwen-image-2.0',
      'qwen-image-max',
      'qwen-image-plus',
    ],
    hint: '阿里云百炼 Qwen 图像生成（默认最新旗舰 qwen-image-3.0-pro，中英文精准排版与试卷插画出色），保存后自动绑定「AI 生图」槽位',
    category: 'image',
  },
  {
    id: 'seedream-image',
    name: '豆包 · 生图 (Seedream)',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    allowEmptyKey: false,
    suggestedModels: [
      'doubao-seedream-5-5-261028',
      'doubao-seedream-5-0-pro',
      'doubao-seedream-4-5-251128',
      'doubao-seedream-4-0-250828',
      'doubao-seedream-3-0-t2i-250415',
    ],
    hint: '火山方舟豆包 Seedream 文生图（默认 doubao-seedream-5-5-261028，支持 2K 高清无水印配图，也可填自定义 ep-... 接入点 ID）',
    category: 'image',
  },
  {
    id: 'siliconflow-image',
    name: '硅基流动 · 生图模型',
    baseUrl: 'https://api.siliconflow.cn/v1',
    allowEmptyKey: false,
    suggestedModels: [
      'Qwen/Qwen-Image',
      'Kwai-Kolors/Kolors',
      'black-forest-labs/FLUX.1-schnell',
      'black-forest-labs/FLUX.1-dev',
    ],
    hint: '专用文生图接口（/v1/images/generations），支持 Qwen-Image / Kolors / FLUX',
    category: 'image',
  },
  {
    id: 'openai-image',
    name: 'OpenAI / 兼容生图服务',
    baseUrl: 'https://api.openai.com/v1',
    allowEmptyKey: false,
    suggestedModels: ['gpt-image-1', 'dall-e-3', 'qwen-image-3.0-pro', 'doubao-seedream-5-5-261028', 'cogview-4'],
    hint: '兼容 OpenAI /v1/images/generations 的生图网关（支持 GPT Image / DALL·E / Qwen-Image / Seedream / 智谱等）',
    category: 'image',
  },
];

export interface ResolvedEndpoint {
  source: 'db' | 'env';
  providerId: string;
  providerName: string;
  baseUrl: string;
  apiKey: string;
  allowEmptyKey: boolean;
  model: string;
  temperature: number | null;
  responseFormat: ResponseFormatMode;
}

let activeHarnessStore: HarnessStore | null = null;

export function setActiveHarnessStore(store: HarnessStore | null) {
  activeHarnessStore = store;
}

export function getActiveHarnessStore(): HarnessStore | null {
  return activeHarnessStore;
}

export interface TokenUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  prompt_cache_hit_tokens?: number;
  cache_read_input_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
  input_tokens_details?: { cached_tokens?: number } | null;
}

// 只持久化响应中的计数，不保存请求、响应内容或凭据。
export function trackTokenUsage(
  ep: Pick<ResolvedEndpoint, 'providerId' | 'providerName' | 'model'>,
  usage?: TokenUsage | null,
) {
  const count = (n?: number) => n != null && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  const input = count(usage?.prompt_tokens) ?? count(usage?.input_tokens);
  const output = count(usage?.completion_tokens) ?? count(usage?.output_tokens);
  const total = count(usage?.total_tokens);
  const rawCached =
    count(usage?.prompt_tokens_details?.cached_tokens) ??
    count(usage?.input_tokens_details?.cached_tokens) ??
    count(usage?.prompt_cache_hit_tokens) ??
    count(usage?.cache_read_input_tokens) ??
    0;
  const cachedInput = input != null ? Math.min(rawCached, input) : rawCached;
  const sum = Math.max(total ?? 0, (input ?? 0) + (output ?? 0));
  const unreported = input == null && output == null && total == null;
  try {
    activeHarnessStore?.addTokenUsage(ep, input ?? 0, output ?? 0, sum, unreported, cachedInput);
  } catch (err) {
    // 统计写入失败不能让已完成的上游调用被重试。
    console.warn('Token 用量写入失败', err);
  }
  return { input: input ?? 0, output: output ?? 0, cachedInput };
}

function resolveFromSlot(store: HarnessStore, slot: SlotBinding | null): ResolvedEndpoint | null {
  if (!slot) return null;
  const prov = store.getProviderSecret(slot.providerId);
  if (!prov) return null;
  if (!prov.baseUrl || !slot.model) return null;
  if (!prov.apiKey && !prov.allowEmptyKey) return null;
  return {
    source: 'db',
    providerId: prov.id,
    providerName: prov.name,
    baseUrl: prov.baseUrl.replace(/\/+$/, ''),
    apiKey: prov.apiKey || 'ollama-local',
    allowEmptyKey: prov.allowEmptyKey,
    model: slot.model,
    temperature: prov.extra.temperature !== undefined ? prov.extra.temperature : config.ai.temperature,
    responseFormat: prov.extra.responseFormat ?? config.ai.responseFormat,
  };
}

export function resolveModelEndpoint(role: ModelRole = 'default', store: HarnessStore | null = activeHarnessStore): ResolvedEndpoint | null {
  if (role === 'image') {
    // 专用生图槽位：不回退到文本主模型或 .env 文本模型，避免误把对话模型当生图接口调用
    if (!store) return null;
    return resolveFromSlot(store, store.getRouting().imageSlot);
  }
  if (store) {
    const routing = store.getRouting();
    const candidates: (SlotBinding | null)[] =
      role === 'vision'
        ? [routing.visionSlot, routing.defaultSlot]
        : role === 'reasoning'
          ? [routing.reasoningSlot, routing.defaultSlot]
          : role === 'fast'
            ? [routing.fastSlot, routing.defaultSlot]
            : [routing.defaultSlot];

    for (const c of candidates) {
      const hit = resolveFromSlot(store, c);
      if (hit) return hit;
    }

    // 若路由槽尚未绑定，但存在至少一个有效非纯生图供应商，取第一个可用供应商的首个模型兜底
    for (const p of store.listProviders()) {
      const chatModel = p.models.find((m) => !isLikelyImageOnlyModel(m));
      if (chatModel && (p.hasKey || p.allowEmptyKey)) {
        const hit = resolveFromSlot(store, { providerId: p.id, model: chatModel });
        if (hit) return hit;
      }
    }
  }

  // 回退环境变量配置（兼容 server/.env 与全部测试脚本）
  if (missingModelEnv().length === 0) {
    return {
      source: 'env',
      providerId: 'env',
      providerName: '环境变量 (.env)',
      baseUrl: config.ai.baseUrl,
      apiKey: config.ai.apiKey,
      allowEmptyKey: false,
      model: config.ai.model,
      temperature: config.ai.temperature,
      responseFormat: config.ai.responseFormat,
    };
  }

  return null;
}

export function isAnyModelConfigured(store: HarnessStore | null = activeHarnessStore): boolean {
  return resolveModelEndpoint('default', store) !== null;
}

const VISION_CAPABLE_MODEL_RE =
  /(?:^|[-_/:.])(?:vl|vision|multimodal|omni|janus|llava|pixtral|minicpm-v|internvl|cogvlm|glm-4(?:\.\d)?v|qvq|step-1v|kimi-vl)|(?:gemini|claude-3|claude-4|claude-(?:sonnet|opus|haiku)|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-4-vision|gpt-4-turbo|gpt-5|o1(?!-mini)|o3(?!-mini)|o4|qwen[\d.]*-?vl|llama-?3\.2-.*vision|llama-?4|gemma-?3|mistral-small-3\.1)/i;

const KNOWN_TEXT_ONLY_MODEL_RE =
  /(?:^|\/)(?:deepseek-(?:chat|reasoner|coder|v\d|r\d)|qwq|qwen(?:2\.5|3|2)?(?:-plus|-turbo|-max|-long|-coder|:\d)|gpt-3\.5|o1-mini|o3-mini|glm-4-(?:air|flash|plus|long)|yi-large|moonshot-v1|baichuan|doubao-(?:pro|lite)|llama-?3(?:\.1)?(?::|-)|mistral(?::|-7b|-large))/i;

/** 判断模型端点是否为已知的纯文本模型（不支持 image_url 多模态输入）。未在黑名单中的自定义模型默认放行，由运行时 400 兜底识别。 */
export function isLikelyTextOnlyModel(ep: Pick<ResolvedEndpoint, 'model' | 'baseUrl'>): boolean {
  const model = (ep.model || '').trim();
  const baseUrl = (ep.baseUrl || '').trim();
  if (!model) return false;
  if (/^(?:deepseek-ai\/)?deepseek-(?:flash|v4\.1-flash|v4-flash(?:-vision-exp)?)$/i.test(model)) return false;
  if (VISION_CAPABLE_MODEL_RE.test(model)) return false;
  if (/^https?:\/\/api\.deepseek\.com(?:\/|$)/i.test(baseUrl)) return true;
  return KNOWN_TEXT_ONLY_MODEL_RE.test(model);
}

export interface VisionCapability {
  configured: boolean;
  supportsVision: boolean;
  localOcrAvailable: boolean;
  endpoint: { providerName: string; model: string; source: 'db' | 'env' } | null;
  reason: string;
}

/** 检测当前 Vision 槽位是否支持直接识图，以及本机是否具备免费 OCR + 自动裁图兜底能力。 */
export function describeVisionCapability(store: HarnessStore | null = activeHarnessStore): VisionCapability {
  const localOcrAvailable = isMacDesktop();
  const ep = resolveModelEndpoint('vision', store);
  if (!ep) {
    return {
      configured: false,
      supportsVision: false,
      localOcrAvailable,
      endpoint: null,
      reason: '未配置可用模型，请先在「模型设置」中配置服务。',
    };
  }
  const endpoint = { providerName: ep.providerName, model: ep.model, source: ep.source };
  if (isLikelyTextOnlyModel(ep)) {
    return {
      configured: true,
      supportsVision: false,
      localOcrAvailable,
      endpoint,
      reason: `当前识图槽位指向纯文本模型（${ep.providerName} · ${ep.model}），不支持直接看图。请在「模型设置 → 板书/截屏识别（Vision）」配置多模态模型，或在文件夹导入中开启本机 OCR + 自动裁图兜底。`,
    };
  }
  return {
    configured: true,
    supportsVision: true,
    localOcrAvailable,
    endpoint,
    reason: '',
  };
}

export function effectiveSelfCheck(store: HarnessStore | null = activeHarnessStore): boolean {
  if (store) {
    const s = store.getRouting().selfCheck;
    if (typeof s === 'boolean') return s;
  }
  return config.ai.selfCheck;
}

/** 扫描本机 Ollama 或通用 OpenAI 兼容网关的可用模型列表 */
export async function scanProviderModels(opts: { baseUrl: string; apiKey?: string; allowEmptyKey?: boolean }): Promise<{
  models: string[];
  source: 'ollama' | 'openai';
}> {
  const cleanBase = opts.baseUrl.trim().replace(/\/+$/, '');
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.apiKey?.trim()) {
    headers.Authorization = `Bearer ${opts.apiKey.trim()}`;
  }

  // 1. 如果是本机 Ollama 地址，优先试 /api/tags（信息更准）
  const ollamaRoot = cleanBase.replace(/\/v1$/i, '');
  if (/127\.0\.0\.1:11434|localhost:11434/i.test(ollamaRoot)) {
    try {
      const r = await fetch(`${ollamaRoot}/api/tags`, { headers, signal: AbortSignal.timeout(3500) });
      if (r.ok) {
        const j = (await r.json()) as { models?: { name?: string }[] };
        const names = (j.models ?? []).map((m) => String(m.name ?? '').trim()).filter(Boolean);
        if (names.length > 0) return { models: [...new Set(names)], source: 'ollama' };
      }
    } catch {
      /* 继续尝试 /v1/models */
    }
  }

  // 2. 尝试通用 /models 接口（DashScope 原生 /api/v1 自动映射到 /compatible-mode/v1/models）
  const modelsBase = cleanBase.replace(
    /^(https?:\/\/dashscope(?:-intl)?\.aliyuncs\.com)\/api\/v1(?:\/.*)?$/i,
    '$1/compatible-mode/v1',
  );
  const modelsUrl = modelsBase.endsWith('/models') ? modelsBase : `${modelsBase}/models`;
  const res = await fetch(modelsUrl, { headers, signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`获取模型列表失败（HTTP ${res.status}${txt ? `：${txt.slice(0, 120)}` : ''}）`);
  }
  const j = (await res.json()) as { data?: { id?: string }[]; models?: { id?: string; name?: string }[] };
  const list = [
    ...(j.data ?? []).map((d) => String(d.id ?? '').trim()),
    ...(j.models ?? []).map((m) => String(m.id ?? m.name ?? '').trim()),
  ].filter(Boolean);
  return { models: [...new Set(list)].slice(0, 200), source: 'openai' };
}

/** 常见纯文生图模型名称特征：这类模型不支持 /chat/completions，测试连通性时改为检查网关鉴权与模型列表。 */
export const IMAGE_ONLY_MODEL_RE =
  /(dall-e|gpt-image|qwen-image|flux|kolors|cogview|seedream|wanx|wan\d+\.\d+-(?:t2i|image)|stable-diffusion|sdxl|imagen|midjourney|jimeng|ideogram|recraft)/i;

export function isLikelyImageOnlyModel(model: string): boolean {
  return IMAGE_ONLY_MODEL_RE.test((model || '').trim());
}

/**
 * 把 undici「fetch failed」背后真正的网络原因挖出来（err.cause 链可能有多层），
 * 附带系统错误码（EAI_AGAIN = DNS、ECONNRESET = 被重置、ETIMEDOUT = 超时、
 * ENETUNREACH/EHOSTUNREACH = 无路由/不可达），真机上排查联网问题时必须看到这些。
 */
export function describeNetworkError(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let depth = 0; depth < 4; depth++) {
    if (!(cur instanceof Error)) {
      if (typeof cur === 'string' && cur) parts.push(cur);
      break;
    }
    const code = (cur as Error & { code?: string }).code;
    parts.push(code ? `${cur.message}（${code}）` : cur.message);
    cur = (cur as Error & { cause?: unknown }).cause;
  }
  return parts.join(' ← ') || String(e);
}

/** 轻量级连通性探测：发送最小化请求测量延迟与可用性 */
export async function probeModelEndpoint(opts: {
  onUsage?: (usage?: TokenUsage) => void;
  provider?: { providerId: string; providerName: string };
  baseUrl: string;
  apiKey: string;
  allowEmptyKey?: boolean;
  model: string;
}): Promise<{ ok: boolean; latencyMs: number; replyPreview?: string; error?: string }> {
  const start = Date.now();
  const baseUrl = opts.baseUrl.trim().replace(/\/+$/, '');
  const model = opts.model.trim();
  if (!baseUrl || !model) {
    return { ok: false, latencyMs: 0, error: '请填写接口地址（Base URL）与模型名称。' };
  }
  if (!opts.apiKey.trim() && !opts.allowEmptyKey) {
    return { ok: false, latencyMs: 0, error: '请填写 API Key（若为本地免密服务请开启「本地免密」）。' };
  }

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${opts.apiKey.trim() || 'ollama-local'}`,
    };
    if (isLikelyImageOnlyModel(model)) {
      const probeBase = baseUrl.replace(
        /^(https?:\/\/dashscope(?:-intl)?\.aliyuncs\.com)\/api\/v1(?:\/.*)?$/i,
        '$1/compatible-mode/v1',
      );
      const modelsUrl = probeBase.endsWith('/models') ? probeBase : `${probeBase}/models`;
      const res = await fetch(modelsUrl, { headers, signal: AbortSignal.timeout(10_000) });
      const latencyMs = Date.now() - start;
      if (res.ok) {
        const j = (await res.json().catch(() => ({}))) as { data?: { id?: string }[] };
        const listed = (j.data ?? []).some((d) => String(d.id ?? '').trim() === model);
        return {
          ok: true,
          latencyMs,
          replyPreview: listed
            ? `生图网关鉴权通过，已确认存在模型 ${model}`
            : `生图网关鉴权通过（保存后可绑定到「AI 文生图配图」槽位）`,
        };
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: false, latencyMs, error: `生图网关鉴权失败（HTTP ${res.status}），请检查 API Key。` };
      }
      return {
        ok: true,
        latencyMs,
        replyPreview: '已检测到专用生图模型名（该网关未开放 /models 探测，保存并绑定槽位后即可直接生图）',
      };
    }
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { ...headers, ...openCodeHeaders(baseUrl) },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: '请只回复 OK 两个字母' }],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return {
        ok: false,
        latencyMs,
        error: `上游返回 HTTP ${res.status}${txt ? `：${modelErrorMessage(txt).replace(/\s+/g, ' ').slice(0, 160)}` : ''}`,
      };
    }
    const data = (await res.json()) as { usage?: TokenUsage; choices?: { message?: { content?: unknown } }[] };
    opts.onUsage?.(data?.usage);
    if (opts.provider) trackTokenUsage({ ...opts.provider, model }, data?.usage);
    const rawContent = data?.choices?.[0]?.message?.content;
    const preview = typeof rawContent === 'string' ? rawContent.trim().slice(0, 40) : '连接正常';
    return { ok: true, latencyMs, replyPreview: preview || '连接正常' };
  } catch (e) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: describeNetworkError(e),
    };
  }
}
