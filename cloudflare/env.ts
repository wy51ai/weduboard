// Cloudflare Workers 绑定与环境变量类型定义。

export interface CfEnv {
  /** 前端静态资源（web/dist，由 Workers Static Assets 托管） */
  ASSETS: Fetcher;
  /** SQLite-backed Durable Object 命名空间（每个工作区独享一个私有 SQLite 实例） */
  WEDUBOARD_DO: DurableObjectNamespace;
  /** 可选 R2 存储桶：配置后图片二进制自动存入 R2，突破 DO SQLite 单行 8 MB 限制 */
  ASSETS_BUCKET?: R2Bucket;

  // ---- 应用配置与密钥（可通过 Cloudflare Dashboard Secrets / wrangler secret put 设置） ----
  WEDUBOARD_ACCESS_CODES?: string;
  WEDUBOARD_MASTER_KEY?: string;
  /** 'single'（默认：单工作区共享一个 DO） | 'per-code'（按体验码隔离各自独立的 SQLite 库） */
  WEDUBOARD_TENANT_MODE?: string;
  WEDUBOARD_ALLOW_REMOTE_SETTINGS?: string;
  WEDUBOARD_ALLOW_REMOTE_BACKUP?: string;
  WEDUBOARD_BACKUP_MAX_BYTES?: string;
  WEDUBOARD_MAX_IMAGE_BYTES?: string;
  WEDUBOARD_MAX_ASSET_BYTES?: string;
  WEDUBOARD_MAX_DOC_BYTES?: string;

  // ---- 可选默认 AI 模型环境变量（也可直接在网页「设置」面板里加密配置） ----
  WEDUBOARD_AI_BASE_URL?: string;
  WEDUBOARD_AI_API_KEY?: string;
  WEDUBOARD_AI_MODEL?: string;
  WEDUBOARD_AI_RESPONSE_FORMAT?: string;
  WEDUBOARD_AI_STREAM?: string;
  WEDUBOARD_AI_SELF_CHECK?: string;
  WEDUBOARD_AI_MAX_TOKENS?: string;
  WEDUBOARD_AI_REASONING_HEADROOM?: string;
  WEDUBOARD_MODEL_TIMEOUT_MS?: string;
  WEDUBOARD_JOB_TIMEOUT_MS?: string;

  [key: string]: unknown;
}
