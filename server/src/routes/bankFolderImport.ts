// 题库文件夹批量导入（支持断点续读、去重、回滚与 SSE 实时进度）HTTP 路由。
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { identify } from '../auth.js';
import { ApiError } from '../errors.js';
import type { BankAiExtractor } from '../bankImport/aiArrange.js';
import type { LocalPageAnalyzer } from '../bankImport/imageFigures.js';
import { BankFolderImportManager, buildDefaultImportConfig } from '../bankImport/runner.js';
import { describeVisionCapability, type VisionCapability } from '../harness/modelRouter.js';
import {
  classifyBankImportFile,
  computeFolderFingerprint,
  inferMetaFromRelPath,
  normalizeRelPath,
  scanLocalFolder,
} from '../bankImport/scan.js';
import type { BankImportItemStatus, Repo } from '../storage/repo.js';
import { ensureModelConfigured, parseBody } from './common.js';
import { attachFastifySse, type SseSetup } from './sse.js';

const uid = (prefix: string) => `${prefix}${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;

const configPatchSchema = z
  .object({
    subject: z.string().max(20).optional(),
    grade: z.string().max(20).optional(),
    difficulty: z.enum(['基础', '中等', '提高']).optional(),
    autoTagFromPath: z.boolean().optional(),
    autoInferMetaFromPath: z.boolean().optional(),
    preserveOriginalAnswer: z.boolean().optional(),
    markSourceAnsweredReviewed: z.boolean().optional(),
    deduplicate: z.boolean().optional(),
    overwriteDuplicate: z.boolean().optional(),
    pdfVisionMode: z.boolean().optional(),
    localOcrFallback: z.boolean().optional(),
    jsonAiEnrich: z.boolean().optional(),
    concurrency: z.number().int().min(1).max(3).optional(),
    batchTag: z.string().max(20).optional(),
  })
  .optional();

const scanReqSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('local_dir'),
    rootPath: z.string().min(1).max(2000),
    skipPreviouslyImported: z.boolean().optional().default(true),
    config: configPatchSchema,
  }),
  z.object({
    mode: z.literal('browser_upload'),
    folderName: z.string().min(1).max(200),
    skipPreviouslyImported: z.boolean().optional().default(true),
    config: configPatchSchema,
    files: z
      .array(
        z.object({
          relPath: z.string().min(1).max(600),
          fileHash: z.string().max(128).default(''),
          fileSize: z.number().int().nonnegative().default(0),
          mtimeMs: z.number().nonnegative().default(0),
        }),
      )
      .max(2000),
  }),
]);

const patchJobSchema = z.object({
  config: configPatchSchema,
  selectedItemIds: z.array(z.string().max(120)).max(2500).optional(),
});

const retryReqSchema = z.object({
  itemIds: z.array(z.string().max(120)).max(2500).optional(),
  autoStart: z.boolean().optional().default(true),
});

const cancelReqSchema = z.object({
  rollback: z.boolean().optional().default(false),
});

const uploadItemSchema = z.object({
  itemId: z.string().min(1).max(120),
  contentBase64: z.string().min(1),
  auxAssets: z.record(z.string(), z.string()).optional(),
});

function isLoopback(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === 'localhost';
}

export function registerBankFolderImport(
  app: FastifyInstance,
  repo: Repo,
  opts?: {
    extractor?: BankAiExtractor;
    skipModelCheck?: boolean;
    visionCapabilityFn?: () => VisionCapability;
    localAnalyzer?: LocalPageAnalyzer;
    hasDesktopToken?: boolean;
    cloudMode?: boolean;
  },
): BankFolderImportManager {
  const hasDesktopToken = Boolean(opts?.hasDesktopToken);
  const cloudMode = Boolean(opts?.cloudMode);
  const visionCap = opts?.visionCapabilityFn ?? (() => describeVisionCapability());
  const manager = new BankFolderImportManager(repo, {
    extractor: opts?.extractor,
    visionCapabilityFn: opts?.visionCapabilityFn,
    localAnalyzer: opts?.localAnalyzer,
  });

  app.get('/api/bank/import-jobs', async (req) => {
    identify(req);
    const jobs = repo.listBankImportJobs(20);
    const runningIds = jobs.filter((j) => manager.isRunning(j.id)).map((j) => j.id);
    return { jobs, runningIds, visionCapability: visionCap() };
  });

  app.post('/api/bank/import-jobs/scan', async (req) => {
    identify(req);
    const body = parseBody(scanReqSchema, req.body);

    if (body.mode === 'local_dir') {
      if (cloudMode) {
        throw new ApiError(
          'FORBIDDEN',
          '云端部署不支持扫描服务器本地目录，请使用「选择文件夹上传」模式。',
          403,
        );
      }
      if (!hasDesktopToken && !isLoopback(req.ip)) {
        throw new ApiError(
          'FORBIDDEN',
          '仅允许本机或桌面端扫描服务器本地文件夹；远程访问请使用「选择文件夹上传」模式。',
          403,
        );
      }
      let scanned;
      try {
        scanned = scanLocalFolder(body.rootPath);
      } catch (e) {
        throw new ApiError('BAD_REQUEST', e instanceof Error ? e.message : '无法读取该文件夹。', 400);
      }
      const prev = repo.findCompletedImportFileHashes(scanned.folderFingerprint);
      const cfg = buildDefaultImportConfig(body.config, scanned.folderName);
      const jobId = uid('bjob_');
      const items = scanned.files.map((f) => {
        const alreadyImported = Boolean(
          f.fileHash && (prev.byRelPath.get(f.relPath) === f.fileHash || prev.hashes.has(f.fileHash)),
        );
        const skip = body.skipPreviouslyImported && alreadyImported;
        return {
          id: uid('bit_'),
          relPath: f.relPath,
          fileHash: f.fileHash,
          fileType: f.fileType,
          fileSize: f.fileSize,
          mtimeMs: f.mtimeMs,
          selected: !skip,
          status: (skip ? 'skipped' : 'pending') as BankImportItemStatus,
          inferredMeta: { ...f.inferredMeta, alreadyImported },
        };
      });
      const job = repo.createBankImportJob(
        {
          id: jobId,
          sourceMode: 'local_dir',
          rootPath: scanned.rootPath,
          folderName: scanned.folderName,
          folderFingerprint: scanned.folderFingerprint,
          status: 'ready',
          config: cfg,
        },
        items,
      );
      return {
        job,
        items: repo.listBankImportItems(job.id),
        visionCapability: visionCap(),
        scanMeta: {
          ignoredCount: scanned.ignoredCount,
          embeddedImageCount: scanned.embeddedImageCount,
          truncated: scanned.truncated,
          previouslyImportedCount: items.filter((i) => i.inferredMeta.alreadyImported).length,
        },
      };
    }

    // browser_upload 模式：按相对路径分类 & 按历史内容哈希自动标记跳过
    const folderName = body.folderName.trim() || '题库文件夹';
    const fp = computeFolderFingerprint(folderName, 'browser_upload');
    const prev = repo.findCompletedImportFileHashes(fp);
    const cfg = buildDefaultImportConfig(body.config, folderName);
    const jobId = uid('bjob_');

    let ignoredCount = 0;
    const seenPaths = new Set<string>();
    const items: Parameters<Repo['createBankImportJob']>[1] = [];
    for (const f of body.files) {
      const relPath = normalizeRelPath(f.relPath);
      if (!relPath || seenPaths.has(relPath)) continue;
      const ft = classifyBankImportFile(relPath);
      if (!ft) {
        ignoredCount++;
        continue;
      }
      seenPaths.add(relPath);
      const alreadyImported = Boolean(
        f.fileHash && (prev.byRelPath.get(relPath) === f.fileHash || prev.hashes.has(f.fileHash)),
      );
      const skip = body.skipPreviouslyImported && alreadyImported;
      items.push({
        id: uid('bit_'),
        relPath,
        fileHash: f.fileHash,
        fileType: ft,
        fileSize: f.fileSize,
        mtimeMs: f.mtimeMs,
        selected: !skip,
        status: (skip ? 'skipped' : 'pending') as BankImportItemStatus,
        inferredMeta: { ...inferMetaFromRelPath(relPath, folderName), alreadyImported },
      });
    }

    const job = repo.createBankImportJob(
      {
        id: jobId,
        sourceMode: 'browser_upload',
        rootPath: '',
        folderName,
        folderFingerprint: fp,
        status: 'ready',
        config: cfg,
      },
      items,
    );
    return {
      job,
      items: repo.listBankImportItems(job.id),
      visionCapability: visionCap(),
      scanMeta: {
        ignoredCount,
        embeddedImageCount: 0,
        truncated: false,
        previouslyImportedCount: items.filter((i) => i.inferredMeta.alreadyImported).length,
      },
    };
  });

  app.get<{ Params: { jobId: string } }>('/api/bank/import-jobs/:jobId', async (req) => {
    identify(req);
    const job = repo.getBankImportJob(req.params.jobId);
    if (!job) throw new ApiError('NOT_FOUND', '找不到该导入任务。', 404);
    const items = repo.listBankImportItems(job.id);
    return { job, items, running: manager.isRunning(job.id), visionCapability: visionCap() };
  });

  app.patch<{ Params: { jobId: string } }>('/api/bank/import-jobs/:jobId', async (req) => {
    identify(req);
    const job = repo.getBankImportJob(req.params.jobId);
    if (!job) throw new ApiError('NOT_FOUND', '找不到该导入任务。', 404);
    if (manager.isRunning(job.id)) {
      throw new ApiError('BAD_REQUEST', '请先暂停任务再修改配置或文件选择。', 409);
    }
    const body = parseBody(patchJobSchema, req.body);
    if (body.config) {
      const merged = buildDefaultImportConfig({ ...job.config, ...body.config }, job.folderName);
      repo.updateBankImportJob(job.id, { config: merged });
    }
    if (body.selectedItemIds) {
      repo.setBankImportItemsSelection(job.id, body.selectedItemIds);
    }
    return {
      job: repo.getBankImportJob(job.id)!,
      items: repo.listBankImportItems(job.id),
    };
  });

  app.post<{ Params: { jobId: string } }>('/api/bank/import-jobs/:jobId/start', async (req) => {
    const identity = identify(req);
    const job = repo.getBankImportJob(req.params.jobId);
    if (!job) throw new ApiError('NOT_FOUND', '找不到该导入任务。', 404);

    if (!opts?.skipModelCheck) {
      const pending = repo.listBankImportItems(job.id).filter((i) => i.selected && i.status === 'pending');
      const visionItems = pending.filter((i) => i.fileType === 'image' || (i.fileType === 'pdf' && job.config.pdfVisionMode));
      const needsTextAi = pending.some(
        (i) => i.fileType === 'markdown' || i.fileType === 'text' || i.fileType === 'docx' || i.fileType === 'pdf' || (i.fileType === 'json' && job.config.jsonAiEnrich),
      );
      if (visionItems.length > 0) {
        if (job.config.localOcrFallback) {
          ensureModelConfigured('fast');
        } else {
          ensureModelConfigured('vision');
          const cap = visionCap();
          // 若所有待处理文件都需要识图且当前识图槽位为纯文本模型（如 DeepSeek），提前给出明确指引而非空跑失败
          if (visionItems.length === pending.length && cap.configured && !cap.supportsVision) {
            throw new ApiError('VISION_NOT_SUPPORTED', cap.reason, 400);
          }
        }
      } else if (needsTextAi) {
        ensureModelConfigured('fast');
      }
    }

    const started = manager.startLocalJob(job.id, identity);
    return { job: started, running: manager.isRunning(job.id) };
  });

  app.post<{ Params: { jobId: string } }>('/api/bank/import-jobs/:jobId/pause', async (req) => {
    identify(req);
    const paused = await manager.pauseJob(req.params.jobId);
    return { job: paused, running: false };
  });

  app.post<{ Params: { jobId: string } }>('/api/bank/import-jobs/:jobId/cancel', async (req) => {
    identify(req);
    const body = parseBody(cancelReqSchema, req.body ?? {});
    const res = await manager.cancelJob(req.params.jobId, { rollback: body.rollback });
    return { ...res, running: false };
  });

  app.post<{ Params: { jobId: string } }>('/api/bank/import-jobs/:jobId/retry-failed', async (req) => {
    const identity = identify(req);
    const job = repo.getBankImportJob(req.params.jobId);
    if (!job) throw new ApiError('NOT_FOUND', '找不到该导入任务。', 404);
    const body = parseBody(retryReqSchema, req.body ?? {});
    const resetCount = repo.resetFailedImportItems(job.id, body.itemIds);
    let updated = repo.getBankImportJob(job.id)!;
    if (resetCount > 0 && body.autoStart && updated.sourceMode === 'local_dir') {
      updated = manager.startLocalJob(job.id, identity);
    }
    return {
      resetCount,
      job: updated,
      items: repo.listBankImportItems(job.id),
      running: manager.isRunning(job.id),
    };
  });

  app.post<{ Params: { jobId: string } }>(
    '/api/bank/import-jobs/:jobId/upload-item',
    { bodyLimit: 65_000_000 },
    async (req) => {
      const identity = identify(req);
      const body = parseBody(uploadItemSchema, req.body);
      const item = repo.getBankImportItem(body.itemId);
      if (!item || item.jobId !== req.params.jobId) throw new ApiError('NOT_FOUND', '导入文件项不存在。', 404);

      if (!opts?.skipModelCheck) {
        const job = repo.getBankImportJob(req.params.jobId);
        if (item.fileType === 'image' || (item.fileType === 'pdf' && job?.config.pdfVisionMode)) {
          ensureModelConfigured(job?.config.localOcrFallback ? 'fast' : 'vision');
        } else if (item.fileType !== 'json') {
          ensureModelConfigured('fast');
        }
      }

      const buf = new Uint8Array(Buffer.from(body.contentBase64, 'base64'));
      let auxAssets: Map<string, Uint8Array> | undefined;
      if (body.auxAssets) {
        auxAssets = new Map();
        for (const [k, v] of Object.entries(body.auxAssets)) {
          auxAssets.set(k, new Uint8Array(Buffer.from(v, 'base64')));
        }
      }
      const updatedItem = await manager.processUploadedItem({
        jobId: req.params.jobId,
        itemId: body.itemId,
        buffer: buf,
        auxAssets,
        identity,
      });
      return {
        item: updatedItem,
        job: repo.getBankImportJob(req.params.jobId)!,
      };
    },
  );

  app.get<{ Params: { jobId: string }; Querystring: { relPath?: string } }>(
    '/api/bank/import-jobs/:jobId/questions',
    async (req) => {
      identify(req);
      const job = repo.getBankImportJob(req.params.jobId);
      if (!job) throw new ApiError('NOT_FOUND', '找不到该导入任务。', 404);
      const items = repo.listBatchQuestions(job.id, req.query.relPath || undefined, 200);
      return { items };
    },
  );

  app.post<{ Params: { jobId: string } }>('/api/bank/import-jobs/:jobId/rollback', async (req) => {
    identify(req);
    const job = repo.getBankImportJob(req.params.jobId);
    if (!job) throw new ApiError('NOT_FOUND', '找不到该导入任务。', 404);
    await manager.pauseJob(job.id);
    const res = repo.rollbackBankImportJob(job.id);
    return {
      ...res,
      job: repo.getBankImportJob(job.id)!,
      items: repo.listBankImportItems(job.id),
    };
  });

  app.delete<{ Params: { jobId: string } }>('/api/bank/import-jobs/:jobId', async (req) => {
    identify(req);
    const job = repo.getBankImportJob(req.params.jobId);
    if (!job) throw new ApiError('NOT_FOUND', '找不到该导入任务。', 404);
    await manager.pauseJob(job.id);
    return { deleted: repo.deleteBankImportJob(job.id) };
  });

  app.get<{ Params: { jobId: string } }>('/api/bank/import-jobs/:jobId/events', async (req, reply) => {
    const setup = prepareBankImportEventsSse(req, req.params.jobId, repo, manager);
    attachFastifySse(reply, setup);
  });

  return manager;
}

export function prepareBankImportEventsSse(
  req: { headers: Record<string, string | string[] | undefined> },
  jobId: string,
  repo: Repo,
  manager: BankFolderImportManager,
): SseSetup {
  identify(req);
  const job = repo.getBankImportJob(jobId);
  if (!job) throw new ApiError('NOT_FOUND', '找不到该导入任务。', 404);

  return (writer) => {
    const writeEv = (event: string, data: unknown) => {
      writer.writeRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    writeEv('snapshot', {
      job,
      items: repo.listBankImportItems(job.id),
      running: manager.isRunning(job.id),
    });

    const unsub = manager.subscribe(job.id, writeEv);
    const ping = setInterval(() => {
      writer.writeRaw(': ping\n\n');
    }, 20_000);

    writer.onClose(() => {
      clearInterval(ping);
      unsub();
    });
  };
}
