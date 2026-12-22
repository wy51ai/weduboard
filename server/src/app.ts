// Fastify 应用装配（不监听端口）：index.ts 用它启动服务；check:sqlite 用它在进程内（inject）验证数据接口；Cloudflare Durable Object 通过 buildAppContext 复用全部路由。
import Fastify, { type FastifyInstance } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BankFolderImportManager } from './bankImport/runner.js';
import { SERVER_ROOT, config } from './config.js';
import { ApiError } from './errors.js';
import { registerRecognize } from './routes/recognize.js';
import { registerGenerate } from './routes/generate.js';
import { registerFigure } from './routes/figure.js';
import { registerMisc } from './routes/misc.js';
import { registerData } from './routes/data.js';
import { registerKnowledge } from './routes/knowledge.js';
import { registerBankExtract } from './routes/bankExtract.js';
import { registerBankFolderImport } from './routes/bankFolderImport.js';
import { registerSettings } from './routes/settings.js';
import { registerHarness } from './routes/harness.js';
import { setActiveHarnessStore } from './harness/modelRouter.js';
import { HarnessStore } from './harness/store.js';
import { installKnowledgeGraphAutoWeave } from './knowledgeGraph.js';
import type { AssetBlobStore } from './storage/dbInterface.js';
import type { Repo } from './storage/repo.js';

export interface BuildAppOptions {
  logger?: boolean;
  serveWeb?: boolean;
  webDist?: string;
  desktopToken?: string;
  appVersion?: string;
  kgAutoWeaveDebounceMs?: number;
  cloudMode?: boolean;
  assetBlobStore?: AssetBlobStore;
  allowRemoteSettings?: boolean;
  allowRemoteBackup?: boolean;
  backupMaxBytes?: number;
  onRegisterRoutes?: (app: FastifyInstance, repo: Repo) => void;
}

export interface BuiltAppContext {
  app: FastifyInstance;
  repo: Repo;
  harnessStore: HarnessStore;
  bankImportManager: BankFolderImportManager | null;
}

export async function buildAppContext(repo: Repo, opts: BuildAppOptions = {}): Promise<BuiltAppContext> {
  const cloudMode = Boolean(opts.cloudMode ?? config.cloudMode);
  const app = Fastify({
    bodyLimit: Math.ceil(config.maxImageBytes * 1.4) + 256 * 1024,
    logger: opts.logger === false ? false : {
      level: process.env.LOG_LEVEL ?? 'info',
      // 只记录方法、路径、状态与耗时；不记录请求体、体验码等内容
      serializers: {
        req: (r) => ({ method: r.method, url: r.url }),
        res: (r) => ({ statusCode: r.statusCode }),
      },
    },
  });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    if (!req.url.startsWith('/api/')) {
      reply.header(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; script-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      );
    } else {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ApiError) return reply.status(err.status).send(err.toBody());
    const e = err as { statusCode?: number; code?: string; message?: string };
    if (e.code === 'FST_ERR_CTP_BODY_TOO_LARGE')
      return reply.status(413).send(new ApiError('IMAGE_TOO_LARGE', '请求体过大，请缩小圈选范围。', 413).toBody());
    if (e.statusCode && e.statusCode < 500)
      return reply.status(e.statusCode).send(new ApiError('BAD_REQUEST', '请求格式不正确。', e.statusCode).toBody());
    app.log.error({ err: { message: e.message, code: e.code } }, 'unhandled');
    return reply.status(500).send(new ApiError('INTERNAL', '服务内部错误。', 500).toBody());
  });

  const desktopToken = opts.desktopToken ?? config.desktopToken;
  if (desktopToken) {
    const expectedHash = createHash('sha256').update(desktopToken).digest();
    app.addHook('onRequest', async (req) => {
      if (!req.url.startsWith('/api/')) return;
      const raw = req.headers['x-desktop-token'];
      const actual = (Array.isArray(raw) ? raw[0] : raw ?? '').trim();
      if (!actual) throw new ApiError('FORBIDDEN', '非法本地请求。', 403);
      const actualHash = createHash('sha256').update(actual).digest();
      if (!timingSafeEqual(expectedHash, actualHash)) {
        throw new ApiError('FORBIDDEN', '非法本地请求。', 403);
      }
    });
  }

  const harnessStore = new HarnessStore(repo);
  // 仅当数据库已迁移至 v12（含 ai_providers 表）时挂载全局模型路由，兼容低版本迁移测试
  const hasHarnessTables = Boolean(
    repo.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ai_providers'").get(),
  );
  if (hasHarnessTables) {
    setActiveHarnessStore(harnessStore);
  }

  registerData(app, repo, {
    assetBlobStore: opts.assetBlobStore,
    allowRemoteBackup: opts.allowRemoteBackup,
    backupMaxBytes: opts.backupMaxBytes,
  });
  registerMisc(app, opts.appVersion);
  registerRecognize(app);
  registerGenerate(app, repo);
  registerFigure(app);
  registerKnowledge(app, repo);
  if (repo.hasKnowledgeGraphTables()) {
    const disposeKgAutoWeave = installKnowledgeGraphAutoWeave(repo, {
      debounceMs: opts.kgAutoWeaveDebounceMs,
    });
    app.addHook('onClose', async () => {
      disposeKgAutoWeave();
    });
  }
  registerBankExtract(app, repo);
  const hasImportTables = Boolean(
    repo.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bank_import_jobs'").get(),
  );
  let bankImportManager: BankFolderImportManager | null = null;
  if (hasImportTables) {
    bankImportManager = registerBankFolderImport(app, repo, {
      hasDesktopToken: Boolean(desktopToken),
      cloudMode,
    });
  }
  if (hasHarnessTables) {
    registerSettings(app, harnessStore, {
      hasDesktopToken: Boolean(desktopToken),
      allowRemoteSettings: opts.allowRemoteSettings,
    });
    registerHarness(app, repo, harnessStore);
  }
  opts.onRegisterRoutes?.(app, repo);

  // 生产模式：若已构建前端，则一并托管（单端口即可使用）；云端/Workers 静态资源由边缘直接托管
  if (opts.serveWeb !== false) {
    const webDist = opts.webDist || config.webDist || resolve(SERVER_ROOT, '..', 'web', 'dist');
    if (existsSync(resolve(webDist, 'index.html'))) {
      const { default: fastifyStatic } = await import('@fastify/static');
      await app.register(fastifyStatic, { root: webDist, wildcard: false });
      app.setNotFoundHandler((req, reply) => {
        if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.sendFile('index.html');
        return reply.status(404).send(new ApiError('BAD_REQUEST', '接口不存在。', 404).toBody());
      });
    } else {
      app.setNotFoundHandler((_req, reply) => reply.status(404).send(new ApiError('BAD_REQUEST', '接口不存在。', 404).toBody()));
    }
  } else {
    app.setNotFoundHandler((_req, reply) => reply.status(404).send(new ApiError('BAD_REQUEST', '接口不存在。', 404).toBody()));
  }

  return { app, repo, harnessStore, bankImportManager };
}

export async function buildApp(repo: Repo, opts: BuildAppOptions = {}) {
  return (await buildAppContext(repo, opts)).app;
}
