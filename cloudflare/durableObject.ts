// WeduBoard Cloudflare Durable Object：
// - 每个工作区（单租户默认 'default'，或 per-code 模式下按体验码隔离）对应一个独立 DO 实例与私有 SQLite 数据库；
// - 通过零 eval 的 CloudRouter 直接挂载全部 server/src/routes/*，规避 Fastify/find-my-way 在 workerd 中的 EvalError；
// - 4 个 SSE 流式接口（出题、教研编排、实时模型活动、批量导入进度）直接使用 Workers 原生 Web ReadableStream，无 120s 截断且支持断连即时取消；
// - 若绑定了 R2 存储桶 ASSETS_BUCKET，图片二进制自动外置到 R2，SQLite 仅保存元信息；未绑定时回退到 DO SQLite BLOB（单图建议 ≤ 6 MB）。
import { DurableObject } from 'cloudflare:workers';
import { randomBytes } from 'node:crypto';
import rootPkg from '../package.json' with { type: 'json' };
import type { BankFolderImportManager } from '../server/src/bankImport/runner.js';
import { applyEnvConfig, config } from '../server/src/config.js';
import { setRuntimeMasterKey } from '../server/src/harness/crypto.js';
import { setActiveHarnessStore } from '../server/src/harness/modelRouter.js';
import { HarnessStore } from '../server/src/harness/store.js';
import { installKnowledgeGraphAutoWeave } from '../server/src/knowledgeGraph.js';
import { registerBankExtract } from '../server/src/routes/bankExtract.js';
import { prepareBankImportEventsSse, registerBankFolderImport } from '../server/src/routes/bankFolderImport.js';
import { registerData } from '../server/src/routes/data.js';
import { registerFigure } from '../server/src/routes/figure.js';
import { prepareGenerateSse, registerGenerate } from '../server/src/routes/generate.js';
import { prepareOrchestrateSse, registerHarness } from '../server/src/routes/harness.js';
import { registerKnowledge } from '../server/src/routes/knowledge.js';
import { prepareUsageLiveSse, registerMisc } from '../server/src/routes/misc.js';
import { registerRecognize } from '../server/src/routes/recognize.js';
import { registerSettings } from '../server/src/routes/settings.js';
import { createWebSseResponse, errorToWebResponse, headersToRecord } from '../server/src/routes/sse.js';
import { migrate } from '../server/src/storage/migrations.js';
import { Repo } from '../server/src/storage/repo.js';
import { CloudRouter } from './cloudRouter.js';
import { DoSqliteDatabase } from './doSqlite.js';
import type { CfEnv } from './env.js';
import { R2AssetBlobStore } from './r2Assets.js';

const MASTER_KEY_KV = '__weduboard_master_key';
const TENANT_ID_KV = '__weduboard_tenant_id';
const DEFAULT_CF_BACKUP_MAX_BYTES = 20_000_000;
const DEFAULT_CF_INLINE_ASSET_MAX_BYTES = 6_000_000;

function parseEnvBool(raw: string | undefined, fallback: boolean): boolean {
  if (!raw || !raw.trim()) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

interface DoAppContext {
  router: CloudRouter;
  repo: Repo;
  harnessStore: HarnessStore;
  bankImportManager: BankFolderImportManager | null;
}

export class WeduBoardDO extends DurableObject<CfEnv> {
  private built: DoAppContext | null = null;
  private masterKeyHex = '';
  private tenantId = 'default';
  private initPromise: Promise<DoAppContext> | null = null;

  constructor(ctx: DurableObjectState, env: CfEnv) {
    super(ctx, env);
  }

  private syncRuntimeConfig() {
    applyEnvConfig(this.env as Record<string, unknown>);
    config.cloudMode = true;
    config.dbPath = ':durable-object:';
    if (!this.env.WEDUBOARD_BACKUP_MAX_BYTES) {
      config.backupMaxBytes = DEFAULT_CF_BACKUP_MAX_BYTES;
    }
    if (!this.env.ASSETS_BUCKET && !this.env.WEDUBOARD_MAX_ASSET_BYTES) {
      config.maxAssetBytes = DEFAULT_CF_INLINE_ASSET_MAX_BYTES;
    }
    if (!this.env.WEDUBOARD_MASTER_KEY && this.masterKeyHex) {
      setRuntimeMasterKey(this.masterKeyHex);
    }
  }

  private async ensureReady(hintTenantId?: string): Promise<DoAppContext> {
    if (this.built) {
      this.syncRuntimeConfig();
      setActiveHarnessStore(this.built.harnessStore);
      return this.built;
    }
    if (!this.initPromise) {
      this.initPromise = this.ctx.blockConcurrencyWhile(async () => {
        if (this.built) return this.built;

        // 持久化租户标识（供 R2 命名空间前缀使用）
        const savedTenant = this.ctx.storage.kv.get<string>(TENANT_ID_KV);
        if (savedTenant) {
          this.tenantId = savedTenant;
        } else if (hintTenantId) {
          this.tenantId = hintTenantId;
          this.ctx.storage.kv.put(TENANT_ID_KV, hintTenantId);
        }

        // 若未通过 Secrets 配置 WEDUBOARD_MASTER_KEY，则在 DO 持久化 KV 中自动生成并保存主密钥
        if (!this.env.WEDUBOARD_MASTER_KEY?.trim()) {
          let keyHex = this.ctx.storage.kv.get<string>(MASTER_KEY_KV);
          if (!keyHex) {
            keyHex = randomBytes(32).toString('hex');
            this.ctx.storage.kv.put(MASTER_KEY_KV, keyHex);
          }
          this.masterKeyHex = keyHex;
        }

        this.syncRuntimeConfig();

        const db = new DoSqliteDatabase(this.ctx.storage);
        try {
          db.exec('PRAGMA foreign_keys = ON');
        } catch {
          /* 部分运行时默认开启或限制 PRAGMA */
        }
        migrate(db);

        const repo = new Repo(db, { dbPath: ':durable-object:' });
        const assetBlobStore = this.env.ASSETS_BUCKET
          ? new R2AssetBlobStore(this.env.ASSETS_BUCKET, this.tenantId)
          : undefined;

        const allowRemoteSettings = parseEnvBool(this.env.WEDUBOARD_ALLOW_REMOTE_SETTINGS, true);
        const allowRemoteBackup = parseEnvBool(this.env.WEDUBOARD_ALLOW_REMOTE_BACKUP, true);

        const router = new CloudRouter({
          bodyLimit: Math.ceil(config.maxImageBytes * 1.4) + 256 * 1024,
        });
        const app = router.asFastify();
        const harnessStore = new HarnessStore(repo);
        setActiveHarnessStore(harnessStore);

        registerData(app, repo, {
          assetBlobStore,
          allowRemoteBackup,
          backupMaxBytes: config.backupMaxBytes,
        });
        registerMisc(app, typeof rootPkg?.version === 'string' ? rootPkg.version : '0.0.0');
        registerRecognize(app);
        registerGenerate(app, repo);
        registerFigure(app);
        registerKnowledge(app, repo);
        if (repo.hasKnowledgeGraphTables()) {
          installKnowledgeGraphAutoWeave(repo);
        }
        registerBankExtract(app, repo);
        const bankImportManager = registerBankFolderImport(app, repo, {
          cloudMode: true,
        });
        registerSettings(app, harnessStore, {
          allowRemoteSettings,
        });
        registerHarness(app, repo, harnessStore);

        await router.ready();
        this.built = { router, repo, harnessStore, bankImportManager };
        return this.built;
      });
    }
    try {
      const built = await this.initPromise;
      this.syncRuntimeConfig();
      setActiveHarnessStore(built.harnessStore);
      return built;
    } catch (err) {
      this.initPromise = null;
      throw err;
    }
  }

  private async tryHandleSse(request: Request, url: URL, built: DoAppContext): Promise<Response | null> {
    const method = request.method.toUpperCase();
    const path = url.pathname;
    const reqHeaders = headersToRecord(request.headers);

    if (method === 'POST' && path === '/api/generate') {
      try {
        const body = await request.json().catch(() => null);
        const setup = prepareGenerateSse({ headers: reqHeaders }, body, built.repo);
        return createWebSseResponse(setup, request.signal);
      } catch (err) {
        return errorToWebResponse(err);
      }
    }

    if (method === 'POST' && path === '/api/harness/orchestrate') {
      try {
        const body = await request.json().catch(() => null);
        const setup = prepareOrchestrateSse({ headers: reqHeaders }, body, built.repo, built.harnessStore);
        return createWebSseResponse(setup, request.signal);
      } catch (err) {
        return errorToWebResponse(err);
      }
    }

    if (method === 'GET' && path === '/api/usage/live') {
      try {
        const setup = prepareUsageLiveSse({ headers: reqHeaders });
        return createWebSseResponse(setup, request.signal);
      } catch (err) {
        return errorToWebResponse(err);
      }
    }

    if (method === 'GET' && built.bankImportManager) {
      const m = /^\/api\/bank\/import-jobs\/([^/]+)\/events$/.exec(path);
      if (m) {
        try {
          const jobId = decodeURIComponent(m[1]!);
          const setup = prepareBankImportEventsSse({ headers: reqHeaders }, jobId, built.repo, built.bankImportManager);
          return createWebSseResponse(setup, request.signal);
        } catch (err) {
          return errorToWebResponse(err);
        }
      }
    }

    return null;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const tenantHint = request.headers.get('x-weduboard-tenant')?.trim() || undefined;
    const built = await this.ensureReady(tenantHint);

    // 1) 4 个 SSE 流式路由走 Workers 原生 ReadableStream
    const sseRes = await this.tryHandleSse(request, url, built);
    if (sseRes) return sseRes;

    // 2) 其余全部 /api/* 路由走零 eval CloudRouter
    return built.router.dispatch(request);
  }
}
