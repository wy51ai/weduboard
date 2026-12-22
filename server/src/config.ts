// 服务端配置。只读取 WEDUBOARD_* 与 PORT/HOST 变量：
// 刻意不读取 OPENAI_API_KEY、ANTHROPIC_* 等通用变量，避免误用本机碰巧存在的其他凭据。
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = typeof __dirname === 'string' ? __dirname : typeof import.meta.url === 'string' && import.meta.url.startsWith('file:') ? dirname(fileURLToPath(import.meta.url)) : '.';
export const SERVER_ROOT = resolve(here, '..');

// 仅加载 WEDUBOARD_ENV_FILE（若指定）或 server/.env（若存在）。已存在的进程环境变量优先。
// 在 Cloudflare Workers 等无本地文件系统环境里静默跳过。
try {
  const envFile = process.env.WEDUBOARD_ENV_FILE?.trim() || resolve(SERVER_ROOT, '.env');
  if (typeof process.loadEnvFile === 'function' && existsSync(envFile)) process.loadEnvFile(envFile);
} catch {
  /* 非本地 Node 环境跳过 .env 文件加载 */
}

function str(name: string, def = ''): string {
  const v = process.env[name];
  return v == null ? def : v.trim();
}
function int(name: string, def: number, min = 0): number {
  const v = Number.parseInt(str(name), 10);
  return Number.isFinite(v) && v >= min ? v : def;
}
function bool(name: string, def: boolean): boolean {
  const v = str(name).toLowerCase();
  if (!v) return def;
  return ['1', 'true', 'yes', 'on'].includes(v);
}

export type ResponseFormatMode = 'json_schema' | 'json_object' | 'none';

/** WEDUBOARD_AI_TEMPERATURE：数字；none / omit / off / 空串以外的非数字 → 不发送 temperature（部分推理模型只接受默认值）。 */
export function parseTemperature(raw: string | undefined): number | null {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return 0.4;
  if (['none', 'omit', 'off', 'default', 'null'].includes(v)) return null;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) && n >= 0 && n <= 2 ? n : 0.4;
}

function buildConfig() {
  const rf = str('WEDUBOARD_AI_RESPONSE_FORMAT', 'json_object') as ResponseFormatMode;
  const mtp = str('WEDUBOARD_AI_MAX_TOKENS_PARAM', 'max_tokens');
  const modelTimeoutMs = int('WEDUBOARD_MODEL_TIMEOUT_MS', 300_000, 5_000);

  return {
    port: int('PORT', 8787, 1),
    host: str('HOST', '127.0.0.1'),
    ai: {
      baseUrl: str('WEDUBOARD_AI_BASE_URL').replace(/\/+$/, ''),
      apiKey: str('WEDUBOARD_AI_API_KEY'),
      model: str('WEDUBOARD_AI_MODEL'),
      responseFormat: (['json_schema', 'json_object', 'none'].includes(rf) ? rf : 'json_object') as ResponseFormatMode,
      /** 单次调用的默认输出上限（推理模型的思考也算在内） */
      maxTokens: int('WEDUBOARD_AI_MAX_TOKENS', 8000, 256),
      /** 每次调用的下限：代码里给的较小上限（如自检 1500）会被抬到这个值 */
      minTokens: int('WEDUBOARD_AI_MIN_TOKENS', 2000, 0),
      /** 推理余量：每次调用在上限之上再加这么多（推理模型建议 8000–16000；普通模型 0） */
      reasoningHeadroom: int('WEDUBOARD_AI_REASONING_HEADROOM', 0, 0),
      /** 截断时放大重试的天花板 */
      maxTokensCap: int('WEDUBOARD_AI_MAX_TOKENS_CAP', 32_000, 512),
      /** max_tokens（默认）/ max_completion_tokens（OpenAI o 系列等）/ none（不发送） */
      maxTokensParam: (['max_tokens', 'max_completion_tokens', 'none'].includes(mtp) ? mtp : 'max_tokens') as 'max_tokens' | 'max_completion_tokens' | 'none',
      /** null = 不发送 temperature */
      temperature: parseTemperature(process.env.WEDUBOARD_AI_TEMPERATURE),
      selfCheck: bool('WEDUBOARD_AI_SELF_CHECK', true),
      /** 流式输出（SSE）。慢模型、各类网关下更稳；false = 一次性返回（注意 Node 内置 fetch 自身约 300 秒的首包等待上限） */
      stream: bool('WEDUBOARD_AI_STREAM', true),
      /** 流式时请求 stream_options.include_usage（用量统计）；上游不接受时自动关闭 */
      streamUsage: bool('WEDUBOARD_AI_STREAM_USAGE', true),
      /** 单次调用（一次 HTTP 请求）的总时长上限 */
      modelTimeoutMs,
      /** 连续多久没有任何数据（首包、正文、思考、心跳）就判定卡住并重试；非流式时即等待整个响应的时间上限 */
      idleTimeoutMs: Math.min(modelTimeoutMs, int('WEDUBOARD_MODEL_IDLE_TIMEOUT_MS', 120_000, 5_000)),
      /** 上游 408/425/429/499/5xx、连接中断、空闲超时的重试次数（不含首次） */
      retries: int('WEDUBOARD_AI_RETRIES', 2, 0),
      retryBaseMs: int('WEDUBOARD_AI_RETRY_BASE_MS', 1000, 0),
      /** 一次出题任务（多道题 + 自检）的总时长上限 */
      jobTimeoutMs: int('WEDUBOARD_JOB_TIMEOUT_MS', 900_000, 10_000),
    },
    accessCodes: str('WEDUBOARD_ACCESS_CODES')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    limits: {
      modelCallsPerCodeDaily: int('WEDUBOARD_LIMIT_CALLS_PER_CODE_DAILY', 200, 1),
      modelCallsGlobalDaily: int('WEDUBOARD_LIMIT_CALLS_GLOBAL_DAILY', 2000, 1),
      tokensGlobalDaily: int('WEDUBOARD_LIMIT_TOKENS_GLOBAL_DAILY', 3_000_000, 1000),
      requestsPerMinute: int('WEDUBOARD_RATE_PER_MINUTE', 20, 1),
    },
    maxImageBytes: int('WEDUBOARD_MAX_IMAGE_BYTES', 4_000_000, 100_000),
    /** SQLite 数据文件（板书、题卡、试卷、图片、历史版本）。默认在仓库根目录 data/ 下（已 gitignore）。相对路径按仓库根目录解析 */
    dbPath: resolveDbPath(str('WEDUBOARD_DB_PATH')),
    /** 前端静态产物目录（空则按 SERVER_ROOT/../web/dist 解析） */
    webDist: str('WEDUBOARD_WEB_DIST'),
    /** 桌面端本地请求校验令牌（非空时 /api/* 需携带匹配的 X-Desktop-Token 请求头） */
    desktopToken: str('WEDUBOARD_DESKTOP_TOKEN'),
    /** 单个板书 / 试卷 JSON 的上限（字节） */
    maxDocBytes: int('WEDUBOARD_MAX_DOC_BYTES', 50_000_000, 1_000_000),
    /** 单张图片资源的上限（字节） */
    maxAssetBytes: int('WEDUBOARD_MAX_ASSET_BYTES', 20_000_000, 100_000),
    /** 云端部署模式（Cloudflare Workers 等无本地文件系统与本机 CLI 工具的环境） */
    cloudMode: bool('WEDUBOARD_CLOUD_MODE', false),
    /** 允许非回环远程修改模型配置（建议配合体验码或 Cloudflare Access 使用） */
    allowRemoteSettings: bool('WEDUBOARD_ALLOW_REMOTE_SETTINGS', false),
    /** 允许非回环远程导出/导入备份 */
    allowRemoteBackup: bool('WEDUBOARD_ALLOW_REMOTE_BACKUP', false),
    /** 全量备份单次导入导出上限（字节；Workers 128MB 内存环境下建议设为 20MB 左右） */
    backupMaxBytes: int('WEDUBOARD_BACKUP_MAX_BYTES', 500_000_000, 1_000_000),
  };
}

export const config = buildConfig();

/**
 * 将运行时注入的环境变量（例如 Cloudflare Workers / Durable Object 的 `env` 对象）
 * 同步到 `process.env` 并原地刷新 `config`，保证所有模块读取到最新配置。
 */
export function applyEnvConfig(env?: Record<string, unknown>) {
  if (env) {
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === 'string') process.env[k] = v;
    }
  }
  const next = buildConfig();
  Object.assign(config.ai, next.ai);
  Object.assign(config.limits, next.limits);
  config.port = next.port;
  config.host = next.host;
  config.accessCodes = next.accessCodes;
  config.maxImageBytes = next.maxImageBytes;
  config.dbPath = next.dbPath;
  config.webDist = next.webDist;
  config.desktopToken = next.desktopToken;
  config.maxDocBytes = next.maxDocBytes;
  config.maxAssetBytes = next.maxAssetBytes;
  config.cloudMode = next.cloudMode;
  config.allowRemoteSettings = next.allowRemoteSettings;
  config.allowRemoteBackup = next.allowRemoteBackup;
  config.backupMaxBytes = next.backupMaxBytes;
}

/**
 * 路由 / 任务的时长上限：至少容得下「两次完整的模型调用（Schema 修复重试）+ 余量」，
 * 不会因为 WEDUBOARD_JOB_TIMEOUT_MS 设得比模型超时小而在模型还没超时前就把调用砍掉。
 */
export function aiRouteTimeoutMs(calls = 2): number {
  return Math.max(config.ai.jobTimeoutMs, calls * config.ai.modelTimeoutMs + 30_000);
}

/** 启动时提示的配置问题（不阻止启动）。 */
export function aiConfigWarnings(): string[] {
  const w: string[] = [];
  if (config.ai.jobTimeoutMs < 2 * config.ai.modelTimeoutMs + 30_000)
    w.push(`WEDUBOARD_JOB_TIMEOUT_MS（${config.ai.jobTimeoutMs}）小于两次模型调用所需（${2 * config.ai.modelTimeoutMs + 30_000}），已按后者执行`);
  if (!config.ai.stream && config.ai.modelTimeoutMs > 290_000)
    w.push('非流式模式下 Node 内置 fetch 等待首包最多约 300 秒，WEDUBOARD_MODEL_TIMEOUT_MS 超过这个值可能不起作用；慢模型请用流式（WEDUBOARD_AI_STREAM=true）');
  if (config.ai.maxTokens + config.ai.reasoningHeadroom > config.ai.maxTokensCap) w.push('WEDUBOARD_AI_MAX_TOKENS + WEDUBOARD_AI_REASONING_HEADROOM 超过 WEDUBOARD_AI_MAX_TOKENS_CAP，按上限截断');
  return w;
}

function resolveDbPath(v: string): string {
  if (v === ':memory:' || v === ':durable-object:') return v;
  return v ? resolve(SERVER_ROOT, '..', v) : resolve(SERVER_ROOT, '..', 'data', 'weduboard.sqlite');
}

/** 缺失的必填模型变量名。为空表示已配置。 */
export function missingModelEnv(): string[] {
  const out: string[] = [];
  if (!config.ai.baseUrl) out.push('WEDUBOARD_AI_BASE_URL');
  if (!config.ai.apiKey) out.push('WEDUBOARD_AI_API_KEY');
  if (!config.ai.model) out.push('WEDUBOARD_AI_MODEL');
  return out;
}

export function modelConfigured(): boolean {
  return missingModelEnv().length === 0;
}
