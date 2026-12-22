// 数据接口 /api/data/*：板书、试卷、图片资源、快照、元数据、历史版本、浏览器数据导入。存储见 storage/repo.ts。
// 配置了体验码（WEDUBOARD_ACCESS_CODES）时，数据接口同样要求 X-Access-Code；未配置（本机开发）时不校验。
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { backupLimit, exportDataAsync, importDataAsync } from '../storage/backup.js';
import type { AssetBlobStore } from '../storage/dbInterface.js';
import { config } from '../config.js';
import { ApiError } from '../errors.js';
import { authRequired, identify } from '../auth.js';
import { ASSET_ID_RE, ID_RE, Repo, RepoError } from '../storage/repo.js';
import { KG_RELATIONS } from '../shared/knowledgeGraph.js';
import { isKnowledgeGraphWeaving } from '../knowledgeGraph.js';
import { parseBody } from './common.js';

function guard(req: FastifyRequest) {
  try {
    identify(req);
  } catch (e) {
    if (e instanceof ApiError) throw new ApiError(e.code, e.code === 'ACCESS_CODE_INVALID' ? '体验码无效，无法读取或保存板书。' : '请输入体验码后再读取或保存板书。', 401);
    throw e;
  }
}

const idParam = (v: unknown) => {
  const s = String(v ?? '');
  if (!ID_RE.test(s)) throw new ApiError('BAD_REQUEST', 'id 无效。', 400);
  return s;
};

function wrap<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RepoError) throw new ApiError(e.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'BAD_REQUEST', e.message, e.code === 'NOT_FOUND' ? 404 : 400);
    if (e instanceof ApiError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    // SQLITE_FULL / 磁盘只读等：明确告诉客户端是存储问题（客户端会保留待同步队列，不丢数据）
    throw new ApiError('STORAGE_ERROR', `服务器数据库写入失败：${msg}`, 507);
  }
}

const PutDoc = z.object({
  doc: z.record(z.string(), z.unknown()),
  baseRevision: z.number().int().nonnegative().nullable().optional(),
  onConflict: z.enum(['reject', 'keep-both']).optional(),
});
const MetaBody = z.object({ value: z.unknown() });
const SnapBody = z.object({ data: z.string().max(20_000_000) });
const ExistsBody = z.object({ ids: z.array(z.string().max(100)).max(5000) });
const BankBulkBody = z.object({ items: z.array(z.unknown()).max(2000) });
const BankUsageBody = z.object({ ids: z.array(z.string().max(120)).max(200) });
const KP_SOURCE = z.enum(['manual', 'ai_generate', 'ai_recognize', 'ai_infer', 'bank', 'board', 'catalog']);
const KpUpsertBody = z.object({
  points: z.array(z.string().max(60)).min(1).max(200),
  subject: z.string().max(20).optional(),
  grade: z.string().max(20).optional(),
  source: KP_SOURCE.optional(),
  note: z.string().max(200).optional(),
  boardId: z.string().max(120).optional(),
  addToGlobal: z.boolean().optional(),
  addToBoard: z.boolean().optional(),
});
const KpPatchBody = z.object({
  point: z.string().min(1).max(30).optional(),
  subject: z.string().max(20).optional(),
  grade: z.string().max(20).optional(),
  note: z.string().max(200).optional(),
  pinned: z.boolean().optional(),
});
const KpBulkDelBody = z.object({ ids: z.array(z.string().max(120)).min(1).max(500) });
const BoardKpPatchBody = z.object({
  oldPoint: z.string().min(1).max(30),
  point: z.string().min(1).max(30).optional(),
  grade: z.string().max(20).optional(),
});
const BoardKpDelBody = z.object({ points: z.array(z.string().min(1).max(30)).min(1).max(200) });
const KgRelationEnum = z.enum(KG_RELATIONS);
const KgNodePatchBody = z.object({
  cluster: z.string().max(24).optional(),
  x: z.number().finite().nullable().optional(),
  y: z.number().finite().nullable().optional(),
  pinnedPos: z.boolean().optional(),
  status: z.enum(['pending', 'linked']).optional(),
});
const KgPositionsBody = z.object({
  items: z
    .array(
      z.object({
        id: z.string().max(120),
        x: z.number().finite(),
        y: z.number().finite(),
        pinnedPos: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(500),
});
const KgEdgeUpsertBody = z.object({
  fromId: z.string().min(1).max(120),
  toId: z.string().min(1).max(120),
  relation: KgRelationEnum,
  label: z.string().max(20).optional(),
  weight: z.number().finite().min(0.2).max(2).optional(),
});
const KgEdgePatchBody = z.object({
  relation: KgRelationEnum.optional(),
  label: z.string().max(20).optional(),
  weight: z.number().finite().min(0.2).max(2).optional(),
  reverse: z.boolean().optional(),
});
const KgLayoutBody = z.object({
  subject: z.string().max(20).optional(),
  respectPinned: z.boolean().optional(),
});
const BankPickBody = z.object({
  origin: z.enum(['own', 'ai']).optional(),
  subject: z.string().max(20).optional(),
  grade: z.string().max(20).optional(),
  points: z.array(z.string().max(40)).max(12).optional(),
  types: z.array(z.string().max(20)).min(1).max(10),
  typeMix: z.record(z.string().max(20), z.number().int().min(1).max(20)).optional(),
  difficulty: z.string().max(20).optional(),
  count: z.number().int().min(1).max(20),
  reviewedOnly: z.boolean().optional(),
  excludeIds: z.array(z.string().max(120)).max(200).optional(),
});
const ImportBody = z.object({
  importId: z.string().max(120),
  device: z.string().max(200).optional(),
  boards: z.array(z.unknown()).max(10_000).optional(),
  papers: z.array(z.unknown()).max(10_000).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
  snapshots: z.array(z.object({ hash: z.string(), data: z.string() })).max(20_000).optional(),
});

export interface DataRouteOptions {
  assetBlobStore?: AssetBlobStore;
  allowRemoteBackup?: boolean;
  backupMaxBytes?: number;
}

export function registerData(app: FastifyInstance, repo: Repo, opts: DataRouteOptions = {}) {
  const assetBlobStore = opts.assetBlobStore;
  const allowRemoteBackup = Boolean(opts.allowRemoteBackup ?? config.allowRemoteBackup);
  const effectiveBackupLimit = Math.min(backupLimit, opts.backupMaxBytes ?? config.backupMaxBytes);

  void app.register(
    async (f) => {
      // 图片资源以二进制上传
      f.addContentTypeParser(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/octet-stream'], { parseAs: 'buffer', bodyLimit: config.maxAssetBytes }, (_req, body, done) =>
        done(null, body),
      );
      f.addHook('preHandler', async (req) => guard(req));

      const localBackup = async (req: FastifyRequest) => {
        if (allowRemoteBackup || authRequired()) return;
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip)) {
          throw new ApiError('FORBIDDEN', '请在运行应用的电脑上操作备份。', 403);
        }
      };
      f.get('/backup', { onRequest: localBackup }, async (_, reply) =>
        reply
          .type('application/json')
          .header('Content-Disposition', 'attachment; filename="weduboard.backup.json"')
          .send(await exportDataAsync(repo, assetBlobStore, effectiveBackupLimit)),
      );
      f.post('/backup', { onRequest: localBackup, bodyLimit: effectiveBackupLimit }, async (req) => {
        if (req.headers['x-confirm'] !== 'merge-backup') throw new ApiError('BAD_REQUEST', '请先确认导入。', 400);
        return await importDataAsync(repo, req.body, assetBlobStore);
      });

      f.get('/status', async () => ({ ...repo.stats(), file: config.dbPath === ':memory:' ? ':memory:' : config.dbPath, imports: repo.listImports().slice(0, 20) }));

      // ---- 板书 ----
      f.get('/boards', async () => ({ boards: repo.listBoards() }));
      f.get('/boards/full', async () => ({ boards: repo.allBoards() }));
      // 跨板书的知识点（建议、组卷筛选用）
      f.get('/knowledge', async () => ({ points: repo.listKnowledge() }));
      f.get('/boards/:id', async (req) => {
        const r = repo.getBoard(idParam((req.params as { id: string }).id));
        if (!r) throw new ApiError('NOT_FOUND', '找不到该板书。', 404);
        return r;
      });
      f.put('/boards/:id', { bodyLimit: config.maxDocBytes }, async (req, reply) => {
        const id = idParam((req.params as { id: string }).id);
        const b = parseBody(PutDoc, req.body);
        if (b.doc.id !== id) throw new ApiError('BAD_REQUEST', '板书 id 与路径不一致。', 400);
        const r = wrap(() => repo.putBoard(b.doc, { baseRevision: b.baseRevision, onConflict: b.onConflict }));
        if (!r.ok) return reply.status(409).send(new ApiError('CONFLICT', '这块板书在别处被修改过。', 409, r.conflict).toBody());
        return r;
      });
      f.delete('/boards/:id', async (req) => ({ deleted: wrap(() => repo.deleteBoard(idParam((req.params as { id: string }).id))) }));
      f.get('/boards/:id/history', async (req) => ({ history: repo.boardHistory(idParam((req.params as { id: string }).id)) }));
      f.get('/boards/:id/history/:hid', async (req) => {
        const p = req.params as { id: string; hid: string };
        const b = repo.historyEntry(idParam(p.id), Number(p.hid));
        if (!b) throw new ApiError('NOT_FOUND', '找不到该历史版本。', 404);
        return { board: b };
      });

      // ---- 试卷 ----
      f.get('/papers', async () => ({ papers: repo.listPapers() }));
      f.get('/papers/:id', async (req) => {
        const r = repo.getPaper(idParam((req.params as { id: string }).id));
        if (!r) throw new ApiError('NOT_FOUND', '找不到该试卷。', 404);
        return r;
      });
      f.put('/papers/:id', { bodyLimit: config.maxDocBytes }, async (req, reply) => {
        const id = idParam((req.params as { id: string }).id);
        const b = parseBody(PutDoc, req.body);
        if (b.doc.id !== id) throw new ApiError('BAD_REQUEST', '试卷 id 与路径不一致。', 400);
        const r = wrap(() => repo.putPaper(b.doc, { baseRevision: b.baseRevision, onConflict: b.onConflict }));
        if (!r.ok) return reply.status(409).send(new ApiError('CONFLICT', '这份试卷在别处被修改过。', 409, r.conflict).toBody());
        return r;
      });
      f.delete('/papers/:id', async (req) => ({ deleted: wrap(() => repo.deletePaper(idParam((req.params as { id: string }).id))) }));

      // ---- 题库 ----
      f.get('/bank', async (req) => {
        const q = req.query as Record<string, string | undefined>;
        return repo.listBank({
          origin: q.origin === 'own' || q.origin === 'ai' ? q.origin : undefined,
          subject: q.subject || undefined,
          grade: q.grade || undefined,
          type: q.type || undefined,
          difficulty: q.difficulty || undefined,
          kp: q.kp || undefined,
          tag: q.tag || undefined,
          batchId: q.batchId || undefined,
          reviewedOnly: q.reviewedOnly === '1' || q.reviewedOnly === 'true',
          unreviewedOnly: q.unreviewedOnly === '1' || q.unreviewedOnly === 'true',
          q: q.q || undefined,
          limit: q.limit ? Number(q.limit) : undefined,
          offset: q.offset ? Number(q.offset) : undefined,
        });
      });
      f.get('/bank/assets', async () => ({ ids: repo.bankAssetIds() }));
      f.get('/bank/match', async (req) => {
        const q = req.query as Record<string, string | undefined>;
        const points = q.points ? q.points.split(',').map((s) => s.trim()).filter(Boolean) : [];
        return {
          items: repo.findBankReferences({
            subject: q.subject || undefined,
            grade: q.grade || undefined,
            points,
            type: q.type || undefined,
            difficulty: q.difficulty || undefined,
            limit: q.limit ? Number(q.limit) : 3,
          }),
        };
      });
      f.post('/bank/pick', async (req) => {
        const b = parseBody(BankPickBody, req.body);
        return repo.pickBankForPlan(b);
      });
      f.post('/bank/bulk', { bodyLimit: config.maxDocBytes }, async (req) => {
        const b = parseBody(BankBulkBody, req.body);
        return wrap(() => repo.bulkPutBankQuestions(b.items));
      });
      f.post('/bank/usage', async (req) => {
        const b = parseBody(BankUsageBody, req.body);
        wrap(() => repo.bumpBankUsage(b.ids));
        return { ok: true };
      });
      f.get('/bank/:id', async (req) => {
        const r = repo.getBankQuestion(idParam((req.params as { id: string }).id));
        if (!r) throw new ApiError('NOT_FOUND', '找不到该题库题目。', 404);
        return { item: r };
      });
      f.put('/bank/:id', { bodyLimit: config.maxDocBytes }, async (req) => {
        const id = idParam((req.params as { id: string }).id);
        const raw = req.body as Record<string, unknown>;
        if (!raw || typeof raw !== 'object' || raw.id !== id) throw new ApiError('BAD_REQUEST', '题目 id 与路径不一致。', 400);
        return wrap(() => repo.putBankQuestion(raw));
      });
      f.delete('/bank/:id', async (req) => ({ deleted: wrap(() => repo.deleteBankQuestion(idParam((req.params as { id: string }).id))) }));

      // ---- 独立知识点库（全局知识点库 + 单白板知识点库） ----
      f.get('/knowledge-library', async (req) => {
        const q = req.query as Record<string, string | undefined>;
        if (q.scope === 'board') {
          const boardId = idParam(q.boardId ?? '');
          return repo.listBoardKnowledge(boardId, { source: q.source || undefined, q: q.q || undefined });
        }
        return repo.listGlobalKnowledge({
          subject: q.subject || undefined,
          source: q.source || undefined,
          q: q.q || undefined,
          limit: q.limit ? Number(q.limit) : undefined,
        });
      });
      f.post('/knowledge-library/upsert', async (req) => {
        const body = parseBody(KpUpsertBody, req.body);
        return wrap(() => repo.upsertKnowledgePoints(body));
      });
      f.post('/knowledge-library/bulk-delete', async (req) => {
        const body = parseBody(KpBulkDelBody, req.body);
        return { deleted: wrap(() => repo.bulkDeleteGlobalKnowledge(body.ids)) };
      });
      f.patch('/knowledge-library/board/:boardId', async (req) => {
        const boardId = idParam((req.params as { boardId: string }).boardId);
        const body = parseBody(BoardKpPatchBody, req.body);
        return { ok: wrap(() => repo.updateBoardKnowledge(boardId, body.oldPoint, { point: body.point, grade: body.grade })) };
      });
      f.post('/knowledge-library/board/:boardId/delete', async (req) => {
        const boardId = idParam((req.params as { boardId: string }).boardId);
        const body = parseBody(BoardKpDelBody, req.body);
        return { deleted: wrap(() => repo.deleteBoardKnowledge(boardId, body.points)) };
      });
      f.patch('/knowledge-library/:id', async (req) => {
        const id = idParam((req.params as { id: string }).id);
        const body = parseBody(KpPatchBody, req.body);
        const updated = wrap(() => repo.updateGlobalKnowledge(id, body));
        if (!updated) throw new ApiError('NOT_FOUND', '找不到该知识点。', 404);
        return { item: updated };
      });
      f.delete('/knowledge-library/:id', async (req) => ({
        deleted: wrap(() => repo.deleteGlobalKnowledge(idParam((req.params as { id: string }).id))),
      }));

      // ---- 知识图谱（节点位置/专题、手动关系边、一键排版） ----
      f.get('/knowledge-graph', async (req) => {
        const q = req.query as Record<string, string | undefined>;
        return wrap(() =>
          repo.getKnowledgeGraph(q.subject || undefined, {
            weaving: isKnowledgeGraphWeaving(repo, q.subject || undefined),
          }),
        );
      });
      f.patch('/knowledge-graph/nodes/:id', async (req) => {
        const id = idParam((req.params as { id: string }).id);
        const body = parseBody(KgNodePatchBody, req.body);
        const node = wrap(() => repo.updateGraphNode(id, body));
        if (!node) throw new ApiError('NOT_FOUND', '找不到该知识图谱节点。', 404);
        return { node };
      });
      f.post('/knowledge-graph/positions', async (req) => {
        const body = parseBody(KgPositionsBody, req.body);
        return { updated: wrap(() => repo.batchUpdateGraphPositions(body.items)) };
      });
      f.post('/knowledge-graph/edges', async (req) => {
        const body = parseBody(KgEdgeUpsertBody, req.body);
        const edge = wrap(() => repo.upsertGraphEdge({ ...body, origin: 'manual' }));
        return { edge };
      });
      f.patch('/knowledge-graph/edges/:id', async (req) => {
        const id = idParam((req.params as { id: string }).id);
        const body = parseBody(KgEdgePatchBody, req.body);
        const edge = wrap(() => repo.updateGraphEdge(id, body));
        if (!edge) throw new ApiError('NOT_FOUND', '找不到该图谱关系边。', 404);
        return { edge };
      });
      f.delete('/knowledge-graph/edges/:id', async (req) => ({
        deleted: wrap(() => repo.deleteGraphEdge(idParam((req.params as { id: string }).id))),
      }));
      f.post('/knowledge-graph/layout', async (req) => {
        const body = parseBody(KgLayoutBody, req.body ?? {});
        return wrap(() => repo.autoLayoutKnowledgeGraph(body.subject, Boolean(body.respectPinned)));
      });

      // ---- 元数据 / 快照 ----
      f.get('/meta/:key', async (req) => ({ value: repo.getMeta(idParam((req.params as { key: string }).key)) ?? null }));
      f.put('/meta/:key', async (req) => {
        const key = idParam((req.params as { key: string }).key);
        wrap(() => repo.setMeta(key, parseBody(MetaBody, req.body).value ?? undefined));
        return { ok: true };
      });
      f.get('/snapshots/:hash', async (req) => {
        const d = repo.getSnapshot(idParam((req.params as { hash: string }).hash));
        if (d == null) throw new ApiError('NOT_FOUND', '找不到该快照。', 404);
        return { data: d };
      });
      f.put('/snapshots/:hash', { bodyLimit: 30_000_000 }, async (req) => {
        wrap(() => repo.putSnapshot(idParam((req.params as { hash: string }).hash), parseBody(SnapBody, req.body).data));
        return { ok: true };
      });

      // ---- 图片资源（BLOB / 可选 R2 对象存储）----
      f.get('/assets', async () => ({ ids: repo.listAssetIds() }));
      f.post('/assets/exists', async (req) => ({ ids: [...repo.hasAssets(parseBody(ExistsBody, req.body).ids)] }));
      f.get('/assets/:id', async (req, reply) => {
        const id = String((req.params as { id: string }).id);
        if (!ASSET_ID_RE.test(id)) throw new ApiError('BAD_REQUEST', '资源 id 无效。', 400);
        const a = repo.getAsset(id);
        if (!a) throw new ApiError('NOT_FOUND', '找不到该图片。', 404);
        let bin: Uint8Array | null = a.data.byteLength > 0 ? a.data : null;
        if (!bin && assetBlobStore) {
          bin = await assetBlobStore.get(id);
        }
        if (!bin) throw new ApiError('NOT_FOUND', '找不到该图片内容。', 404);
        reply.header('Content-Type', a.mime);
        reply.header('X-Asset-Width', String(a.width));
        reply.header('X-Asset-Height', String(a.height));
        reply.header('X-Asset-Created', String(a.createdAt));
        // 资源内容按 id 不可变：允许浏览器私有缓存
        reply.header('Cache-Control', 'private, max-age=31536000, immutable');
        return reply.send(Buffer.from(bin.buffer, bin.byteOffset, bin.byteLength));
      });
      f.put('/assets/:id', async (req) => {
        const id = String((req.params as { id: string }).id);
        const q = req.query as { w?: string; h?: string; createdAt?: string };
        const body = req.body;
        if (!(body instanceof Uint8Array) || !body.byteLength) throw new ApiError('BAD_REQUEST', '图片内容为空。', 400);
        const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim();
        const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
        if (assetBlobStore) {
          if (!ASSET_ID_RE.test(id)) throw new ApiError('BAD_REQUEST', '资源 id 无效。', 400);
          if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)) throw new ApiError('BAD_REQUEST', '只接受位图资源。', 400);
          if (repo.hasAssets([id]).has(id)) return { result: 'exists' as const };
          await assetBlobStore.put(id, bytes, mime);
          const r = wrap(() =>
            repo.putAsset({
              id,
              mime,
              width: Number(q.w) || 0,
              height: Number(q.h) || 0,
              data: new Uint8Array(0),
              bytes: bytes.byteLength,
              createdAt: Number(q.createdAt) || undefined,
            }),
          );
          return { result: r };
        }
        const r = wrap(() => repo.putAsset({ id, mime, width: Number(q.w) || 0, height: Number(q.h) || 0, data: bytes, createdAt: Number(q.createdAt) || undefined }));
        return { result: r };
      });
      f.delete('/assets/:id', async (req) => {
        const id = String((req.params as { id: string }).id);
        const deleted = wrap(() => repo.deleteAsset(id));
        if (deleted && assetBlobStore) {
          await assetBlobStore.delete(id);
        }
        return { deleted };
      });

      // ---- 导入 / 清空 ----
      f.post('/import', { bodyLimit: 500_000_000 }, async (req) => wrap(() => repo.importBundle(parseBody(ImportBody, req.body))));
      f.delete('/all', async (req) => {
        if ((req.headers['x-confirm'] ?? '') !== 'clear-all') throw new ApiError('BAD_REQUEST', '缺少确认。', 400);
        wrap(() => repo.clearAll());
        if (assetBlobStore) await assetBlobStore.deleteAll();
        return { ok: true };
      });
    },
    { prefix: '/api/data' },
  );
}
