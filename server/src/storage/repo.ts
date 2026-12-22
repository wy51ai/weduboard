// 数据仓库层：所有读写都经这里（同步 API，node:sqlite）。路由层只做 HTTP 与校验。
// - 板书 / 试卷整份 JSON 存一行，附带 revision（乐观锁）与列表用的摘要列；
// - 冲突（客户端的 baseRevision 落后）：默认拒绝（409）；onConflict='keep-both' 时在同一事务里
//   先把服务器上的现有版本另存为「冲突保留」副本，再写入客户端版本——任何一方都不丢；
// - 板书历史：保存时若距上次历史超过 historyMinGapMs，把被覆盖的旧版本写入 board_history（每块保留最近 historyKeep 份）；
// - 资源（插图 / 题图）以 BLOB 存在 assets 表，与引用它们的板书在同一个文件里，备份只需复制一个 .sqlite 文件；
// - 浏览器数据导入：整批在一个事务里合并（同 id 取 updatedAt 较新的一方），同一 importId 重放不重复计入。
import { inferBoardSubject, subjectOf } from '../shared/subjects.js';
import { cleanKnowledgePoint, normalizeKnowledgePoints } from '../shared/knowledge.js';
import {
  KG_RELATIONS,
  KG_RELATION_META,
  computeKnowledgeGraphLayout,
  placeIncrementalNode,
  type KgEdgeOrigin,
  type KgNodeStatus,
  type KgRelation,
  type KnowledgeGraphEdge,
  type KnowledgeGraphNode,
  type KnowledgeGraphSnapshot,
} from '../shared/knowledgeGraph.js';
import { resolveTypePlan, type MixType } from '../shared/typeMix.js';
import { randomBytes } from 'node:crypto';
import type { SqliteDatabase } from './dbInterface.js';
import { SCHEMA_VERSION, computeBankContentHash, knowledgeRows, schemaVersion } from './migrations.js';

export interface BoardSummary {
  id: string;
  title: string;
  updatedAt: number;
  elementCount: number;
  cardCount: number;
  revision: number;
  /** 学科 id（math / physics / chemistry） */
  subject: string;
}

export interface PaperSummary {
  id: string;
  title: string;
  updatedAt: number;
  itemCount: number;
  revision: number;
}

export type BankOrigin = 'own' | 'ai';

export type KnowledgeLibrarySource = 'manual' | 'ai_generate' | 'ai_recognize' | 'ai_infer' | 'bank' | 'board' | 'catalog';

export interface GlobalKnowledgeRecord {
  id: string;
  point: string;
  subject: string;
  grade: string;
  source: KnowledgeLibrarySource;
  note: string;
  pinned: boolean;
  usageCount: number;
  cardCount: number;
  bankCount: number;
  boardCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface BoardKnowledgeRecord {
  boardId: string;
  point: string;
  subject: string;
  grade: string;
  source: KnowledgeLibrarySource | 'card';
  cardCount: number;
  inGlobal: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BankQuestionRecord {
  id: string;
  origin: BankOrigin;
  subject: string;
  grade: string;
  type: string;
  difficulty: string;
  reviewed: boolean;
  tags: string[];
  source: Record<string, unknown>;
  question: Record<string, unknown>;
  usageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface BankQuery {
  origin?: BankOrigin;
  subject?: string;
  grade?: string;
  type?: string;
  difficulty?: string;
  kp?: string;
  tag?: string;
  batchId?: string;
  reviewedOnly?: boolean;
  unreviewedOnly?: boolean;
  q?: string;
  limit?: number;
  offset?: number;
}

export type BankImportSourceMode = 'local_dir' | 'browser_upload';
export type BankImportJobStatus = 'scanning' | 'ready' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
export type BankImportFileType = 'markdown' | 'text' | 'json' | 'image' | 'docx' | 'pdf';
export type BankImportItemStatus = 'pending' | 'processing' | 'done' | 'failed' | 'skipped';

export interface BankImportConfig {
  subject: string;
  grade: string;
  difficulty: string;
  autoTagFromPath: boolean;
  autoInferMetaFromPath: boolean;
  preserveOriginalAnswer: boolean;
  markSourceAnsweredReviewed: boolean;
  deduplicate: boolean;
  overwriteDuplicate: boolean;
  pdfVisionMode: boolean;
  localOcrFallback: boolean;
  jsonAiEnrich: boolean;
  concurrency: number;
  batchTag: string;
}

export interface BankImportStats {
  totalFiles: number;
  selectedFiles: number;
  doneFiles: number;
  skippedFiles: number;
  failedFiles: number;
  pendingFiles: number;
  processingFiles: number;
  totalChunks: number;
  doneChunks: number;
  extractedQuestions: number;
  importedQuestions: number;
  duplicateQuestions: number;
  needsFigureQuestions: number;
  unreviewedQuestions: number;
}

export interface BankImportInferredMeta {
  subject?: string;
  grade?: string;
  tags: string[];
  alreadyImported?: boolean;
}

export interface BankImportJobRecord {
  id: string;
  sourceMode: BankImportSourceMode;
  rootPath: string;
  folderName: string;
  folderFingerprint: string;
  status: BankImportJobStatus;
  config: BankImportConfig;
  stats: BankImportStats;
  lastError: string;
  createdAt: number;
  updatedAt: number;
}

export interface BankImportItemRecord {
  id: string;
  jobId: string;
  relPath: string;
  fileHash: string;
  fileType: BankImportFileType;
  fileSize: number;
  mtimeMs: number;
  selected: boolean;
  status: BankImportItemStatus;
  chunkTotal: number;
  chunkDone: number;
  inferredMeta: BankImportInferredMeta;
  extractedCount: number;
  importedCount: number;
  duplicateCount: number;
  errorCode: string;
  errorMessage: string;
  retryCount: number;
  updatedAt: number;
}

export interface BankListResult {
  items: BankQuestionRecord[];
  total: number;
  tags: string[];
  knowledgePoints: string[];
  grades: string[];
}

export interface BankPickResult {
  picked: BankQuestionRecord[];
  missingTypes: string[];
  referenceIds: string[];
}

export type PutResult = { ok: true; revision: number; updatedAt: number; conflictCopy?: { id: string; title: string } } | { ok: false; conflict: { revision: number; updatedAt: number } };

export interface AssetInput {
  id: string;
  mime: string;
  width: number;
  height: number;
  data: Uint8Array;
  /** 可选字节数覆写（当二进制内容外置于 R2 等对象存储、SQLite 仅存元信息时使用） */
  bytes?: number;
  createdAt?: number;
}

export interface ImportBundle {
  importId: string;
  device?: string;
  boards?: unknown[];
  papers?: unknown[];
  meta?: Record<string, unknown>;
  snapshots?: { hash: string; data: string }[];
}

export interface ImportSummary {
  replayed: boolean;
  boards: { added: number; updated: number; kept: number; invalid: number };
  papers: { added: number; updated: number; kept: number; invalid: number };
  meta: number;
  snapshots: number;
}

export class RepoError extends Error {
  constructor(
    readonly code: 'INVALID' | 'NOT_FOUND',
    message: string,
  ) {
    super(message);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown, d = '') => (typeof v === 'string' ? v : d);
export const ID_RE = /^[\w-]{1,120}$/;
export const ASSET_ID_RE = /^a_[\w-]{1,80}$/;

function stamp(t: number) {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function validBoard(raw: unknown): raw is { id: string; title?: string; elements: unknown[]; cards?: unknown[]; updatedAt?: number; createdAt?: number } {
  return isObj(raw) && typeof raw.id === 'string' && ID_RE.test(raw.id) && Array.isArray(raw.elements);
}
export function validPaper(raw: unknown): raw is { id: string; title?: string; items?: unknown[]; updatedAt?: number } {
  return isObj(raw) && typeof raw.id === 'string' && ID_RE.test(raw.id);
}

export class Repo {
  private depth = 0;
  readonly historyMinGapMs: number;
  readonly historyKeep: number;
  readonly dbPath?: string;
  private now: () => number;
  private knowledgeAddedListeners: Array<(subject: string, addedIds: string[]) => void> = [];
  private pendingKnowledgeAdded = new Map<string, Set<string>>();

  constructor(
    readonly db: SqliteDatabase,
    opts: { historyMinGapMs?: number; historyKeep?: number; now?: () => number; dbPath?: string } = {},
  ) {
    this.historyMinGapMs = opts.historyMinGapMs ?? 5 * 60_000;
    this.historyKeep = opts.historyKeep ?? 30;
    this.dbPath = opts.dbPath;
    this.now = opts.now ?? Date.now;
  }

  /** 注册「新知识点入库」监听（事务提交后触发，用于后台自动织入知识图谱）。 */
  onKnowledgeAdded(listener: (subject: string, addedIds: string[]) => void): () => void {
    this.knowledgeAddedListeners.push(listener);
    return () => {
      this.knowledgeAddedListeners = this.knowledgeAddedListeners.filter((l) => l !== listener);
    };
  }

  private queueKnowledgeAdded(subject: string, id: string) {
    if (!id) return;
    if (this.depth > 0) {
      let set = this.pendingKnowledgeAdded.get(subject);
      if (!set) {
        set = new Set();
        this.pendingKnowledgeAdded.set(subject, set);
      }
      set.add(id);
    } else {
      this.emitKnowledgeAdded(subject, [id]);
    }
  }

  private emitKnowledgeAdded(subject: string, addedIds: string[]) {
    if (!addedIds.length || !this.knowledgeAddedListeners.length) return;
    for (const listener of this.knowledgeAddedListeners) {
      try {
        listener(subject, addedIds);
      } catch {
        /* 后台知识图谱织网钩子异常不影响主流程 */
      }
    }
  }

  /** 事务：本地 SQLite 用 BEGIN IMMEDIATE / SAVEPOINT；Cloudflare DO 用 ctx.storage.transactionSync。fn 抛错则整体回滚。 */
  tx<T>(fn: () => T): T {
    if (this.db.transactionSync) {
      if (this.depth > 0) {
        this.depth++;
        try {
          return fn();
        } finally {
          this.depth--;
        }
      }
      try {
        const r = this.db.transactionSync(() => {
          this.depth++;
          try {
            return fn();
          } finally {
            this.depth--;
          }
        });
        if (this.pendingKnowledgeAdded.size > 0) {
          const batch: [string, string[]][] = [...this.pendingKnowledgeAdded.entries()].map(([s, ids]) => [s, [...ids]]);
          this.pendingKnowledgeAdded.clear();
          for (const [subj, ids] of batch) this.emitKnowledgeAdded(subj, ids);
        }
        return r;
      } catch (e) {
        this.pendingKnowledgeAdded.clear();
        throw e;
      }
    }

    const sp = `sp${this.depth}`;
    this.db.exec(this.depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    this.depth++;
    try {
      const r = fn();
      this.depth--;
      this.db.exec(this.depth === 0 ? 'COMMIT' : `RELEASE ${sp}`);
      if (this.depth === 0 && this.pendingKnowledgeAdded.size > 0) {
        const batch: [string, string[]][] = [...this.pendingKnowledgeAdded.entries()].map(([s, ids]) => [s, [...ids]]);
        this.pendingKnowledgeAdded.clear();
        for (const [subj, ids] of batch) this.emitKnowledgeAdded(subj, ids);
      }
      return r;
    } catch (e) {
      this.depth--;
      this.db.exec(this.depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
      if (this.depth === 0) this.pendingKnowledgeAdded.clear();
      throw e;
    }
  }

  stats() {
    const c = (t: string) => Number((this.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    const bytes = Number((this.db.prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM assets').get() as { n: number }).n);
    return {
      schemaVersion: schemaVersion(this.db),
      latestSchema: SCHEMA_VERSION,
      boards: c('boards'),
      papers: c('papers'),
      bank: c('bank_questions'),
      assets: c('assets'),
      assetBytes: bytes,
      snapshots: c('snapshots'),
      history: c('board_history'),
      imports: c('imports'),
      knowledgePoints: c('knowledge_points'),
    };
  }

  // ---------------- 板书 ----------------
  listBoards(): BoardSummary[] {
    return (this.db.prepare('SELECT id, title, updated_at, element_count, card_count, revision, subject FROM boards ORDER BY updated_at DESC').all() as Record<string, unknown>[]).map((r) => ({
      id: String(r.id),
      title: String(r.title),
      updatedAt: Number(r.updated_at),
      elementCount: Number(r.element_count),
      cardCount: Number(r.card_count),
      revision: Number(r.revision),
      subject: String(r.subject ?? 'math'),
    }));
  }

  allBoards(): unknown[] {
    return (this.db.prepare('SELECT data FROM boards ORDER BY updated_at DESC').all() as { data: string }[]).map((r) => JSON.parse(r.data));
  }

  getBoard(id: string): { board: unknown; revision: number } | null {
    const r = this.db.prepare('SELECT data, revision FROM boards WHERE id = ?').get(id) as { data: string; revision: number } | undefined;
    return r ? { board: JSON.parse(r.data), revision: Number(r.revision) } : null;
  }

  putBoard(board: unknown, opts: { baseRevision?: number | null; onConflict?: 'reject' | 'keep-both'; reason?: string } = {}): PutResult {
    if (!validBoard(board)) throw new RepoError('INVALID', '不是有效的板书数据');
    const { tutorial: _t, ...clean } = board as Record<string, unknown>;
    void _t;
    const json = JSON.stringify(clean);
    const now = this.now();
    const updatedAt = num(board.updatedAt, now);
    return this.tx(() => {
      const cur = this.db.prepare('SELECT title, data, revision, updated_at FROM boards WHERE id = ?').get(board.id) as { title: string; data: string; revision: number; updated_at: number } | undefined;
      let conflictCopy: { id: string; title: string } | undefined;
      if (cur && opts.baseRevision != null && opts.baseRevision !== Number(cur.revision)) {
        if (opts.onConflict !== 'keep-both') return { ok: false as const, conflict: { revision: Number(cur.revision), updatedAt: Number(cur.updated_at) } };
        // 服务器上的版本另存为副本，客户端版本占用原 id
        const copyId = `b_${randomBytes(6).toString('hex')}`;
        const title = `${cur.title || '未命名板书'}（冲突保留 ${stamp(now)}）`.slice(0, 120);
        const data = { ...JSON.parse(cur.data), id: copyId, title };
        this.insertBoardRow(data, now);
        conflictCopy = { id: copyId, title };
      } else if (cur) this.maybeHistory(board.id, cur, now, opts.reason ?? 'autosave');
      const revision = cur ? Number(cur.revision) + 1 : 1;
      this.db
        .prepare(
          `INSERT INTO boards (id, title, data, revision, element_count, card_count, created_at, updated_at, subject) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET title = excluded.title, data = excluded.data, revision = excluded.revision,
             element_count = excluded.element_count, card_count = excluded.card_count, updated_at = excluded.updated_at, subject = excluded.subject`,
        )
        .run(board.id, str(board.title), json, revision, board.elements.length, Array.isArray(board.cards) ? board.cards.length : 0, num(board.createdAt, now), updatedAt, inferBoardSubject(clean));
      this.indexKnowledge(board.id, clean);
      return { ok: true as const, revision, updatedAt, ...(conflictCopy ? { conflictCopy } : {}) };
    });
  }

  /** 维护知识点索引：整块板书重写（板书保存本来就是整份 JSON）。 */
  private indexKnowledge(boardId: string, board: unknown) {
    this.db.prepare('DELETE FROM knowledge_points WHERE board_id = ?').run(boardId);
    const ins = this.db.prepare('INSERT OR IGNORE INTO knowledge_points (board_id, card_id, point) VALUES (?, ?, ?)');
    for (const [cardId, kp] of knowledgeRows(board)) ins.run(boardId, cardId, kp);
  }

  private hasKnowledgeLibraryTables(): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_library'").get(),
    );
  }

  /** 全部知识点及使用次数（跨板书 + 题库 + 全局知识点库），按次数降序。 */
  listKnowledge(limit = 300): { point: string; count: number; boards: number }[] {
    const hasLib = this.hasKnowledgeLibraryTables();
    const sql = hasLib
      ? `
      SELECT point, SUM(n) AS n, MAX(b) AS b FROM (
        SELECT point, COUNT(*) AS n, COUNT(DISTINCT board_id) AS b FROM knowledge_points GROUP BY point
        UNION ALL
        SELECT point, COUNT(*) AS n, 0 AS b FROM bank_question_kps GROUP BY point
        UNION ALL
        SELECT point, 0 AS n, 0 AS b FROM knowledge_library
      ) GROUP BY point ORDER BY n DESC, point LIMIT ?
    `
      : `
      SELECT point, SUM(n) AS n, MAX(b) AS b FROM (
        SELECT point, COUNT(*) AS n, COUNT(DISTINCT board_id) AS b FROM knowledge_points GROUP BY point
        UNION ALL
        SELECT point, COUNT(*) AS n, 0 AS b FROM bank_question_kps GROUP BY point
      ) GROUP BY point ORDER BY n DESC, point LIMIT ?
    `;
    return (this.db.prepare(sql).all(limit) as Record<string, unknown>[]).map((r) => ({
      point: String(r.point),
      count: Number(r.n),
      boards: Number(r.b),
    }));
  }

  /** 全局知识点库列表（支持按学科、来源、关键字筛选，附带白板/题库引用数）。 */
  listGlobalKnowledge(
    filter: { subject?: string; source?: string; q?: string; limit?: number } = {},
  ): { items: GlobalKnowledgeRecord[]; total: number; subjectCounts: Record<string, number> } {
    if (!this.hasKnowledgeLibraryTables()) return { items: [], total: 0, subjectCounts: {} };
    const conds: string[] = [];
    const args: (string | number)[] = [];
    if (filter.subject) {
      conds.push('k.subject = ?');
      args.push(subjectOf(filter.subject));
    }
    if (filter.source) {
      conds.push('k.source = ?');
      args.push(filter.source);
    }
    if (filter.q && filter.q.trim()) {
      const like = `%${filter.q.trim()}%`;
      conds.push('(k.point LIKE ? OR k.note LIKE ? OR k.grade LIKE ?)');
      args.push(like, like, like);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const total = Number(
      (this.db.prepare(`SELECT COUNT(*) AS c FROM knowledge_library k ${where}`).get(...args) as { c: number }).c,
    );
    const limit = Math.max(1, Math.min(500, filter.limit ?? 300));
    const rows = this.db
      .prepare(
        `SELECT
           k.id, k.point, k.subject, k.grade, k.source, k.note, k.pinned, k.usage_count, k.created_at, k.updated_at,
           (SELECT COUNT(*) FROM knowledge_points kp WHERE kp.point = k.point) AS card_count,
           (SELECT COUNT(*) FROM bank_question_kps bq WHERE bq.point = k.point) AS bank_count,
           (SELECT COUNT(DISTINCT board_id) FROM (
              SELECT board_id FROM knowledge_points WHERE point = k.point
              UNION
              SELECT board_id FROM board_knowledge_library WHERE norm_key = k.norm_key
           )) AS board_count
         FROM knowledge_library k
         ${where}
         ORDER BY k.pinned DESC, (card_count + bank_count + k.usage_count) DESC, k.updated_at DESC, k.point ASC
         LIMIT ?`,
      )
      .all(...args, limit) as Record<string, unknown>[];

    const subRows = this.db
      .prepare('SELECT subject, COUNT(*) AS c FROM knowledge_library GROUP BY subject')
      .all() as { subject: string; c: number }[];
    const subjectCounts: Record<string, number> = {};
    for (const r of subRows) subjectCounts[String(r.subject)] = Number(r.c);

    return {
      total,
      subjectCounts,
      items: rows.map((r) => ({
        id: String(r.id),
        point: String(r.point),
        subject: subjectOf(String(r.subject)),
        grade: String(r.grade ?? ''),
        source: String(r.source || 'manual') as KnowledgeLibrarySource,
        note: String(r.note ?? ''),
        pinned: Boolean(r.pinned),
        usageCount: Number(r.usage_count ?? 0),
        cardCount: Number(r.card_count ?? 0),
        bankCount: Number(r.bank_count ?? 0),
        boardCount: Number(r.board_count ?? 0),
        createdAt: Number(r.created_at ?? 0),
        updatedAt: Number(r.updated_at ?? 0),
      })),
    };
  }

  /** 单块白板知识点库列表（合并该白板知识点库与已保存题卡的知识点，并标注是否已在全局库）。 */
  listBoardKnowledge(
    boardId: string,
    filter: { source?: string; q?: string } = {},
  ): { items: BoardKnowledgeRecord[]; total: number } {
    if (!this.hasKnowledgeLibraryTables()) return { items: [], total: 0 };
    const normKey = (s: string) => s.toLowerCase().replace(/\s+/g, '');
    const boardRow = this.db.prepare('SELECT subject FROM boards WHERE id = ?').get(boardId) as { subject?: string } | undefined;
    const defaultSubj = subjectOf(boardRow?.subject);

    const saved = this.db
      .prepare(
        `SELECT board_id, point, norm_key, subject, grade, source, created_at, updated_at
         FROM board_knowledge_library WHERE board_id = ? ORDER BY updated_at DESC, point ASC`,
      )
      .all(boardId) as Record<string, unknown>[];

    const cardCounts = new Map<string, { point: string; count: number }>();
    for (const r of this.db
      .prepare('SELECT point, COUNT(*) AS n FROM knowledge_points WHERE board_id = ? GROUP BY point')
      .all(boardId) as { point: string; n: number }[]) {
      const k = normKey(r.point);
      const prev = cardCounts.get(k);
      if (prev) prev.count += Number(r.n);
      else cardCounts.set(k, { point: r.point, count: Number(r.n) });
    }

    const globalKeys = new Set<string>();
    for (const r of this.db.prepare('SELECT norm_key FROM knowledge_library').all() as { norm_key: string }[]) {
      globalKeys.add(String(r.norm_key));
    }

    const merged = new Map<string, BoardKnowledgeRecord>();
    for (const r of saved) {
      const k = String(r.norm_key);
      const pt = String(r.point);
      merged.set(k, {
        boardId,
        point: pt,
        subject: subjectOf(String(r.subject || defaultSubj)),
        grade: String(r.grade ?? ''),
        source: String(r.source || 'manual') as KnowledgeLibrarySource | 'card',
        cardCount: cardCounts.get(k)?.count ?? 0,
        inGlobal: globalKeys.has(k),
        createdAt: Number(r.created_at ?? 0),
        updatedAt: Number(r.updated_at ?? 0),
      });
    }
    const now = Date.now();
    for (const [k, info] of cardCounts) {
      if (merged.has(k)) continue;
      merged.set(k, {
        boardId,
        point: info.point,
        subject: defaultSubj,
        grade: '',
        source: 'card',
        cardCount: info.count,
        inGlobal: globalKeys.has(k),
        createdAt: now,
        updatedAt: now,
      });
    }

    let list = [...merged.values()];
    if (filter.source) {
      list = list.filter((it) => it.source === filter.source);
    }
    if (filter.q && filter.q.trim()) {
      const q = filter.q.trim().toLowerCase();
      list = list.filter((it) => it.point.toLowerCase().includes(q) || it.grade.toLowerCase().includes(q));
    }
    list.sort((a, b) => b.cardCount - a.cardCount || b.updatedAt - a.updatedAt || a.point.localeCompare(b.point, 'zh'));
    return { items: list, total: list.length };
  }

  /** 批量写入知识点到全局知识点库和/或指定白板知识点库（去重并递增 usage_count）。 */
  upsertKnowledgePoints(input: {
    points: readonly string[];
    subject?: string;
    grade?: string;
    source?: KnowledgeLibrarySource;
    note?: string;
    boardId?: string;
    addToGlobal?: boolean;
    addToBoard?: boolean;
  }): { addedGlobal: number; addedBoard: number; points: string[] } {
    if (!this.hasKnowledgeLibraryTables()) return { addedGlobal: 0, addedBoard: 0, points: [] };
    const cleanPoints = normalizeKnowledgePoints([...input.points], 100);
    if (!cleanPoints.length) return { addedGlobal: 0, addedBoard: 0, points: [] };

    const subject = subjectOf(input.subject);
    const grade = str(input.grade).slice(0, 20);
    const source: KnowledgeLibrarySource = input.source ?? 'manual';
    const note = str(input.note).slice(0, 200);
    const boardId = input.boardId ? str(input.boardId).slice(0, 120) : '';
    const addToGlobal = input.addToGlobal !== false;
    const addToBoard = Boolean(boardId) && input.addToBoard !== false;
    const now = Date.now();
    const normKey = (s: string) => s.toLowerCase().replace(/\s+/g, '');

    return this.tx(() => {
      let addedGlobal = 0;
      let addedBoard = 0;

      const findGlobal = this.db.prepare('SELECT id, grade, note, usage_count FROM knowledge_library WHERE subject = ? AND norm_key = ?');
      const insGlobal = this.db.prepare(
        `INSERT INTO knowledge_library
           (id, point, norm_key, subject, grade, source, note, pinned, usage_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
      );
      const updGlobal = this.db.prepare(
        `UPDATE knowledge_library
         SET grade = CASE WHEN grade = '' THEN ? ELSE grade END,
             note = CASE WHEN note = '' AND ? != '' THEN ? ELSE note END,
             usage_count = usage_count + 1,
             updated_at = ?
         WHERE id = ?`,
      );

      const findBoard = this.db.prepare('SELECT norm_key FROM board_knowledge_library WHERE board_id = ? AND norm_key = ?');
      const insBoard = this.db.prepare(
        `INSERT INTO board_knowledge_library (board_id, point, norm_key, subject, grade, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const updBoard = this.db.prepare(
        `UPDATE board_knowledge_library
         SET grade = CASE WHEN grade = '' THEN ? ELSE grade END,
             updated_at = ?
         WHERE board_id = ? AND norm_key = ?`,
      );

      for (const pt of cleanPoints) {
        const k = normKey(pt);
        if (addToGlobal) {
          const ex = findGlobal.get(subject, k) as { id: string } | undefined;
          if (ex) {
            updGlobal.run(grade, note, note, now, ex.id);
            this.ensureGraphNodeRow(ex.id, subject, now);
          } else {
            const id = `kp_${now.toString(36)}_${randomBytes(4).toString('hex')}`;
            insGlobal.run(id, pt, k, subject, grade, source, note, now, now);
            this.ensureGraphNodeRow(id, subject, now);
            this.queueKnowledgeAdded(subject, id);
            addedGlobal++;
          }
        }
        if (addToBoard) {
          const exb = findBoard.get(boardId, k) as { norm_key: string } | undefined;
          if (exb) {
            updBoard.run(grade, now, boardId, k);
          } else {
            insBoard.run(boardId, pt, k, subject, grade, source, now, now);
            addedBoard++;
          }
        }
      }
      return { addedGlobal, addedBoard, points: cleanPoints };
    });
  }

  /** 更新全局知识点（改名/改学科/改学段/备注/置顶；若同学科下改名撞重则自动合并）。 */
  updateGlobalKnowledge(
    id: string,
    patch: { point?: string; subject?: string; grade?: string; note?: string; pinned?: boolean },
  ): GlobalKnowledgeRecord | null {
    if (!this.hasKnowledgeLibraryTables()) return null;
    const normKey = (s: string) => s.toLowerCase().replace(/\s+/g, '');
    const now = Date.now();
    const finalId = this.tx(() => {
      const cur = this.db
        .prepare('SELECT id, point, norm_key, subject, grade, source, note, pinned, usage_count, created_at FROM knowledge_library WHERE id = ?')
        .get(id) as Record<string, unknown> | undefined;
      if (!cur) return null;

      const nextPoint = patch.point !== undefined ? cleanKnowledgePoint(patch.point) : String(cur.point);
      if (!nextPoint) return null;
      const nextKey = normKey(nextPoint);
      const prevSubj = String(cur.subject);
      const nextSubj = patch.subject !== undefined ? subjectOf(patch.subject) : prevSubj;
      const nextGrade = patch.grade !== undefined ? str(patch.grade).slice(0, 20) : String(cur.grade ?? '');
      const nextNote = patch.note !== undefined ? str(patch.note).slice(0, 200) : String(cur.note ?? '');
      const nextPinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : Number(cur.pinned ?? 0);

      const collide = this.db
        .prepare('SELECT id, pinned, usage_count, grade, note FROM knowledge_library WHERE subject = ? AND norm_key = ? AND id != ?')
        .get(nextSubj, nextKey, id) as Record<string, unknown> | undefined;

      if (collide) {
        const targetId = String(collide.id);
        const mergedPinned = Math.max(nextPinned, Number(collide.pinned ?? 0));
        const mergedUsage = Number(cur.usage_count ?? 0) + Number(collide.usage_count ?? 0);
        const mergedGrade = String(collide.grade || nextGrade);
        const mergedNote = String(collide.note || nextNote);
        this.db
          .prepare('UPDATE knowledge_library SET point = ?, pinned = ?, usage_count = ?, grade = ?, note = ?, updated_at = ? WHERE id = ?')
          .run(nextPoint, mergedPinned, mergedUsage, mergedGrade, mergedNote, now, targetId);
        if (this.hasKnowledgeGraphTables()) {
          this.mergeGraphNodes(id, targetId, nextSubj, now);
        }
        this.db.prepare('DELETE FROM knowledge_library WHERE id = ?').run(id);
        return targetId;
      }

      this.db
        .prepare('UPDATE knowledge_library SET point = ?, norm_key = ?, subject = ?, grade = ?, note = ?, pinned = ?, updated_at = ? WHERE id = ?')
        .run(nextPoint, nextKey, nextSubj, nextGrade, nextNote, nextPinned, now, id);
      if (this.hasKnowledgeGraphTables()) {
        if (nextSubj !== prevSubj) {
          this.db.prepare('DELETE FROM knowledge_graph_edges WHERE from_id = ? OR to_id = ?').run(id, id);
          this.ensureGraphNodeRow(id, nextSubj, now);
          this.db
            .prepare("UPDATE knowledge_graph_nodes SET subject = ?, cluster = '', x = NULL, y = NULL, pinned_pos = 0, status = 'pending', updated_at = ? WHERE kp_id = ?")
            .run(nextSubj, now, id);
          this.queueKnowledgeAdded(nextSubj, id);
        } else {
          this.ensureGraphNodeRow(id, nextSubj, now);
        }
      }
      return id;
    });
    if (!finalId) return null;
    return this.listGlobalKnowledge({ limit: 500 }).items.find((x) => x.id === finalId) ?? null;
  }

  deleteGlobalKnowledge(id: string): boolean {
    if (!this.hasKnowledgeLibraryTables()) return false;
    return this.tx(() => {
      if (this.hasKnowledgeGraphTables()) {
        this.db.prepare('DELETE FROM knowledge_graph_edges WHERE from_id = ? OR to_id = ?').run(id, id);
        this.db.prepare('DELETE FROM knowledge_graph_nodes WHERE kp_id = ?').run(id);
      }
      return Number(this.db.prepare('DELETE FROM knowledge_library WHERE id = ?').run(id).changes) > 0;
    });
  }

  bulkDeleteGlobalKnowledge(ids: readonly string[]): number {
    if (!this.hasKnowledgeLibraryTables() || !ids.length) return 0;
    return this.tx(() => {
      let deleted = 0;
      const hasKg = this.hasKnowledgeGraphTables();
      const delEdges = hasKg ? this.db.prepare('DELETE FROM knowledge_graph_edges WHERE from_id = ? OR to_id = ?') : null;
      const delNode = hasKg ? this.db.prepare('DELETE FROM knowledge_graph_nodes WHERE kp_id = ?') : null;
      const del = this.db.prepare('DELETE FROM knowledge_library WHERE id = ?');
      for (const id of ids) {
        if (delEdges) delEdges.run(id, id);
        if (delNode) delNode.run(id);
        deleted += Number(del.run(id).changes);
      }
      return deleted;
    });
  }

  // ---------------- 知识图谱（AI 自动织网 + 教师可视化调整） ----------------

  hasKnowledgeGraphTables(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_graph_nodes'").get());
  }

  private normalizeKgRelation(raw: unknown): KgRelation {
    return typeof raw === 'string' && (KG_RELATIONS as readonly string[]).includes(raw) ? (raw as KgRelation) : 'related';
  }

  private ensureGraphNodeRow(kpId: string, subject: string, now: number) {
    if (!this.hasKnowledgeGraphTables()) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO knowledge_graph_nodes (kp_id, subject, cluster, x, y, pinned_pos, status, updated_at)
         VALUES (?, ?, '', NULL, NULL, 0, 'pending', ?)`,
      )
      .run(kpId, subject, now);
  }

  private mergeGraphNodes(fromKpId: string, intoKpId: string, subject: string, now: number) {
    this.ensureGraphNodeRow(intoKpId, subject, now);
    const oldNode = this.db
      .prepare('SELECT cluster, x, y, pinned_pos FROM knowledge_graph_nodes WHERE kp_id = ?')
      .get(fromKpId) as { cluster: string; x: number | null; y: number | null; pinned_pos: number } | undefined;
    const dstNode = this.db
      .prepare('SELECT cluster, x, y, pinned_pos FROM knowledge_graph_nodes WHERE kp_id = ?')
      .get(intoKpId) as { cluster: string; x: number | null; y: number | null; pinned_pos: number } | undefined;
    if (oldNode && dstNode) {
      const nextCluster = dstNode.cluster || oldNode.cluster || '';
      const useOldPos = !dstNode.pinned_pos && Boolean(oldNode.pinned_pos) && oldNode.x !== null && oldNode.y !== null;
      this.db
        .prepare('UPDATE knowledge_graph_nodes SET cluster = ?, x = ?, y = ?, pinned_pos = ?, updated_at = ? WHERE kp_id = ?')
        .run(
          nextCluster,
          useOldPos ? oldNode.x : dstNode.x,
          useOldPos ? oldNode.y : dstNode.y,
          useOldPos ? 1 : dstNode.pinned_pos,
          now,
          intoKpId,
        );
    }

    const incident = this.db
      .prepare('SELECT id, subject, from_id, to_id, relation, label, weight, origin FROM knowledge_graph_edges WHERE from_id = ? OR to_id = ?')
      .all(fromKpId, fromKpId) as Record<string, unknown>[];
    this.db.prepare('DELETE FROM knowledge_graph_edges WHERE from_id = ? OR to_id = ?').run(fromKpId, fromKpId);
    this.db.prepare('DELETE FROM knowledge_graph_nodes WHERE kp_id = ?').run(fromKpId);

    for (const e of incident) {
      if (String(e.subject) !== subject) continue;
      const nf = String(e.from_id) === fromKpId ? intoKpId : String(e.from_id);
      const nt = String(e.to_id) === fromKpId ? intoKpId : String(e.to_id);
      if (nf === nt) continue;
      try {
        this.upsertGraphEdge({
          subject,
          fromId: nf,
          toId: nt,
          relation: this.normalizeKgRelation(e.relation),
          label: String(e.label ?? ''),
          weight: Number(e.weight ?? 1),
          origin: e.origin === 'manual' ? 'manual' : 'ai',
        });
      } catch {
        /* 目标节点不存在时忽略 */
      }
    }
  }

  private rowToGraphEdge(r: Record<string, unknown>): KnowledgeGraphEdge {
    return {
      id: String(r.id),
      subject: subjectOf(String(r.subject)),
      fromId: String(r.from_id),
      toId: String(r.to_id),
      relation: this.normalizeKgRelation(r.relation),
      label: String(r.label ?? ''),
      weight: Number(r.weight ?? 1),
      origin: r.origin === 'manual' ? 'manual' : 'ai',
      createdAt: Number(r.created_at ?? 0),
      updatedAt: Number(r.updated_at ?? 0),
    };
  }

  private queryGraphNodesRaw(subject: string): KnowledgeGraphNode[] {
    const rows = this.db
      .prepare(
        `SELECT
           k.id, k.point, k.subject, k.grade, k.source, k.note, k.pinned, k.usage_count, k.created_at, k.updated_at,
           COALESCE(g.cluster, '') AS cluster,
           g.x AS x,
           g.y AS y,
           COALESCE(g.pinned_pos, 0) AS pinned_pos,
           COALESCE(g.status, 'pending') AS status,
           (SELECT COUNT(*) FROM knowledge_points kp WHERE kp.point = k.point) AS card_count,
           (SELECT COUNT(*) FROM bank_question_kps bq WHERE bq.point = k.point) AS bank_count,
           (SELECT COUNT(DISTINCT board_id) FROM (
              SELECT board_id FROM knowledge_points WHERE point = k.point
              UNION
              SELECT board_id FROM board_knowledge_library WHERE norm_key = k.norm_key
           )) AS board_count
         FROM knowledge_library k
         LEFT JOIN knowledge_graph_nodes g ON g.kp_id = k.id
         WHERE k.subject = ?
         ORDER BY k.pinned DESC, (card_count + bank_count + k.usage_count) DESC, k.created_at ASC, k.point ASC`,
      )
      .all(subject) as Record<string, unknown>[];

    return rows.map((r) => ({
      id: String(r.id),
      point: String(r.point),
      subject: subjectOf(String(r.subject)),
      grade: String(r.grade ?? ''),
      source: String(r.source || 'manual'),
      note: String(r.note ?? ''),
      pinned: Boolean(r.pinned),
      usageCount: Number(r.usage_count ?? 0),
      cardCount: Number(r.card_count ?? 0),
      bankCount: Number(r.bank_count ?? 0),
      boardCount: Number(r.board_count ?? 0),
      cluster: String(r.cluster ?? ''),
      x: r.x === null || r.x === undefined ? null : Number(r.x),
      y: r.y === null || r.y === undefined ? null : Number(r.y),
      pinnedPos: Boolean(r.pinned_pos),
      status: r.status === 'linked' ? 'linked' : 'pending',
      createdAt: Number(r.created_at ?? 0),
      updatedAt: Number(r.updated_at ?? 0),
    }));
  }

  /** 读取某学科的完整知识图谱快照（自动补齐缺失的节点记录与初始不重叠坐标）。 */
  getKnowledgeGraph(subjectRaw?: string, opts: { weaving?: boolean } = {}): KnowledgeGraphSnapshot {
    const subject = subjectOf(subjectRaw);
    const subjectCounts: Record<string, number> = { math: 0, physics: 0, chemistry: 0 };
    if (!this.hasKnowledgeLibraryTables()) {
      return {
        subject,
        nodes: [],
        edges: [],
        clusters: [],
        stats: { nodeCount: 0, edgeCount: 0, pendingCount: 0, manualEdgeCount: 0 },
        weaving: Boolean(opts.weaving),
        subjectCounts,
      };
    }

    for (const r of this.db.prepare('SELECT subject, COUNT(*) AS c FROM knowledge_library GROUP BY subject').all() as { subject: string; c: number }[]) {
      subjectCounts[subjectOf(String(r.subject))] = Number(r.c);
    }

    if (!this.hasKnowledgeGraphTables()) {
      return {
        subject,
        nodes: [],
        edges: [],
        clusters: [],
        stats: { nodeCount: 0, edgeCount: 0, pendingCount: 0, manualEdgeCount: 0 },
        weaving: Boolean(opts.weaving),
        subjectCounts,
      };
    }

    const now = this.now();
    // 兜底补齐所有全局知识点对应的图谱节点行
    this.db
      .prepare(
        `INSERT OR IGNORE INTO knowledge_graph_nodes (kp_id, subject, cluster, x, y, pinned_pos, status, updated_at)
         SELECT id, subject, '', NULL, NULL, 0, 'pending', ? FROM knowledge_library WHERE subject = ?`,
      )
      .run(now, subject);

    let nodes = this.queryGraphNodesRaw(subject);
    const nodeIds = new Set(nodes.map((n) => n.id));
    const edges = (
      this.db
        .prepare('SELECT * FROM knowledge_graph_edges WHERE subject = ? ORDER BY created_at ASC, id ASC')
        .all(subject) as Record<string, unknown>[]
    )
      .map((r) => this.rowToGraphEdge(r))
      .filter((e) => e.fromId !== e.toId && nodeIds.has(e.fromId) && nodeIds.has(e.toId));

    // 为尚未定位的节点计算清晰的无重叠初始坐标并持久化
    const unpositioned = nodes.filter((n) => n.x === null || n.y === null);
    if (unpositioned.length > 0) {
      const updPos = this.db.prepare('UPDATE knowledge_graph_nodes SET x = ?, y = ?, updated_at = ? WHERE kp_id = ?');
      this.tx(() => {
        if (unpositioned.length === nodes.length) {
          const posMap = computeKnowledgeGraphLayout(nodes, edges, { respectPinned: false });
          for (const n of nodes) {
            const p = posMap.get(n.id);
            if (p) {
              n.x = p.x;
              n.y = p.y;
              updPos.run(p.x, p.y, now, n.id);
            }
          }
        } else {
          const placed = nodes
            .filter((n) => n.x !== null && n.y !== null)
            .map((n) => ({ id: n.id, cluster: n.cluster, x: n.x as number, y: n.y as number }));
          for (const n of unpositioned) {
            const p = placeIncrementalNode(n, placed, edges);
            n.x = p.x;
            n.y = p.y;
            placed.push({ id: n.id, cluster: n.cluster, x: p.x, y: p.y });
            updPos.run(p.x, p.y, now, n.id);
          }
        }
      });
    }

    const clusterSet = new Set<string>();
    let pendingCount = 0;
    for (const n of nodes) {
      if (n.cluster.trim()) clusterSet.add(n.cluster.trim());
      if (n.status === 'pending') pendingCount++;
    }
    const clusters = [...clusterSet].sort((a, b) => a.localeCompare(b, 'zh'));
    const manualEdgeCount = edges.filter((e) => e.origin === 'manual').length;

    return {
      subject,
      nodes,
      edges,
      clusters,
      stats: {
        nodeCount: nodes.length,
        edgeCount: edges.length,
        pendingCount,
        manualEdgeCount,
      },
      weaving: Boolean(opts.weaving),
      subjectCounts,
    };
  }

  /** 更新单个图谱节点的专题、坐标、位置锁定或状态。 */
  updateGraphNode(
    kpId: string,
    patch: { cluster?: string; x?: number | null; y?: number | null; pinnedPos?: boolean; status?: KgNodeStatus },
  ): KnowledgeGraphNode | null {
    if (!this.hasKnowledgeLibraryTables() || !this.hasKnowledgeGraphTables()) return null;
    const kp = this.db.prepare('SELECT id, subject FROM knowledge_library WHERE id = ?').get(kpId) as { id: string; subject: string } | undefined;
    if (!kp) return null;
    const now = this.now();
    const subject = subjectOf(kp.subject);
    this.ensureGraphNodeRow(kpId, subject, now);

    const cur = this.db
      .prepare('SELECT cluster, x, y, pinned_pos, status FROM knowledge_graph_nodes WHERE kp_id = ?')
      .get(kpId) as { cluster: string; x: number | null; y: number | null; pinned_pos: number; status: string };

    const nextCluster = patch.cluster !== undefined ? str(patch.cluster).trim().slice(0, 24) : String(cur.cluster ?? '');
    const nextX = patch.x !== undefined ? (typeof patch.x === 'number' && Number.isFinite(patch.x) ? Math.round(patch.x) : null) : cur.x;
    const nextY = patch.y !== undefined ? (typeof patch.y === 'number' && Number.isFinite(patch.y) ? Math.round(patch.y) : null) : cur.y;
    const nextPinned = patch.pinnedPos !== undefined ? (patch.pinnedPos ? 1 : 0) : Number(cur.pinned_pos ?? 0);
    const nextStatus: KgNodeStatus = patch.status === 'linked' || patch.status === 'pending' ? patch.status : cur.status === 'linked' ? 'linked' : 'pending';

    this.db
      .prepare('UPDATE knowledge_graph_nodes SET cluster = ?, x = ?, y = ?, pinned_pos = ?, status = ?, updated_at = ? WHERE kp_id = ?')
      .run(nextCluster, nextX, nextY, nextPinned, nextStatus, now, kpId);

    return this.queryGraphNodesRaw(subject).find((n) => n.id === kpId) ?? null;
  }

  /** 批量保存节点拖拽后的坐标。 */
  batchUpdateGraphPositions(items: readonly { id: string; x: number; y: number; pinnedPos?: boolean }[]): number {
    if (!this.hasKnowledgeGraphTables() || !items.length) return 0;
    const now = this.now();
    return this.tx(() => {
      const upd = this.db.prepare('UPDATE knowledge_graph_nodes SET x = ?, y = ?, pinned_pos = ?, updated_at = ? WHERE kp_id = ?');
      let count = 0;
      for (const it of items) {
        if (!it || typeof it.id !== 'string' || !Number.isFinite(it.x) || !Number.isFinite(it.y)) continue;
        const pinned = it.pinnedPos === false ? 0 : 1;
        count += Number(upd.run(Math.round(it.x), Math.round(it.y), pinned, now, it.id).changes);
      }
      return count;
    });
  }

  /** 新增或更新图谱语义边（无向关系自动去重双向重复边；AI 不会覆盖教师手动边）。 */
  upsertGraphEdge(input: {
    subject?: string;
    fromId: string;
    toId: string;
    relation: KgRelation;
    label?: string;
    weight?: number;
    origin?: KgEdgeOrigin;
  }): KnowledgeGraphEdge {
    if (!this.hasKnowledgeGraphTables()) throw new RepoError('INVALID', '知识图谱表未就绪');
    const fromId = str(input.fromId).trim();
    const toId = str(input.toId).trim();
    if (!fromId || !toId || fromId === toId) throw new RepoError('INVALID', '起点和终点必须是两个不同的知识点');

    const src = this.db.prepare('SELECT id, subject FROM knowledge_library WHERE id = ?').get(fromId) as { id: string; subject: string } | undefined;
    const dst = this.db.prepare('SELECT id, subject FROM knowledge_library WHERE id = ?').get(toId) as { id: string; subject: string } | undefined;
    if (!src || !dst) throw new RepoError('NOT_FOUND', '知识点不存在');
    const subject = subjectOf(src.subject);
    if (subjectOf(dst.subject) !== subject) throw new RepoError('INVALID', '不能跨学科连线');

    const relation = this.normalizeKgRelation(input.relation);
    const label = str(input.label).trim().slice(0, 20);
    const weight = Math.max(0.2, Math.min(2, Number.isFinite(input.weight) ? Number(input.weight) : 1));
    const origin: KgEdgeOrigin = input.origin === 'ai' ? 'ai' : 'manual';
    const now = this.now();
    const undirected = !KG_RELATION_META[relation].directed;

    return this.tx(() => {
      const existing = undirected
        ? (this.db
            .prepare(
              `SELECT * FROM knowledge_graph_edges
               WHERE relation = ? AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))
               LIMIT 1`,
            )
            .get(relation, fromId, toId, toId, fromId) as Record<string, unknown> | undefined)
        : (this.db
            .prepare('SELECT * FROM knowledge_graph_edges WHERE from_id = ? AND to_id = ? AND relation = ? LIMIT 1')
            .get(fromId, toId, relation) as Record<string, unknown> | undefined);

      if (existing) {
        if (existing.origin === 'manual' && origin === 'ai') {
          return this.rowToGraphEdge(existing);
        }
        const nextLabel = origin === 'manual' ? label : label || String(existing.label ?? '');
        this.db
          .prepare('UPDATE knowledge_graph_edges SET label = ?, weight = ?, origin = ?, updated_at = ? WHERE id = ?')
          .run(nextLabel, weight, origin, now, String(existing.id));
        this.db.prepare("UPDATE knowledge_graph_nodes SET status = 'linked', updated_at = ? WHERE kp_id IN (?, ?)").run(now, fromId, toId);
        const row = this.db.prepare('SELECT * FROM knowledge_graph_edges WHERE id = ?').get(String(existing.id)) as Record<string, unknown>;
        return this.rowToGraphEdge(row);
      }

      const id = `kge_${now.toString(36)}_${randomBytes(4).toString('hex')}`;
      this.db
        .prepare(
          `INSERT INTO knowledge_graph_edges (id, subject, from_id, to_id, relation, label, weight, origin, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, subject, fromId, toId, relation, label, weight, origin, now, now);
      this.ensureGraphNodeRow(fromId, subject, now);
      this.ensureGraphNodeRow(toId, subject, now);
      this.db.prepare("UPDATE knowledge_graph_nodes SET status = 'linked', updated_at = ? WHERE kp_id IN (?, ?)").run(now, fromId, toId);
      const row = this.db.prepare('SELECT * FROM knowledge_graph_edges WHERE id = ?').get(id) as Record<string, unknown>;
      return this.rowToGraphEdge(row);
    });
  }

  /** 修改图谱关系边（改关系类型、改短标签、反转方向；修改后标记为 manual 受保护）。 */
  updateGraphEdge(
    edgeId: string,
    patch: { relation?: KgRelation; label?: string; weight?: number; reverse?: boolean },
  ): KnowledgeGraphEdge | null {
    if (!this.hasKnowledgeGraphTables()) return null;
    const now = this.now();
    return this.tx(() => {
      const cur = this.db.prepare('SELECT * FROM knowledge_graph_edges WHERE id = ?').get(edgeId) as Record<string, unknown> | undefined;
      if (!cur) return null;
      const nextFrom = patch.reverse ? String(cur.to_id) : String(cur.from_id);
      const nextTo = patch.reverse ? String(cur.from_id) : String(cur.to_id);
      const nextRel = patch.relation !== undefined ? this.normalizeKgRelation(patch.relation) : this.normalizeKgRelation(cur.relation);
      const nextLabel = patch.label !== undefined ? str(patch.label).trim().slice(0, 20) : String(cur.label ?? '');
      const nextWeight = patch.weight !== undefined && Number.isFinite(patch.weight) ? Math.max(0.2, Math.min(2, patch.weight)) : Number(cur.weight ?? 1);
      const undirected = !KG_RELATION_META[nextRel].directed;

      const collide = undirected
        ? (this.db
            .prepare(
              `SELECT id FROM knowledge_graph_edges
               WHERE id != ? AND relation = ? AND ((from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?))
               LIMIT 1`,
            )
            .get(edgeId, nextRel, nextFrom, nextTo, nextTo, nextFrom) as { id: string } | undefined)
        : (this.db
            .prepare('SELECT id FROM knowledge_graph_edges WHERE id != ? AND from_id = ? AND to_id = ? AND relation = ? LIMIT 1')
            .get(edgeId, nextFrom, nextTo, nextRel) as { id: string } | undefined);

      if (collide) {
        this.db.prepare('DELETE FROM knowledge_graph_edges WHERE id = ?').run(edgeId);
        this.db
          .prepare("UPDATE knowledge_graph_edges SET label = ?, weight = ?, origin = 'manual', updated_at = ? WHERE id = ?")
          .run(nextLabel, nextWeight, now, collide.id);
        const row = this.db.prepare('SELECT * FROM knowledge_graph_edges WHERE id = ?').get(collide.id) as Record<string, unknown>;
        return this.rowToGraphEdge(row);
      }

      this.db
        .prepare("UPDATE knowledge_graph_edges SET from_id = ?, to_id = ?, relation = ?, label = ?, weight = ?, origin = 'manual', updated_at = ? WHERE id = ?")
        .run(nextFrom, nextTo, nextRel, nextLabel, nextWeight, now, edgeId);
      const row = this.db.prepare('SELECT * FROM knowledge_graph_edges WHERE id = ?').get(edgeId) as Record<string, unknown>;
      return this.rowToGraphEdge(row);
    });
  }

  deleteGraphEdge(edgeId: string): boolean {
    if (!this.hasKnowledgeGraphTables()) return false;
    return Number(this.db.prepare('DELETE FROM knowledge_graph_edges WHERE id = ?').run(edgeId).changes) > 0;
  }

  /** 应用 AI 织网或重构结果（严格保留教师手动边与锁定节点坐标，并为新入网节点智能落位）。 */
  applyAiGraphWeave(
    subjectRaw: string,
    payload: {
      mode: 'incremental' | 'rebuild';
      nodeClusters?: readonly { id: string; cluster: string }[];
      edges?: readonly { fromId: string; toId: string; relation: KgRelation; label?: string; weight?: number }[];
      linkedIds?: readonly string[];
    },
  ): { clustersUpdated: number; edgesAdded: number; nodesLinked: number } {
    const subject = subjectOf(subjectRaw);
    if (!this.hasKnowledgeLibraryTables() || !this.hasKnowledgeGraphTables()) {
      return { clustersUpdated: 0, edgesAdded: 0, nodesLinked: 0 };
    }
    const now = this.now();

    return this.tx(() => {
      // 确保该学科全部知识点都在图谱节点表中
      this.db
        .prepare(
          `INSERT OR IGNORE INTO knowledge_graph_nodes (kp_id, subject, cluster, x, y, pinned_pos, status, updated_at)
           SELECT id, subject, '', NULL, NULL, 0, 'pending', ? FROM knowledge_library WHERE subject = ?`,
        )
        .run(now, subject);

      const allNodesBefore = this.queryGraphNodesRaw(subject);
      const nodeMap = new Map(allNodesBefore.map((n) => [n.id, n]));
      const targetIds = new Set(
        payload.mode === 'rebuild'
          ? allNodesBefore.map((n) => n.id)
          : (payload.linkedIds ?? []).filter((id) => nodeMap.has(id)),
      );

      if (payload.mode === 'rebuild') {
        // 重构模式仅清空 AI 边，保留全部教师手动边
        this.db.prepare("DELETE FROM knowledge_graph_edges WHERE subject = ? AND origin = 'ai'").run(subject);
      }

      // 1. 更新专题归属（增量模式不覆盖已有非待入网节点的自定义专题）
      let clustersUpdated = 0;
      const updCluster = this.db.prepare('UPDATE knowledge_graph_nodes SET cluster = ?, updated_at = ? WHERE kp_id = ?');
      for (const item of payload.nodeClusters ?? []) {
        const node = nodeMap.get(item.id);
        const cluster = str(item.cluster).trim().slice(0, 24);
        if (!node || !cluster) continue;
        if (payload.mode === 'incremental' && node.cluster.trim() && node.status === 'linked' && !targetIds.has(node.id)) {
          continue;
        }
        if (node.cluster !== cluster) {
          updCluster.run(cluster, now, node.id);
          node.cluster = cluster;
          clustersUpdated++;
        }
      }

      // 2. 写入 AI 推断的关系边（若同对节点之间已有手动边或已有 AI 边，不重复堆叠）
      const existingEdges = (
        this.db
          .prepare('SELECT from_id, to_id, relation, origin FROM knowledge_graph_edges WHERE subject = ?')
          .all(subject) as { from_id: string; to_id: string; relation: string; origin: string }[]
      );
      const pairKey = (a: string, b: string) => (a < b ? `${a}::${b}` : `${b}::${a}`);
      const occupiedPairs = new Set<string>(existingEdges.map((e) => pairKey(e.from_id, e.to_id)));

      const insEdge = this.db.prepare(
        `INSERT OR IGNORE INTO knowledge_graph_edges
           (id, subject, from_id, to_id, relation, label, weight, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'ai', ?, ?)`,
      );
      let edgesAdded = 0;
      for (const e of payload.edges ?? []) {
        if (!e || e.fromId === e.toId || !nodeMap.has(e.fromId) || !nodeMap.has(e.toId)) continue;
        const pk = pairKey(e.fromId, e.toId);
        if (occupiedPairs.has(pk)) continue;
        const rel = this.normalizeKgRelation(e.relation);
        const label = str(e.label).trim().slice(0, 20);
        const weight = Math.max(0.2, Math.min(2, Number.isFinite(e.weight) ? Number(e.weight) : 1));
        const eid = `kge_${now.toString(36)}_${randomBytes(4).toString('hex')}`;
        const r = insEdge.run(eid, subject, e.fromId, e.toId, rel, label, weight, now, now);
        if (Number(r.changes) > 0) {
          occupiedPairs.add(pk);
          edgesAdded++;
        }
      }

      // 3. 标记已入网状态
      let nodesLinked = 0;
      const markLinked = this.db.prepare("UPDATE knowledge_graph_nodes SET status = 'linked', updated_at = ? WHERE kp_id = ?");
      for (const id of targetIds) {
        nodesLinked += Number(markLinked.run(now, id).changes);
      }

      // 4. 更新节点坐标（重构模式全图分专题分层排布；增量模式只把新入网且未锁位的节点落到邻居/专题附近）
      const allNodesAfter = this.queryGraphNodesRaw(subject);
      const allEdgesAfter = (
        this.db
          .prepare('SELECT * FROM knowledge_graph_edges WHERE subject = ?')
          .all(subject) as Record<string, unknown>[]
      )
        .map((r) => this.rowToGraphEdge(r))
        .filter((e) => nodeMap.has(e.fromId) && nodeMap.has(e.toId));

      const updPos = this.db.prepare('UPDATE knowledge_graph_nodes SET x = ?, y = ?, updated_at = ? WHERE kp_id = ?');
      if (payload.mode === 'rebuild') {
        const layout = computeKnowledgeGraphLayout(allNodesAfter, allEdgesAfter, { respectPinned: true });
        for (const n of allNodesAfter) {
          if (n.pinnedPos && n.x !== null && n.y !== null) continue;
          const pos = layout.get(n.id);
          if (pos) updPos.run(pos.x, pos.y, now, n.id);
        }
      } else {
        const toPlace = allNodesAfter.filter((n) => !n.pinnedPos && (n.x === null || n.y === null || targetIds.has(n.id)));
        const toPlaceIds = new Set(toPlace.map((n) => n.id));
        const anchorNodes = allNodesAfter
          .filter((n) => !toPlaceIds.has(n.id) && n.x !== null && n.y !== null)
          .map((n) => ({ id: n.id, cluster: n.cluster, x: n.x as number, y: n.y as number }));

        if (anchorNodes.length === 0) {
          // 首次建图：全部节点一起分专题拓扑排版
          const layout = computeKnowledgeGraphLayout(allNodesAfter, allEdgesAfter, { respectPinned: true });
          for (const n of allNodesAfter) {
            if (n.pinnedPos && n.x !== null && n.y !== null) continue;
            const pos = layout.get(n.id);
            if (pos) updPos.run(pos.x, pos.y, now, n.id);
          }
        } else {
          for (const n of toPlace) {
            const pos = placeIncrementalNode(n, anchorNodes, allEdgesAfter);
            updPos.run(pos.x, pos.y, now, n.id);
            anchorNodes.push({ id: n.id, cluster: n.cluster, x: pos.x, y: pos.y });
          }
        }
      }

      return { clustersUpdated, edgesAdded, nodesLinked };
    });
  }

  /** 一键整理某学科知识图谱布局（默认释放锁定位置并整齐分专题拓扑重排）。 */
  autoLayoutKnowledgeGraph(subjectRaw?: string, respectPinned = false): KnowledgeGraphSnapshot {
    const subject = subjectOf(subjectRaw);
    if (!this.hasKnowledgeLibraryTables() || !this.hasKnowledgeGraphTables()) {
      return this.getKnowledgeGraph(subject);
    }
    const now = this.now();
    this.tx(() => {
      const nodes = this.queryGraphNodesRaw(subject);
      const nodeIds = new Set(nodes.map((n) => n.id));
      const edges = (
        this.db.prepare('SELECT * FROM knowledge_graph_edges WHERE subject = ?').all(subject) as Record<string, unknown>[]
      )
        .map((r) => this.rowToGraphEdge(r))
        .filter((e) => nodeIds.has(e.fromId) && nodeIds.has(e.toId));

      const layout = computeKnowledgeGraphLayout(nodes, edges, { respectPinned });
      const upd = this.db.prepare('UPDATE knowledge_graph_nodes SET x = ?, y = ?, pinned_pos = ?, updated_at = ? WHERE kp_id = ?');
      for (const n of nodes) {
        if (respectPinned && n.pinnedPos && n.x !== null && n.y !== null) continue;
        const pos = layout.get(n.id);
        if (pos) upd.run(pos.x, pos.y, respectPinned && n.pinnedPos ? 1 : 0, now, n.id);
      }
    });
    return this.getKnowledgeGraph(subject);
  }

  /** 统计同学科在题库/白板同题中共同出现的知识点对（供 AI 参考与无模型离线兜底连边）。 */
  listCooccurringKnowledgePairs(subjectRaw?: string, limit = 60): { pointA: string; pointB: string; count: number }[] {
    const subject = subjectOf(subjectRaw);
    const counts = new Map<string, { pointA: string; pointB: string; count: number }>();
    const bump = (a: string, b: string) => {
      if (!a || !b || a === b) return;
      const [p1, p2] = a < b ? [a, b] : [b, a];
      const key = `${p1}\0${p2}`;
      const prev = counts.get(key);
      if (prev) prev.count++;
      else counts.set(key, { pointA: p1, pointB: p2, count: 1 });
    };

    const bankRows = this.db
      .prepare(
        `SELECT k.question_id, k.point
         FROM bank_question_kps k
         JOIN bank_questions q ON q.id = k.question_id
         WHERE q.subject = ?`,
      )
      .all(subject) as { question_id: string; point: string }[];
    const byBankQ = new Map<string, string[]>();
    for (const r of bankRows) {
      const arr = byBankQ.get(r.question_id) ?? [];
      arr.push(r.point);
      byBankQ.set(r.question_id, arr);
    }
    for (const pts of byBankQ.values()) {
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) bump(pts[i], pts[j]);
      }
    }

    const cardRows = this.db
      .prepare(
        `SELECT kp.board_id, kp.card_id, kp.point
         FROM knowledge_points kp
         JOIN boards b ON b.id = kp.board_id
         WHERE COALESCE(b.subject, 'math') = ?`,
      )
      .all(subject) as { board_id: string; card_id: string; point: string }[];
    const byCard = new Map<string, string[]>();
    for (const r of cardRows) {
      const key = `${r.board_id}::${r.card_id}`;
      const arr = byCard.get(key) ?? [];
      arr.push(r.point);
      byCard.set(key, arr);
    }
    for (const pts of byCard.values()) {
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) bump(pts[i], pts[j]);
      }
    }

    return [...counts.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, Math.max(1, limit));
  }

  /** 更新单白板知识点（改名或改学段；改名撞重时自动合并）。 */
  updateBoardKnowledge(boardId: string, oldPoint: string, patch: { point?: string; grade?: string }): boolean {
    if (!this.hasKnowledgeLibraryTables()) return false;
    const normKey = (s: string) => s.toLowerCase().replace(/\s+/g, '');
    const oldKey = normKey(oldPoint);
    const nextPoint = patch.point !== undefined ? cleanKnowledgePoint(patch.point) : cleanKnowledgePoint(oldPoint);
    if (!nextPoint) return false;
    const nextKey = normKey(nextPoint);
    const now = Date.now();
    return this.tx(() => {
      const cur = this.db
        .prepare('SELECT subject, grade, source, created_at FROM board_knowledge_library WHERE board_id = ? AND norm_key = ?')
        .get(boardId, oldKey) as Record<string, unknown> | undefined;
      const nextGrade = patch.grade !== undefined ? str(patch.grade).slice(0, 20) : String(cur?.grade ?? '');
      if (!cur) {
        const b = this.db.prepare('SELECT subject FROM boards WHERE id = ?').get(boardId) as { subject?: string } | undefined;
        this.db
          .prepare(
            `INSERT OR REPLACE INTO board_knowledge_library (board_id, point, norm_key, subject, grade, source, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'manual', ?, ?)`,
          )
          .run(boardId, nextPoint, nextKey, subjectOf(b?.subject), nextGrade, now, now);
        return true;
      }
      if (nextKey !== oldKey) {
        this.db.prepare('DELETE FROM board_knowledge_library WHERE board_id = ? AND norm_key = ?').run(boardId, oldKey);
        this.db
          .prepare(
            `INSERT OR REPLACE INTO board_knowledge_library (board_id, point, norm_key, subject, grade, source, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(boardId, nextPoint, nextKey, String(cur.subject), nextGrade, String(cur.source), Number(cur.created_at), now);
      } else {
        this.db
          .prepare('UPDATE board_knowledge_library SET point = ?, grade = ?, updated_at = ? WHERE board_id = ? AND norm_key = ?')
          .run(nextPoint, nextGrade, now, boardId, oldKey);
      }
      return true;
    });
  }

  deleteBoardKnowledge(boardId: string, points: readonly string[]): number {
    if (!this.hasKnowledgeLibraryTables() || !points.length) return 0;
    const normKey = (s: string) => s.toLowerCase().replace(/\s+/g, '');
    return this.tx(() => {
      let deleted = 0;
      const del = this.db.prepare('DELETE FROM board_knowledge_library WHERE board_id = ? AND norm_key = ?');
      for (const p of points) {
        deleted += Number(del.run(boardId, normKey(p)).changes);
      }
      return deleted;
    });
  }

  private insertBoardRow(b: Record<string, unknown>, now: number) {
    this.db
      .prepare('INSERT INTO boards (id, title, data, revision, element_count, card_count, created_at, updated_at, subject) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)')
      .run(String(b.id), str(b.title), JSON.stringify(b), Array.isArray(b.elements) ? b.elements.length : 0, Array.isArray(b.cards) ? b.cards.length : 0, num(b.createdAt, now), num(b.updatedAt, now), inferBoardSubject(b));
    this.indexKnowledge(String(b.id), b);
  }

  private maybeHistory(id: string, cur: { title: string; data: string; revision: number }, now: number, reason: string) {
    const last = this.db.prepare('SELECT saved_at FROM board_history WHERE board_id = ? ORDER BY saved_at DESC, id DESC LIMIT 1').get(id) as { saved_at: number } | undefined;
    if (last && now - Number(last.saved_at) < this.historyMinGapMs && reason === 'autosave') return;
    this.db.prepare('INSERT INTO board_history (board_id, revision, title, data, saved_at, reason) VALUES (?, ?, ?, ?, ?, ?)').run(id, Number(cur.revision), cur.title, cur.data, now, reason);
    this.db
      .prepare('DELETE FROM board_history WHERE board_id = ? AND id NOT IN (SELECT id FROM board_history WHERE board_id = ? ORDER BY saved_at DESC, id DESC LIMIT ?)')
      .run(id, id, this.historyKeep);
  }

  deleteBoard(id: string): boolean {
    if (this.hasKnowledgeLibraryTables()) {
      this.db.prepare('DELETE FROM board_knowledge_library WHERE board_id = ?').run(id);
    }
    return Number(this.db.prepare('DELETE FROM boards WHERE id = ?').run(id).changes) > 0;
  }

  boardHistory(id: string): { id: number; revision: number; title: string; savedAt: number; reason: string }[] {
    return (this.db.prepare('SELECT id, revision, title, saved_at, reason FROM board_history WHERE board_id = ? ORDER BY saved_at DESC, id DESC').all(id) as Record<string, unknown>[]).map((r) => ({
      id: Number(r.id),
      revision: Number(r.revision),
      title: String(r.title),
      savedAt: Number(r.saved_at),
      reason: String(r.reason),
    }));
  }

  historyEntry(boardId: string, hid: number): unknown | null {
    const r = this.db.prepare('SELECT data FROM board_history WHERE board_id = ? AND id = ?').get(boardId, hid) as { data: string } | undefined;
    return r ? JSON.parse(r.data) : null;
  }

  // ---------------- 试卷 ----------------
  listPapers(): unknown[] {
    return (this.db.prepare('SELECT data, revision FROM papers ORDER BY updated_at DESC').all() as { data: string; revision: number }[]).map((r) => JSON.parse(r.data));
  }

  getPaper(id: string): { paper: unknown; revision: number } | null {
    const r = this.db.prepare('SELECT data, revision FROM papers WHERE id = ?').get(id) as { data: string; revision: number } | undefined;
    return r ? { paper: JSON.parse(r.data), revision: Number(r.revision) } : null;
  }

  putPaper(paper: unknown, opts: { baseRevision?: number | null; onConflict?: 'reject' | 'keep-both' } = {}): PutResult {
    if (!validPaper(paper)) throw new RepoError('INVALID', '不是有效的试卷数据');
    const now = this.now();
    const updatedAt = num(paper.updatedAt, now);
    return this.tx(() => {
      const cur = this.db.prepare('SELECT title, data, revision, updated_at FROM papers WHERE id = ?').get(paper.id) as { title: string; data: string; revision: number; updated_at: number } | undefined;
      let conflictCopy: { id: string; title: string } | undefined;
      if (cur && opts.baseRevision != null && opts.baseRevision !== Number(cur.revision)) {
        if (opts.onConflict !== 'keep-both') return { ok: false as const, conflict: { revision: Number(cur.revision), updatedAt: Number(cur.updated_at) } };
        const copyId = `p_${randomBytes(6).toString('hex')}`;
        const title = `${cur.title || '未命名试卷'}（冲突保留 ${stamp(now)}）`.slice(0, 120);
        const data = { ...JSON.parse(cur.data), id: copyId, title };
        this.db.prepare('INSERT INTO papers (id, title, data, revision, item_count, updated_at) VALUES (?, ?, ?, 1, ?, ?)').run(copyId, title, JSON.stringify(data), Array.isArray(data.items) ? data.items.length : 0, now);
        conflictCopy = { id: copyId, title };
      }
      const revision = cur ? Number(cur.revision) + 1 : 1;
      this.db
        .prepare(
          `INSERT INTO papers (id, title, data, revision, item_count, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET title = excluded.title, data = excluded.data, revision = excluded.revision, item_count = excluded.item_count, updated_at = excluded.updated_at`,
        )
        .run(paper.id, str(paper.title), JSON.stringify(paper), revision, Array.isArray(paper.items) ? paper.items.length : 0, updatedAt);
      return { ok: true as const, revision, updatedAt, ...(conflictCopy ? { conflictCopy } : {}) };
    });
  }

  deletePaper(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM papers WHERE id = ?').run(id).changes) > 0;
  }

  // ---------------- 元数据 / 快照 ----------------
  getMeta(key: string): unknown {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return r ? JSON.parse(r.value) : undefined;
  }
  setMeta(key: string, value: unknown) {
    if (value === undefined) this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }
  getSnapshot(hash: string): string | undefined {
    const r = this.db.prepare('SELECT data FROM snapshots WHERE hash = ?').get(hash) as { data: string } | undefined;
    return r?.data;
  }
  putSnapshot(hash: string, data: string) {
    this.db.prepare('INSERT INTO snapshots (hash, data, created_at) VALUES (?, ?, ?) ON CONFLICT(hash) DO NOTHING').run(hash, data, this.now());
  }

  // ---------------- 资源 ----------------
  /** 资源内容不可变（id 唯一对应一张图）：已存在则不覆盖，返回 'exists'。 */
  putAsset(a: AssetInput): 'created' | 'exists' {
    if (!ASSET_ID_RE.test(a.id)) throw new RepoError('INVALID', '资源 id 无效');
    if (!/^image\/(png|jpeg|webp|gif)$/.test(a.mime)) throw new RepoError('INVALID', '只接受位图资源');
    const r = this.db
      .prepare('INSERT INTO assets (id, mime, width, height, bytes, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
      .run(a.id, a.mime, Math.max(0, Math.round(a.width) || 0), Math.max(0, Math.round(a.height) || 0), a.bytes ?? a.data.byteLength, a.data, a.createdAt ?? this.now());
    return Number(r.changes) > 0 ? 'created' : 'exists';
  }
  getAsset(id: string): { id: string; mime: string; width: number; height: number; bytes: number; createdAt: number; data: Uint8Array } | null {
    const r = this.db.prepare('SELECT * FROM assets WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return { id: String(r.id), mime: String(r.mime), width: Number(r.width), height: Number(r.height), bytes: Number(r.bytes), createdAt: Number(r.created_at), data: r.data as Uint8Array };
  }
  listAssetIds(): string[] {
    return (this.db.prepare('SELECT id FROM assets ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  }
  hasAssets(ids: string[]): Set<string> {
    const out = new Set<string>();
    const q = this.db.prepare('SELECT 1 AS x FROM assets WHERE id = ?');
    for (const id of ids) if (q.get(id)) out.add(id);
    return out;
  }
  deleteAsset(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM assets WHERE id = ?').run(id).changes) > 0;
  }

  // ---------------- 导入（浏览器 IndexedDB → SQLite） ----------------
  importBundle(b: ImportBundle): ImportSummary {
    if (!ID_RE.test(b.importId)) throw new RepoError('INVALID', '导入 id 无效');
    return this.tx(() => {
      const prev = this.db.prepare('SELECT summary FROM imports WHERE id = ?').get(b.importId) as { summary: string } | undefined;
      if (prev) return { ...(JSON.parse(prev.summary) as ImportSummary), replayed: true };
      const s: ImportSummary = { replayed: false, boards: { added: 0, updated: 0, kept: 0, invalid: 0 }, papers: { added: 0, updated: 0, kept: 0, invalid: 0 }, meta: 0, snapshots: 0 };
      for (const raw of b.boards ?? []) {
        if (!validBoard(raw)) {
          s.boards.invalid++;
          continue;
        }
        const cur = this.db.prepare('SELECT updated_at FROM boards WHERE id = ?').get(raw.id) as { updated_at: number } | undefined;
        if (cur && Number(cur.updated_at) >= num(raw.updatedAt, 0)) {
          s.boards.kept++;
          continue;
        }
        this.putBoard(raw, { reason: 'import' });
        if (cur) s.boards.updated++;
        else s.boards.added++;
      }
      for (const raw of b.papers ?? []) {
        if (!validPaper(raw)) {
          s.papers.invalid++;
          continue;
        }
        const cur = this.db.prepare('SELECT updated_at FROM papers WHERE id = ?').get(raw.id) as { updated_at: number } | undefined;
        if (cur && Number(cur.updated_at) >= num(raw.updatedAt, 0)) {
          s.papers.kept++;
          continue;
        }
        this.putPaper(raw);
        if (cur) s.papers.updated++;
        else s.papers.added++;
      }
      // 元数据（上次打开的板书 / 试卷）只在服务器还没有时采用
      for (const [k, v] of Object.entries(b.meta ?? {})) {
        if (this.getMeta(k) !== undefined || v === undefined) continue;
        this.setMeta(k, v);
        s.meta++;
      }
      for (const sn of b.snapshots ?? []) {
        if (typeof sn?.hash !== 'string' || typeof sn.data !== 'string' || !/^[\w-]{1,128}$/.test(sn.hash)) continue;
        this.putSnapshot(sn.hash, sn.data);
        s.snapshots++;
      }
      this.db.prepare('INSERT INTO imports (id, device, at, summary) VALUES (?, ?, ?, ?)').run(b.importId, str(b.device).slice(0, 80), this.now(), JSON.stringify(s));
      return s;
    });
  }

  listImports(): { id: string; device: string; at: number; summary: ImportSummary }[] {
    return (this.db.prepare('SELECT * FROM imports ORDER BY at DESC').all() as Record<string, unknown>[]).map((r) => ({ id: String(r.id), device: String(r.device), at: Number(r.at), summary: JSON.parse(String(r.summary)) }));
  }

  // ---------------- 题库 ----------------
  private rowToBank(r: Record<string, unknown>): BankQuestionRecord {
    return {
      id: String(r.id),
      origin: r.origin === 'ai' ? 'ai' : 'own',
      subject: String(r.subject ?? 'math'),
      grade: String(r.grade ?? ''),
      type: String(r.type ?? '单选'),
      difficulty: String(r.difficulty ?? '中等'),
      reviewed: Number(r.reviewed) === 1,
      tags: JSON.parse(String(r.tags_json ?? '[]')) as string[],
      source: JSON.parse(String(r.source_json ?? '{}')) as Record<string, unknown>,
      question: JSON.parse(String(r.question_json)) as Record<string, unknown>,
      usageCount: Number(r.usage_count ?? 0),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private normalizeTags(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const t = item.trim().slice(0, 20);
      if (!t || seen.has(t)) continue;
      seen.add(t);
      out.push(t);
      if (out.length >= 10) break;
    }
    return out;
  }

  listBank(q: BankQuery = {}): BankListResult {
    const conds: string[] = [];
    const args: (string | number)[] = [];
    if (q.origin === 'own' || q.origin === 'ai') {
      conds.push('b.origin = ?');
      args.push(q.origin);
    }
    if (q.subject) {
      conds.push('b.subject = ?');
      args.push(subjectOf(q.subject));
    }
    if (q.grade) {
      conds.push('b.grade = ?');
      args.push(q.grade.trim());
    }
    if (q.type) {
      conds.push('b.type = ?');
      args.push(q.type.trim());
    }
    if (q.difficulty) {
      conds.push('b.difficulty = ?');
      args.push(q.difficulty.trim());
    }
    if (q.reviewedOnly) conds.push('b.reviewed = 1');
    if (q.unreviewedOnly) conds.push('b.reviewed = 0');
    if (q.batchId) {
      conds.push('b.batch_id = ?');
      args.push(q.batchId.trim());
    }
    if (q.kp) {
      conds.push('EXISTS (SELECT 1 FROM bank_question_kps k WHERE k.question_id = b.id AND k.point = ?)');
      args.push(q.kp.trim());
    }
    if (q.tag) {
      conds.push('EXISTS (SELECT 1 FROM bank_question_tags t WHERE t.question_id = b.id AND t.tag = ?)');
      args.push(q.tag.trim());
    }
    if (q.q && q.q.trim()) {
      const kw = `%${q.q.trim().replace(/[%_]/g, '')}%`;
      conds.push('(b.stem LIKE ? OR b.tags_json LIKE ? OR EXISTS (SELECT 1 FROM bank_question_kps k WHERE k.question_id = b.id AND k.point LIKE ?))');
      args.push(kw, kw, kw);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Math.floor(q.limit ?? 100)));
    const offset = Math.max(0, Math.floor(q.offset ?? 0));
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM bank_questions b ${where}`).get(...args) as { n: number }).n);
    const rows = this.db.prepare(`SELECT b.* FROM bank_questions b ${where} ORDER BY b.updated_at DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as Record<string, unknown>[];
    const tags = (this.db.prepare('SELECT tag, COUNT(*) AS n FROM bank_question_tags GROUP BY tag ORDER BY n DESC, tag LIMIT 60').all() as { tag: string }[]).map((r) => r.tag);
    const knowledgePoints = (this.db.prepare('SELECT point, COUNT(*) AS n FROM bank_question_kps GROUP BY point ORDER BY n DESC, point LIMIT 80').all() as { point: string }[]).map((r) => r.point);
    const gradeOrder = ['一年级', '二年级', '三年级', '四年级', '五年级', '六年级', '小升初', '七年级', '八年级', '九年级', '初中', '高一', '高二', '高三', '高中'];
    const gradeRows = this.db
      .prepare("SELECT grade, COUNT(*) AS n FROM bank_questions WHERE grade != '' GROUP BY grade ORDER BY n DESC, grade LIMIT 40")
      .all() as { grade: string; n: number }[];
    const grades = gradeRows
      .map((r) => r.grade)
      .sort((a, b) => {
        const ia = gradeOrder.indexOf(a);
        const ib = gradeOrder.indexOf(b);
        if (ia >= 0 && ib >= 0) return ia - ib;
        if (ia >= 0) return -1;
        if (ib >= 0) return 1;
        return a.localeCompare(b, 'zh-CN');
      });
    return { items: rows.map((r) => this.rowToBank(r)), total, tags, knowledgePoints, grades };
  }

  getBankQuestion(id: string): BankQuestionRecord | null {
    const r = this.db.prepare('SELECT * FROM bank_questions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.rowToBank(r) : null;
  }

  getBankQuestionsByIds(ids: string[]): BankQuestionRecord[] {
    const out: BankQuestionRecord[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (!ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      const q = this.getBankQuestion(id);
      if (q) out.push(q);
    }
    return out;
  }

  putBankQuestion(raw: unknown): { id: string; created: boolean; updatedAt: number } {
    if (!isObj(raw) || typeof raw.id !== 'string' || !ID_RE.test(raw.id) || !isObj(raw.question)) {
      throw new RepoError('INVALID', '不是有效的题库题目数据');
    }
    const qObj = raw.question;
    const stem = str(qObj.stem).trim();
    if (!stem) throw new RepoError('INVALID', '题干不能为空');
    const now = this.now();
    const origin: BankOrigin = raw.origin === 'ai' ? 'ai' : 'own';
    const subject = subjectOf(typeof raw.subject === 'string' ? raw.subject : undefined);
    const grade = str(raw.grade).trim().slice(0, 20);
    const type = str(qObj.type || raw.type || '单选').trim().slice(0, 20) || '单选';
    const difficulty = str(raw.difficulty || '中等').trim().slice(0, 20) || '中等';
    const reviewed = Boolean(raw.reviewed) ? 1 : 0;
    const tags = this.normalizeTags(raw.tags);
    const source = isObj(raw.source) ? raw.source : {};
    const batchId = typeof source.batchId === 'string' ? source.batchId.slice(0, 120) : typeof raw.batchId === 'string' ? raw.batchId.slice(0, 120) : '';
    const kps = normalizeKnowledgePoints(qObj.knowledgePoints, 6);
    const questionClean = { ...qObj, type, stem, knowledgePoints: kps };
    const optionsForHash = Array.isArray(qObj.options) ? (qObj.options as { text?: unknown }[]) : [];
    const contentHash = computeBankContentHash(stem, optionsForHash);
    const createdAt = num(raw.createdAt, now);
    const updatedAt = num(raw.updatedAt, now);

    return this.tx(() => {
      const prev = this.db.prepare('SELECT created_at, usage_count FROM bank_questions WHERE id = ?').get(raw.id as string) as { created_at: number; usage_count: number } | undefined;
      const usageCount = prev ? Number(prev.usage_count) : Math.max(0, Math.floor(num(raw.usageCount, 0)));
      const finalCreatedAt = prev ? Number(prev.created_at) : createdAt;
      this.db
        .prepare(
          `INSERT INTO bank_questions (id, origin, subject, grade, type, difficulty, stem, reviewed, tags_json, source_json, question_json, usage_count, created_at, updated_at, batch_id, content_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             origin = excluded.origin, subject = excluded.subject, grade = excluded.grade, type = excluded.type, difficulty = excluded.difficulty,
             stem = excluded.stem, reviewed = excluded.reviewed, tags_json = excluded.tags_json, source_json = excluded.source_json,
             question_json = excluded.question_json, updated_at = excluded.updated_at, batch_id = excluded.batch_id, content_hash = excluded.content_hash`,
        )
        .run(
          raw.id as string,
          origin,
          subject,
          grade,
          type,
          difficulty,
          stem.slice(0, 3000),
          reviewed,
          JSON.stringify(tags),
          JSON.stringify(source),
          JSON.stringify(questionClean),
          usageCount,
          finalCreatedAt,
          updatedAt,
          batchId,
          contentHash,
        );
      this.db.prepare('DELETE FROM bank_question_kps WHERE question_id = ?').run(raw.id as string);
      const insKp = this.db.prepare('INSERT OR IGNORE INTO bank_question_kps (question_id, point) VALUES (?, ?)');
      for (const kp of kps) insKp.run(raw.id as string, kp);
      const addedBankKpIds: string[] = [];
      if (kps.length && this.hasKnowledgeLibraryTables()) {
        const normKey = (s: string) => s.toLowerCase().replace(/\s+/g, '');
        const findG = this.db.prepare('SELECT id FROM knowledge_library WHERE subject = ? AND norm_key = ?');
        const insG = this.db.prepare(
          `INSERT INTO knowledge_library
             (id, point, norm_key, subject, grade, source, note, pinned, usage_count, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'bank', '', 0, 1, ?, ?)`,
        );
        const updG = this.db.prepare(
          `UPDATE knowledge_library
           SET grade = CASE WHEN grade = '' THEN ? ELSE grade END,
               updated_at = ?
           WHERE id = ?`,
        );
        for (const kp of kps) {
          const k = normKey(kp);
          const ex = findG.get(subject, k) as { id: string } | undefined;
          if (ex) {
            updG.run(grade, updatedAt, ex.id);
            this.ensureGraphNodeRow(ex.id, subject, updatedAt);
          } else {
            const kpId = `kp_${updatedAt.toString(36)}_${randomBytes(4).toString('hex')}`;
            insG.run(kpId, kp, k, subject, grade, updatedAt, updatedAt);
            this.ensureGraphNodeRow(kpId, subject, updatedAt);
            addedBankKpIds.push(kpId);
          }
        }
      }

      this.db.prepare('DELETE FROM bank_question_tags WHERE question_id = ?').run(raw.id as string);
      const insTag = this.db.prepare('INSERT OR IGNORE INTO bank_question_tags (question_id, tag) VALUES (?, ?)');
      for (const tag of tags) insTag.run(raw.id as string, tag);
      for (const kpId of addedBankKpIds) this.queueKnowledgeAdded(subject, kpId);
      return { id: raw.id as string, created: !prev, updatedAt };
    });
  }

  bulkPutBankQuestions(docs: unknown[]): { added: number; updated: number; invalid: number } {
    return this.tx(() => {
      let added = 0;
      let updated = 0;
      let invalid = 0;
      for (const d of docs) {
        try {
          const r = this.putBankQuestion(d);
          if (r.created) added++;
          else updated++;
        } catch {
          invalid++;
        }
      }
      return { added, updated, invalid };
    });
  }

  deleteBankQuestion(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM bank_questions WHERE id = ?').run(id).changes) > 0;
  }

  bumpBankUsage(ids: string[]) {
    if (!ids.length) return;
    this.tx(() => {
      const stmt = this.db.prepare('UPDATE bank_questions SET usage_count = usage_count + 1 WHERE id = ?');
      for (const id of new Set(ids)) {
        if (ID_RE.test(id)) stmt.run(id);
      }
    });
  }

  findBankReferences(opts: { origin?: BankOrigin; subject?: string; grade?: string; points?: string[]; type?: string; difficulty?: string; excludeIds?: string[]; reviewedOnly?: boolean; limit?: number }): BankQuestionRecord[] {
    const subject = subjectOf(opts.subject);
    const exclude = new Set(opts.excludeIds ?? []);
    const targetPoints = new Set(normalizeKnowledgePoints(opts.points ?? [], 8).map((p) => p.toLowerCase()));
    const limit = Math.max(1, Math.min(5, Math.floor(opts.limit ?? 3)));
    const conds = ['subject = ?'];
    const args: (string | number)[] = [subject];
    if (opts.reviewedOnly) conds.push('reviewed = 1');
    if (opts.origin === 'own' || opts.origin === 'ai') {
      conds.push('origin = ?');
      args.push(opts.origin);
    }
    const rows = this.db.prepare(`SELECT * FROM bank_questions WHERE ${conds.join(' AND ')} ORDER BY updated_at DESC LIMIT 300`).all(...args) as Record<string, unknown>[];

    const scored: { rec: BankQuestionRecord; score: number }[] = [];
    for (let i = 0; i < rows.length; i++) {
      const rec = this.rowToBank(rows[i]);
      if (exclude.has(rec.id)) continue;
      const kps = normalizeKnowledgePoints(rec.question.knowledgePoints, 6).map((p) => p.toLowerCase());
      let kpHits = 0;
      if (targetPoints.size) {
        for (const k of kps) {
          if (targetPoints.has(k) || [...targetPoints].some((tp) => k.includes(tp) || tp.includes(k))) kpHits++;
        }
      }
      // 若指定了知识点但完全没命中且候选池够多，仍给较低分作为兜底，但优先排后
      let score = kpHits * 10;
      if (opts.type && rec.type === opts.type) score += 4;
      if (opts.difficulty && rec.difficulty === opts.difficulty) score += 2;
      if (opts.grade && rec.grade && rec.grade === opts.grade.trim()) score += 2;
      if (rec.reviewed) score += 2;
      if (!opts.origin && rec.origin === 'own') score += 3;
      // 新近度微调（越新越靠前，范围 0~0.5）
      score += Math.max(0, 0.5 - i * 0.001);
      scored.push({ rec, score });
    }
    scored.sort((a, b) => b.score - a.score);
    // 如果指定了知识点，优先返回至少命中 1 个知识点的；完全没有命中时再兜底
    const matched = targetPoints.size ? scored.filter((s) => s.score >= 10) : scored;
    return (matched.length ? matched : scored).slice(0, limit).map((s) => s.rec);
  }

  pickBankForPlan(opts: { origin?: BankOrigin; subject?: string; grade?: string; points?: string[]; types: string[]; typeMix?: Record<string, number>; difficulty?: string; count: number; reviewedOnly?: boolean; excludeIds?: string[] }): BankPickResult {
    const count = Math.max(1, Math.min(20, Math.floor(opts.count)));
    const fallbackType = (opts.types[0] || '单选') as MixType;
    const plan = resolveTypePlan({ type: fallbackType, types: opts.types, typeMix: opts.typeMix, count }, count);
    const exclude = new Set(opts.excludeIds ?? []);
    const picked: BankQuestionRecord[] = [];
    const missingTypes: string[] = [];

    for (const expectedType of plan) {
      const cands = this.findBankReferences({
        origin: opts.origin,
        subject: opts.subject,
        grade: opts.grade,
        points: opts.points,
        type: expectedType,
        difficulty: opts.difficulty,
        excludeIds: [...exclude],
        reviewedOnly: opts.reviewedOnly,
        limit: 5,
      });
      // 必须严格匹配题型才算原题抽中；若指定了知识点，尽量要求命中知识点（或题库无知识点过滤）
      const hit = cands.find((c) => {
        if (c.type !== expectedType) return false;
        if (!opts.points?.length) return true;
        const kps = normalizeKnowledgePoints(c.question.knowledgePoints, 6).map((p) => p.toLowerCase());
        return opts.points.some((tp) => {
          const t = tp.toLowerCase();
          return kps.some((k) => k === t || k.includes(t) || t.includes(k));
        });
      });
      if (hit) {
        picked.push(hit);
        exclude.add(hit.id);
      } else {
        missingTypes.push(expectedType);
      }
    }

    const refSet = new Set<string>(picked.map((p) => p.id));
    if (refSet.size < 3) {
      const extraRefs = this.findBankReferences({
        subject: opts.subject,
        grade: opts.grade,
        points: opts.points,
        difficulty: opts.difficulty,
        excludeIds: [...refSet],
        limit: 3 - refSet.size,
      });
      for (const r of extraRefs) refSet.add(r.id);
    }

    return { picked, missingTypes, referenceIds: [...refSet] };
  }

  bankAssetIds(): string[] {
    const rows = this.db.prepare('SELECT question_json FROM bank_questions').all() as { question_json: string }[];
    const ids = new Set<string>();
    for (const r of rows) {
      try {
        const q = JSON.parse(r.question_json) as { figure?: { image?: { assetId?: unknown } }; analysisFigure?: { image?: { assetId?: unknown } } };
        const f1 = q?.figure?.image?.assetId;
        const f2 = q?.analysisFigure?.image?.assetId;
        if (typeof f1 === 'string' && f1) ids.add(f1);
        if (typeof f2 === 'string' && f2) ids.add(f2);
      } catch {
        /* 跳过损坏行 */
      }
    }
    return [...ids];
  }

  // ==================== 题库文件夹批量导入与断点续读 ====================

  private rowToImportJob(r: Record<string, unknown>): BankImportJobRecord {
    return {
      id: String(r.id),
      sourceMode: (r.source_mode === 'browser_upload' ? 'browser_upload' : 'local_dir') as BankImportSourceMode,
      rootPath: String(r.root_path ?? ''),
      folderName: String(r.folder_name ?? ''),
      folderFingerprint: String(r.folder_fingerprint ?? ''),
      status: String(r.status ?? 'ready') as BankImportJobStatus,
      config: JSON.parse(String(r.config_json ?? '{}')) as BankImportConfig,
      stats: JSON.parse(String(r.stats_json ?? '{}')) as BankImportStats,
      lastError: String(r.last_error ?? ''),
      createdAt: Number(r.created_at ?? 0),
      updatedAt: Number(r.updated_at ?? 0),
    };
  }

  private rowToImportItem(r: Record<string, unknown>): BankImportItemRecord {
    return {
      id: String(r.id),
      jobId: String(r.job_id),
      relPath: String(r.rel_path ?? ''),
      fileHash: String(r.file_hash ?? ''),
      fileType: String(r.file_type ?? 'text') as BankImportFileType,
      fileSize: Number(r.file_size ?? 0),
      mtimeMs: Number(r.mtime_ms ?? 0),
      selected: Boolean(r.selected),
      status: String(r.status ?? 'pending') as BankImportItemStatus,
      chunkTotal: Math.max(1, Number(r.chunk_total ?? 1)),
      chunkDone: Math.max(0, Number(r.chunk_done ?? 0)),
      inferredMeta: JSON.parse(String(r.inferred_meta_json ?? '{}')) as BankImportInferredMeta,
      extractedCount: Number(r.extracted_count ?? 0),
      importedCount: Number(r.imported_count ?? 0),
      duplicateCount: Number(r.duplicate_count ?? 0),
      errorCode: String(r.error_code ?? ''),
      errorMessage: String(r.error_message ?? ''),
      retryCount: Number(r.retry_count ?? 0),
      updatedAt: Number(r.updated_at ?? 0),
    };
  }

  private hasImportTables(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bank_import_jobs'").get());
  }

  /** 查找历史已成功导入的文件哈希集合（按相对路径或全局文件内容匹配，用于增量重扫跳过）。 */
  findCompletedImportFileHashes(folderFingerprint?: string): { byRelPath: Map<string, string>; hashes: Set<string> } {
    const byRelPath = new Map<string, string>();
    const hashes = new Set<string>();
    if (!this.hasImportTables()) return { byRelPath, hashes };
    const rows = folderFingerprint
      ? (this.db
          .prepare(
            `SELECT i.rel_path, i.file_hash FROM bank_import_items i
             JOIN bank_import_jobs j ON j.id = i.job_id
             WHERE i.status = 'done' AND i.file_hash != '' AND j.folder_fingerprint = ?`,
          )
          .all(folderFingerprint) as { rel_path: string; file_hash: string }[])
      : (this.db
          .prepare(
            `SELECT i.rel_path, i.file_hash FROM bank_import_items i
             JOIN bank_import_jobs j ON j.id = i.job_id
             WHERE i.status = 'done' AND i.file_hash != ''`,
          )
          .all() as { rel_path: string; file_hash: string }[]);
    for (const r of rows) {
      if (r.file_hash) {
        byRelPath.set(r.rel_path, r.file_hash);
        hashes.add(r.file_hash);
      }
    }
    return { byRelPath, hashes };
  }

  recomputeBankImportStats(jobId: string): BankImportStats {
    const items = this.listBankImportItems(jobId);
    const stats: BankImportStats = {
      totalFiles: items.length,
      selectedFiles: 0,
      doneFiles: 0,
      skippedFiles: 0,
      failedFiles: 0,
      pendingFiles: 0,
      processingFiles: 0,
      totalChunks: 0,
      doneChunks: 0,
      extractedQuestions: 0,
      importedQuestions: 0,
      duplicateQuestions: 0,
      needsFigureQuestions: 0,
      unreviewedQuestions: 0,
    };
    for (const it of items) {
      if (it.selected) stats.selectedFiles++;
      if (it.status === 'done') stats.doneFiles++;
      else if (it.status === 'skipped') stats.skippedFiles++;
      else if (it.status === 'failed') stats.failedFiles++;
      else if (it.status === 'processing') stats.processingFiles++;
      else stats.pendingFiles++;
      if (it.selected && it.status !== 'skipped') {
        stats.totalChunks += Math.max(1, it.chunkTotal);
        stats.doneChunks += Math.min(Math.max(1, it.chunkTotal), Math.max(0, it.chunkDone));
      }
      stats.extractedQuestions += it.extractedCount;
      stats.importedQuestions += it.importedCount;
      stats.duplicateQuestions += it.duplicateCount;
    }
    const qRows = this.db
      .prepare('SELECT reviewed, question_json FROM bank_questions WHERE batch_id = ?')
      .all(jobId) as { reviewed: number; question_json: string }[];
    for (const r of qRows) {
      if (!r.reviewed) stats.unreviewedQuestions++;
      try {
        const q = JSON.parse(r.question_json) as { needsFigure?: boolean; figure?: { required?: boolean; image?: unknown } };
        if ((q.needsFigure || q.figure?.required) && !q.figure?.image) stats.needsFigureQuestions++;
      } catch {
        /* ignore */
      }
    }
    const now = this.now();
    this.db.prepare('UPDATE bank_import_jobs SET stats_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(stats), now, jobId);
    return stats;
  }

  createBankImportJob(
    input: {
      id: string;
      sourceMode: BankImportSourceMode;
      rootPath: string;
      folderName: string;
      folderFingerprint: string;
      status?: BankImportJobStatus;
      config: BankImportConfig;
    },
    items: {
      id: string;
      relPath: string;
      fileHash: string;
      fileType: BankImportFileType;
      fileSize: number;
      mtimeMs: number;
      selected: boolean;
      status: BankImportItemStatus;
      chunkTotal?: number;
      inferredMeta: BankImportInferredMeta;
    }[],
  ): BankImportJobRecord {
    const now = this.now();
    return this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO bank_import_jobs (id, source_mode, root_path, folder_name, folder_fingerprint, status, config_json, stats_json, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, '{}', '', ?, ?)`,
        )
        .run(
          input.id,
          input.sourceMode,
          input.rootPath,
          input.folderName,
          input.folderFingerprint,
          input.status ?? 'ready',
          JSON.stringify(input.config),
          now,
          now,
        );
      const ins = this.db.prepare(
        `INSERT INTO bank_import_items
          (id, job_id, rel_path, file_hash, file_type, file_size, mtime_ms, selected, status, chunk_total, chunk_done, inferred_meta_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      );
      for (const it of items) {
        ins.run(
          it.id,
          input.id,
          it.relPath,
          it.fileHash,
          it.fileType,
          it.fileSize,
          it.mtimeMs,
          it.selected ? 1 : 0,
          it.status,
          Math.max(1, it.chunkTotal ?? 1),
          JSON.stringify(it.inferredMeta),
          now,
        );
      }
      this.recomputeBankImportStats(input.id);
      return this.getBankImportJob(input.id)!;
    });
  }

  getBankImportJob(jobId: string): BankImportJobRecord | null {
    if (!this.hasImportTables()) return null;
    const r = this.db.prepare('SELECT * FROM bank_import_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
    return r ? this.rowToImportJob(r) : null;
  }

  listBankImportJobs(limit = 20): BankImportJobRecord[] {
    if (!this.hasImportTables()) return [];
    const rows = this.db
      .prepare('SELECT * FROM bank_import_jobs ORDER BY updated_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(100, limit))) as Record<string, unknown>[];
    return rows.map((r) => this.rowToImportJob(r));
  }

  updateBankImportJob(
    jobId: string,
    patch: { status?: BankImportJobStatus; config?: BankImportConfig; lastError?: string },
  ): BankImportJobRecord | null {
    const cur = this.getBankImportJob(jobId);
    if (!cur) return null;
    const now = this.now();
    this.db
      .prepare('UPDATE bank_import_jobs SET status = ?, config_json = ?, last_error = ?, updated_at = ? WHERE id = ?')
      .run(
        patch.status ?? cur.status,
        JSON.stringify(patch.config ?? cur.config),
        patch.lastError !== undefined ? patch.lastError : cur.lastError,
        now,
        jobId,
      );
    return this.getBankImportJob(jobId);
  }

  deleteBankImportJob(jobId: string): boolean {
    if (!this.hasImportTables()) return false;
    return Number(this.db.prepare('DELETE FROM bank_import_jobs WHERE id = ?').run(jobId).changes) > 0;
  }

  listBankImportItems(jobId: string, status?: BankImportItemStatus): BankImportItemRecord[] {
    if (!this.hasImportTables()) return [];
    const rows = status
      ? (this.db.prepare('SELECT * FROM bank_import_items WHERE job_id = ? AND status = ? ORDER BY rel_path ASC').all(jobId, status) as Record<string, unknown>[])
      : (this.db.prepare('SELECT * FROM bank_import_items WHERE job_id = ? ORDER BY rel_path ASC').all(jobId) as Record<string, unknown>[]);
    return rows.map((r) => this.rowToImportItem(r));
  }

  getBankImportItem(itemId: string): BankImportItemRecord | null {
    if (!this.hasImportTables()) return null;
    const r = this.db.prepare('SELECT * FROM bank_import_items WHERE id = ?').get(itemId) as Record<string, unknown> | undefined;
    return r ? this.rowToImportItem(r) : null;
  }

  getBankImportItemByRelPath(jobId: string, relPath: string): BankImportItemRecord | null {
    if (!this.hasImportTables()) return null;
    const r = this.db.prepare('SELECT * FROM bank_import_items WHERE job_id = ? AND rel_path = ?').get(jobId, relPath) as Record<string, unknown> | undefined;
    return r ? this.rowToImportItem(r) : null;
  }

  updateBankImportItem(
    itemId: string,
    patch: Partial<{
      selected: boolean;
      status: BankImportItemStatus;
      chunkTotal: number;
      chunkDone: number;
      extractedCount: number;
      importedCount: number;
      duplicateCount: number;
      errorCode: string;
      errorMessage: string;
      retryCount: number;
      fileHash: string;
    }>,
  ): BankImportItemRecord | null {
    const cur = this.getBankImportItem(itemId);
    if (!cur) return null;
    const now = this.now();
    this.db
      .prepare(
        `UPDATE bank_import_items SET
          selected = ?, status = ?, chunk_total = ?, chunk_done = ?,
          extracted_count = ?, imported_count = ?, duplicate_count = ?,
          error_code = ?, error_message = ?, retry_count = ?, file_hash = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        (patch.selected ?? cur.selected) ? 1 : 0,
        patch.status ?? cur.status,
        Math.max(1, patch.chunkTotal ?? cur.chunkTotal),
        Math.max(0, patch.chunkDone ?? cur.chunkDone),
        patch.extractedCount ?? cur.extractedCount,
        patch.importedCount ?? cur.importedCount,
        patch.duplicateCount ?? cur.duplicateCount,
        patch.errorCode !== undefined ? patch.errorCode : cur.errorCode,
        patch.errorMessage !== undefined ? patch.errorMessage : cur.errorMessage,
        patch.retryCount ?? cur.retryCount,
        patch.fileHash ?? cur.fileHash,
        now,
        itemId,
      );
    return this.getBankImportItem(itemId);
  }

  setBankImportItemsSelection(jobId: string, selectedItemIds: string[]): BankImportStats {
    const set = new Set(selectedItemIds);
    const now = this.now();
    return this.tx(() => {
      const items = this.listBankImportItems(jobId);
      const upd = this.db.prepare('UPDATE bank_import_items SET selected = ?, status = ?, updated_at = ? WHERE id = ?');
      for (const it of items) {
        if (it.status === 'done' || it.status === 'processing') continue;
        const on = set.has(it.id);
        const nextStatus: BankImportItemStatus = on ? (it.status === 'skipped' ? 'pending' : it.status) : 'skipped';
        upd.run(on ? 1 : 0, nextStatus, now, it.id);
      }
      return this.recomputeBankImportStats(jobId);
    });
  }

  resetFailedImportItems(jobId: string, itemIds?: string[]): number {
    const now = this.now();
    return this.tx(() => {
      let count = 0;
      if (itemIds && itemIds.length) {
        const stmt = this.db.prepare(
          "UPDATE bank_import_items SET status = 'pending', selected = 1, error_code = '', error_message = '', updated_at = ? WHERE job_id = ? AND id = ? AND status IN ('failed', 'skipped')",
        );
        for (const id of itemIds) {
          count += Number(stmt.run(now, jobId, id).changes);
        }
      } else {
        count = Number(
          this.db
            .prepare("UPDATE bank_import_items SET status = 'pending', error_code = '', error_message = '', updated_at = ? WHERE job_id = ? AND status = 'failed'")
            .run(now, jobId).changes,
        );
      }
      this.recomputeBankImportStats(jobId);
      return count;
    });
  }

  /** 启动自愈：将异常中断遗留的 running 任务恢复为 paused，processing 文件恢复为 pending（保留已完成 chunk_done）。 */
  recoverInterruptedImportJobs(): number {
    if (!this.hasImportTables()) return 0;
    const now = this.now();
    return this.tx(() => {
      const running = this.db.prepare("SELECT id FROM bank_import_jobs WHERE status = 'running'").all() as { id: string }[];
      this.db.prepare("UPDATE bank_import_items SET status = 'pending', updated_at = ? WHERE status = 'processing'").run(now);
      for (const r of running) {
        this.db.prepare("UPDATE bank_import_jobs SET status = 'paused', updated_at = ? WHERE id = ?").run(now, r.id);
        this.recomputeBankImportStats(r.id);
      }
      return running.length;
    });
  }

  /** 单块（或单页）事务提交：写入本块提取的题目（自动按 content_hash 去重/覆盖），并推进 chunk_done 断点指针。 */
  commitImportChunk(opts: {
    jobId: string;
    itemId: string;
    chunkDone: number;
    chunkTotal: number;
    questions: Record<string, unknown>[];
    deduplicate: boolean;
    overwriteDuplicate: boolean;
    markDone?: boolean;
  }): { imported: number; duplicates: number; questionIds: string[] } {
    return this.tx(() => {
      const item = this.getBankImportItem(opts.itemId);
      if (!item) throw new RepoError('NOT_FOUND', '导入文件项不存在');
      let imported = 0;
      let duplicates = 0;
      const questionIds: string[] = [];

      for (const raw of opts.questions) {
        const qObj = isObj(raw.question) ? raw.question : null;
        if (!qObj) continue;
        const stem = str(qObj.stem).trim();
        if (!stem) continue;
        const options = Array.isArray(qObj.options) ? (qObj.options as { text?: unknown }[]) : [];
        const hash = computeBankContentHash(stem, options);
        const existing = opts.deduplicate
          ? (this.db.prepare('SELECT id FROM bank_questions WHERE content_hash = ? LIMIT 1').get(hash) as { id: string } | undefined)
          : undefined;
        if (existing) {
          if (opts.overwriteDuplicate) {
            const res = this.putBankQuestion({ ...raw, id: existing.id });
            questionIds.push(res.id);
            imported++;
          } else {
            duplicates++;
          }
          continue;
        }
        const res = this.putBankQuestion(raw);
        questionIds.push(res.id);
        imported++;
      }

      const nextStatus: BankImportItemStatus = opts.markDone ? 'done' : item.status;
      this.updateBankImportItem(opts.itemId, {
        chunkTotal: Math.max(1, opts.chunkTotal),
        chunkDone: Math.min(Math.max(1, opts.chunkTotal), Math.max(0, opts.chunkDone)),
        extractedCount: item.extractedCount + opts.questions.length,
        importedCount: item.importedCount + imported,
        duplicateCount: item.duplicateCount + duplicates,
        status: nextStatus,
        ...(opts.markDone ? { errorCode: '', errorMessage: '' } : {}),
      });
      this.recomputeBankImportStats(opts.jobId);
      return { imported, duplicates, questionIds };
    });
  }

  /** 查看某个批次（或批次下某个文件）已入库的题目列表 */
  listBatchQuestions(jobId: string, relPath?: string, limit = 100): BankQuestionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM bank_questions WHERE batch_id = ? ORDER BY created_at ASC LIMIT ?')
      .all(jobId, Math.max(1, Math.min(500, limit))) as Record<string, unknown>[];
    const items = rows.map((r) => this.rowToBank(r));
    if (!relPath) return items;
    return items.filter((it) => it.source?.relPath === relPath);
  }

  /** 取消导入任务（保留已入库题目，放弃所有剩余未处理文件）。 */
  cancelBankImportJob(jobId: string): BankImportJobRecord | null {
    if (!this.hasImportTables()) return null;
    const now = this.now();
    return this.tx(() => {
      const cur = this.getBankImportJob(jobId);
      if (!cur) return null;
      this.db
        .prepare("UPDATE bank_import_items SET status = 'skipped', selected = 0, updated_at = ? WHERE job_id = ? AND status IN ('pending', 'processing')")
        .run(now, jobId);
      this.db.prepare("UPDATE bank_import_jobs SET status = 'cancelled', last_error = '', updated_at = ? WHERE id = ?").run(now, jobId);
      this.recomputeBankImportStats(jobId);
      return this.getBankImportJob(jobId);
    });
  }

  /** 一键撤销整批导入：删除 batch_id 对应的全部题目及仅被该批次引用的导入图片资源。 */
  rollbackBankImportJob(jobId: string): { deletedQuestions: number; deletedAssets: number } {
    return this.tx(() => {
      const qRows = this.db.prepare('SELECT id, question_json FROM bank_questions WHERE batch_id = ?').all(jobId) as { id: string; question_json: string }[];
      const candidateAssets = new Set<string>();
      for (const r of qRows) {
        try {
          const q = JSON.parse(r.question_json) as { figure?: { image?: { assetId?: string } }; analysisFigure?: { image?: { assetId?: string } } };
          if (q?.figure?.image?.assetId) candidateAssets.add(q.figure.image.assetId);
          if (q?.analysisFigure?.image?.assetId) candidateAssets.add(q.analysisFigure.image.assetId);
        } catch {
          /* ignore */
        }
      }
      const delRes = this.db.prepare('DELETE FROM bank_questions WHERE batch_id = ?').run(jobId);
      const deletedQuestions = Number(delRes.changes);

      let deletedAssets = 0;
      if (candidateAssets.size > 0) {
        const remainingBankAssets = new Set(this.bankAssetIds());
        const boardRows = this.db.prepare('SELECT data FROM boards').all() as { data: string }[];
        const boardText = boardRows.map((b) => b.data).join('\n');
        const delAsset = this.db.prepare('DELETE FROM assets WHERE id = ?');
        for (const aid of candidateAssets) {
          if (remainingBankAssets.has(aid) || boardText.includes(aid)) continue;
          if (Number(delAsset.run(aid).changes) > 0) deletedAssets++;
        }
      }

      const now = this.now();
      if (this.hasImportTables()) {
        this.db.prepare("UPDATE bank_import_jobs SET status = 'cancelled', updated_at = ? WHERE id = ?").run(now, jobId);
        this.db
          .prepare("UPDATE bank_import_items SET status = 'pending', chunk_done = 0, extracted_count = 0, imported_count = 0, duplicate_count = 0, updated_at = ? WHERE job_id = ? AND status = 'done'")
          .run(now, jobId);
        this.recomputeBankImportStats(jobId);
      }
      return { deletedQuestions, deletedAssets };
    });
  }

  clearAll() {
    this.tx(() => {
      for (const t of [
        'bank_import_items',
        'bank_import_jobs',
        'harness_runs',
        'teaching_contexts',
        'custom_skills',
        'bank_question_tags',
        'bank_question_kps',
        'bank_questions',
        'knowledge_graph_edges',
        'knowledge_graph_nodes',
        'board_knowledge_library',
        'knowledge_library',
        'knowledge_points',
        'board_history',
        'boards',
        'papers',
        'assets',
        'snapshots',
        'meta',
      ]) {
        const exists = this.db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', t);
        if (exists) this.db.exec(`DELETE FROM ${t}`);
      }
    });
  }
}
