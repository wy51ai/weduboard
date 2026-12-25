import { registerCreation } from './routes/creation.js';
// Fastify 应用装配（不监听端口）：index.ts 用它启动服务；check:sqlite 用它在进程内（inject）验证数据接口。
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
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
import type { Repo } from './storage/repo.js';

export async function buildApp(
  repo: Repo,
  opts: {
    logger?: boolean;
    serveWeb?: boolean;
    webDist?: string;
    desktopToken?: string;
    /** 仅 iPad 内嵌模式传入（如 'capacitor://localhost'）：允许该来源跨域访问 /api，其余来源不加跨域头 */
    corsOrigin?: string;
    appVersion?: string;
    kgAutoWeaveDebounceMs?: number;
    onRegisterRoutes?: (app: FastifyInstance, repo: Repo) => void;
  } = {},
) {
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
    // 静态沙箱入口刷新时也必须保留同一套 CSP，避免 304 把缓存的课件策略改为主页面策略。
    const frame = req.url.split('?')[0] === '/lesson-frame.html';
    const html = reply.statusCode === 200 && reply.getHeader('content-type')?.toString().includes('text/html');
    if (frame && (reply.statusCode === 304 || html)) {
      reply.header('X-Frame-Options', 'SAMEORIGIN');
      reply.header('Content-Security-Policy', "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'self'; frame-src about:; img-src data:; font-src data:; base-uri 'none'; form-action 'none'");
      return payload;
    }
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


  // 仅内嵌模式启用：只允许应用自身页面跨域访问 /api。必须注册在令牌校验之前，
  // 让预检（OPTIONS）无需令牌即可应答；跨域头只对匹配的 Origin 返回，其余来源维持现状。
  const corsOrigin = opts.corsOrigin?.trim();
  if (corsOrigin) {
    app.addHook('onRequest', async (req, reply) => {
      if (!req.url.startsWith('/api/')) return;
      const origin = req.headers.origin;
      if (req.method === 'OPTIONS') {
        if (origin === corsOrigin) {
          reply
            .header('Access-Control-Allow-Origin', corsOrigin)
            .header('Vary', 'Origin')
            .header('Access-Control-Allow-Headers', 'Content-Type, X-Access-Code, X-Confirm, X-Desktop-Token')
            .header('Access-Control-Allow-Methods', 'GET, PUT, POST, PATCH, DELETE, OPTIONS')
            .header('Access-Control-Max-Age', '600')
            .code(204)
            .send();
        }
        return;
      }
      if (origin === corsOrigin) {
        // 必须写到原始响应（reply.raw.setHeader）而不是 reply.header()：
        // reply.hijack() 的 SSE 响应（/api/generate、题库导入事件）会绕过 Fastify 的
        // 头序列化，预设的 reply.header 不会应用——真机上 WKWebView 会因缺少
        // Access-Control-Allow-Origin 拒绝读取流式响应。
        reply.raw.setHeader('Access-Control-Allow-Origin', corsOrigin);
        reply.raw.setHeader('Vary', 'Origin');
        // 页面从这三个响应头读取图片资源元数据（persistence/storage.ts）
        reply.raw.setHeader('Access-Control-Expose-Headers', 'X-Asset-Width, X-Asset-Height, X-Asset-Created');
      }
    });
  }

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

  if (repo.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='creation_jobs'").get()) {
    registerCreation(app, repo);
  }
  registerData(app, repo);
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
  if (hasImportTables) {
    registerBankFolderImport(app, repo, { hasDesktopToken: Boolean(desktopToken) });
  }
  if (hasHarnessTables) {
    registerSettings(app, harnessStore, { hasDesktopToken: Boolean(desktopToken) });
    registerHarness(app, repo, harnessStore);
  }
  opts.onRegisterRoutes?.(app, repo);

  // 生产模式：若已构建前端，则一并托管（单端口即可使用）
  const webDist = opts.webDist || config.webDist || resolve(SERVER_ROOT, '..', 'web', 'dist');
  if (opts.serveWeb !== false && existsSync(resolve(webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDist, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.sendFile('index.html');
      return reply.status(404).send(new ApiError('BAD_REQUEST', '接口不存在。', 404).toBody());
    });
  } else {
    app.setNotFoundHandler((_req, reply) => reply.status(404).send(new ApiError('BAD_REQUEST', '接口不存在。', 404).toBody()));
  }


  return app;
}
