import type { FastifyInstance } from 'fastify';
import { config } from './config.js';
import { openDatabase } from './storage/sqlite.js';
import { Repo } from './storage/repo.js';
import { buildApp } from './app.js';

export interface StartServerOptions {
  port?: number;
  host?: string;
  dbPath?: string;
  webDist?: string;
  desktopToken?: string;
  /** 传 false 时不托管前端（iPad 内嵌模式：页面由应用打包资源提供） */
  serveWeb?: boolean;
  /** 仅 iPad 内嵌模式传入：允许应用自身页面的来源跨域访问 /api */
  corsOrigin?: string;
  appVersion?: string;
  logger?: boolean;
  onRegisterRoutes?: (app: FastifyInstance, repo: Repo) => void;
}

export async function startServer(opts: StartServerOptions = {}) {
  const dbPath = opts.dbPath ?? config.dbPath;
  const host = opts.host ?? config.host;
  const port = opts.port ?? config.port;

  // 数据库：启动时打开并执行迁移；打不开就不启动（避免「看起来能用但什么都没保存」）
  const sqlite = openDatabase(dbPath);
  const repo = new Repo(sqlite, { dbPath });

  let closed = false;
  const closeDb = () => {
    try {
      sqlite.close();
    } catch {
      /* 已关闭 */
    }
  };

  let app: Awaited<ReturnType<typeof buildApp>>;
  try {
    app = await buildApp(repo, {
      logger: opts.logger,
      webDist: opts.webDist,
      desktopToken: opts.desktopToken,
      corsOrigin: opts.corsOrigin,
      serveWeb: opts.serveWeb,
      appVersion: opts.appVersion,
      onRegisterRoutes: opts.onRegisterRoutes,
    });
    await app.listen({ port, host });
  } catch (err) {
    closeDb();
    throw err;
  }

  const addr = app.server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      const closePromise = app.close();
      app.server.closeIdleConnections?.();
      app.server.closeAllConnections?.();
      await closePromise;
    } finally {
      closeDb();
    }
  };

  return {
    app,
    repo,
    dbPath,
    host,
    port: actualPort,
    close,
  };
}
