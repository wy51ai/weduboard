// SQLite 表结构迁移与辅助函数（零 node:sqlite / node:fs 依赖，可供 Node 与 Cloudflare Durable Objects 共用）。
import { createHash } from 'node:crypto';
import { normalizeKnowledgePoints } from '../shared/knowledge.js';
import { inferBoardSubject } from '../shared/subjects.js';
import type { SqliteDatabase } from './dbInterface.js';

export interface Migration {
  version: number;
  name: string;
  up: string;
  /** 建表之后在同一事务里执行的数据回填（可选） */
  run?: (db: SqliteDatabase) => void;
}

/** 只追加，不修改已发布的迁移。 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: '核心表：板书、试卷、资源、快照、元数据',
    up: `
      CREATE TABLE boards (
        id            TEXT PRIMARY KEY,
        title         TEXT NOT NULL DEFAULT '',
        data          TEXT NOT NULL,              -- 完整板书 JSON（元素、题卡及其版本、视口）
        revision      INTEGER NOT NULL DEFAULT 1, -- 每次保存 +1，用于冲突检测
        element_count INTEGER NOT NULL DEFAULT 0,
        card_count    INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE INDEX boards_updated ON boards(updated_at DESC);
      CREATE TABLE papers (
        id         TEXT PRIMARY KEY,
        title      TEXT NOT NULL DEFAULT '',
        data       TEXT NOT NULL,
        revision   INTEGER NOT NULL DEFAULT 1,
        item_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE assets (
        id         TEXT PRIMARY KEY,
        mime       TEXT NOT NULL,
        width      INTEGER NOT NULL DEFAULT 0,
        height     INTEGER NOT NULL DEFAULT 0,
        bytes      INTEGER NOT NULL,
        data       BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE snapshots (
        hash       TEXT PRIMARY KEY,
        data       TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL                       -- JSON
      );
    `,
  },
  {
    version: 2,
    name: '板书历史版本与浏览器数据导入记录',
    up: `
      CREATE TABLE board_history (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        title    TEXT NOT NULL DEFAULT '',
        data     TEXT NOT NULL,
        saved_at INTEGER NOT NULL,
        reason   TEXT NOT NULL DEFAULT 'autosave'
      );
      CREATE INDEX board_history_board ON board_history(board_id, saved_at DESC);
      CREATE TABLE imports (
        id       TEXT PRIMARY KEY,                -- 浏览器端生成的导入 id（同一次导入重试不会重复计入）
        device   TEXT NOT NULL DEFAULT '',
        at       INTEGER NOT NULL,
        summary  TEXT NOT NULL                    -- JSON：各类数量
      );
    `,
  },
  {
    version: 3,
    name: '知识点索引（跨板书建议、组卷筛选）',
    up: `
      CREATE TABLE knowledge_points (
        board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
        card_id  TEXT NOT NULL,
        point    TEXT NOT NULL,
        PRIMARY KEY (board_id, card_id, point)
      );
      CREATE INDEX knowledge_points_point ON knowledge_points(point);
    `,
    // 回填：已有板书里题卡上的知识点（旧题卡没有知识点就没有行）
    run: (db) => {
      const ins = db.prepare('INSERT OR IGNORE INTO knowledge_points (board_id, card_id, point) VALUES (?, ?, ?)');
      for (const r of db.prepare('SELECT id, data FROM boards').all() as { id: string; data: string }[]) {
        let b: unknown;
        try {
          b = JSON.parse(r.data);
        } catch {
          continue;
        }
        for (const [cardId, kp] of knowledgeRows(b)) ins.run(r.id, cardId, kp);
      }
    },
  },
  {
    version: 4,
    name: '板书学科（数学 / 物理 / 化学）',
    up: `ALTER TABLE boards ADD COLUMN subject TEXT NOT NULL DEFAULT 'math';`,
    // 回填：板书 JSON 里存了学科就用它，否则按题卡出题参数推断（与前端 normalizeBoard 同一规则），都没有 → 数学
    run: (db) => {
      const upd = db.prepare('UPDATE boards SET subject = ? WHERE id = ?');
      for (const r of db.prepare('SELECT id, data FROM boards').all() as { id: string; data: string }[]) {
        let b: unknown;
        try {
          b = JSON.parse(r.data);
        } catch {
          continue;
        }
        upd.run(inferBoardSubject(b as { subject?: unknown; cards?: unknown }), r.id);
      }
    },
  },
  {
    version: 9,
    name: '清理已下线功能的历史表（v5–v8）',
    up: `
      DROP TABLE IF EXISTS weekly_notes;
      DROP TABLE IF EXISTS kp_mastery;
      DROP TABLE IF EXISTS attempts;
      DROP TABLE IF EXISTS wrong_questions;
      DROP TABLE IF EXISTS children;
      DELETE FROM assets WHERE id LIKE 'a_wq_%';
    `,
  },
  {
    version: 10,
    name: '题库与知识点/标签索引',
    up: `
      CREATE TABLE bank_questions (
        id            TEXT PRIMARY KEY,
        subject       TEXT NOT NULL DEFAULT 'math',
        grade         TEXT NOT NULL DEFAULT '',
        type          TEXT NOT NULL DEFAULT '单选',
        difficulty    TEXT NOT NULL DEFAULT '中等',
        stem          TEXT NOT NULL DEFAULT '',
        reviewed      INTEGER NOT NULL DEFAULT 0,
        tags_json     TEXT NOT NULL DEFAULT '[]',
        source_json   TEXT NOT NULL DEFAULT '{}',
        question_json TEXT NOT NULL,
        usage_count   INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE INDEX bank_questions_filter ON bank_questions(subject, type, difficulty, updated_at DESC);
      CREATE TABLE bank_question_kps (
        question_id TEXT NOT NULL REFERENCES bank_questions(id) ON DELETE CASCADE,
        point       TEXT NOT NULL,
        PRIMARY KEY (question_id, point)
      );
      CREATE INDEX bank_kps_point ON bank_question_kps(point);
      CREATE TABLE bank_question_tags (
        question_id TEXT NOT NULL REFERENCES bank_questions(id) ON DELETE CASCADE,
        tag         TEXT NOT NULL,
        PRIMARY KEY (question_id, tag)
      );
      CREATE INDEX bank_tags_tag ON bank_question_tags(tag);
    `,
  },
  {
    version: 11,
    name: '题库归属（我的题 / AI 生成）',
    up: `
      ALTER TABLE bank_questions ADD COLUMN origin TEXT NOT NULL DEFAULT 'own';
      CREATE INDEX bank_questions_origin ON bank_questions(origin);
    `,
    run: (db) => {
      const upd = db.prepare("UPDATE bank_questions SET origin = 'ai' WHERE id = ?");
      for (const r of db.prepare('SELECT id, source_json FROM bank_questions').all() as { id: string; source_json: string }[]) {
        try {
          const src = JSON.parse(r.source_json) as { origin?: unknown };
          if (src?.origin === 'board') upd.run(r.id);
        } catch {
          /* 忽略损坏 JSON */
        }
      }
    },
  },
  {
    version: 12,
    name: '教研工作台 Harness：多模型供应商、教学进度护栏卡、运行轨迹与自定义技能',
    up: `
      CREATE TABLE ai_providers (
        id              TEXT PRIMARY KEY,
        name            TEXT NOT NULL,
        base_url        TEXT NOT NULL,
        api_key_enc     TEXT NOT NULL DEFAULT '',
        api_key_mask    TEXT NOT NULL DEFAULT '',
        allow_empty_key INTEGER NOT NULL DEFAULT 0,
        models_json     TEXT NOT NULL DEFAULT '[]',
        extra_json      TEXT NOT NULL DEFAULT '{}',
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL
      );
      CREATE TABLE ai_settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE teaching_contexts (
        id                    TEXT PRIMARY KEY,
        name                  TEXT NOT NULL,
        subject               TEXT NOT NULL DEFAULT 'math',
        grade                 TEXT NOT NULL DEFAULT '',
        textbook              TEXT NOT NULL DEFAULT '',
        allowed_scope         TEXT NOT NULL DEFAULT '',
        forbidden_points_json TEXT NOT NULL DEFAULT '[]',
        style_rules           TEXT NOT NULL DEFAULT '',
        auto_figure           INTEGER NOT NULL DEFAULT 1,
        max_repairs           INTEGER NOT NULL DEFAULT 2,
        is_active             INTEGER NOT NULL DEFAULT 0,
        updated_at            INTEGER NOT NULL
      );
      CREATE INDEX teaching_contexts_subject ON teaching_contexts(subject, is_active DESC, updated_at DESC);
      CREATE TABLE harness_runs (
        id            TEXT PRIMARY KEY,
        kind          TEXT NOT NULL,
        skill_id      TEXT NOT NULL DEFAULT '',
        goal          TEXT NOT NULL DEFAULT '',
        status        TEXT NOT NULL,
        steps_json    TEXT NOT NULL DEFAULT '[]',
        proposal_json TEXT NOT NULL DEFAULT 'null',
        stats_json    TEXT NOT NULL DEFAULT '{}',
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE INDEX harness_runs_recent ON harness_runs(created_at DESC);
      CREATE TABLE custom_skills (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        subject     TEXT NOT NULL DEFAULT 'all',
        description TEXT NOT NULL DEFAULT '',
        spec_json   TEXT NOT NULL,
        updated_at  INTEGER NOT NULL
      );
    `,
  },
  {
    version: 13,
    name: '题库文件夹批量导入与断点续读任务表、题目去重与批次索引',
    up: `
      CREATE TABLE bank_import_jobs (
        id                 TEXT PRIMARY KEY,
        source_mode        TEXT NOT NULL DEFAULT 'local_dir',
        root_path          TEXT NOT NULL DEFAULT '',
        folder_name        TEXT NOT NULL DEFAULT '',
        folder_fingerprint TEXT NOT NULL DEFAULT '',
        status             TEXT NOT NULL DEFAULT 'ready',
        config_json        TEXT NOT NULL DEFAULT '{}',
        stats_json         TEXT NOT NULL DEFAULT '{}',
        last_error         TEXT NOT NULL DEFAULT '',
        created_at         INTEGER NOT NULL,
        updated_at         INTEGER NOT NULL
      );
      CREATE INDEX bank_import_jobs_updated ON bank_import_jobs(updated_at DESC);
      CREATE INDEX bank_import_jobs_fp ON bank_import_jobs(folder_fingerprint, updated_at DESC);

      CREATE TABLE bank_import_items (
        id                 TEXT PRIMARY KEY,
        job_id             TEXT NOT NULL REFERENCES bank_import_jobs(id) ON DELETE CASCADE,
        rel_path           TEXT NOT NULL,
        file_hash          TEXT NOT NULL DEFAULT '',
        file_type          TEXT NOT NULL,
        file_size          INTEGER NOT NULL DEFAULT 0,
        mtime_ms           INTEGER NOT NULL DEFAULT 0,
        selected           INTEGER NOT NULL DEFAULT 1,
        status             TEXT NOT NULL DEFAULT 'pending',
        chunk_total        INTEGER NOT NULL DEFAULT 1,
        chunk_done         INTEGER NOT NULL DEFAULT 0,
        inferred_meta_json TEXT NOT NULL DEFAULT '{}',
        extracted_count    INTEGER NOT NULL DEFAULT 0,
        imported_count     INTEGER NOT NULL DEFAULT 0,
        duplicate_count    INTEGER NOT NULL DEFAULT 0,
        error_code         TEXT NOT NULL DEFAULT '',
        error_message      TEXT NOT NULL DEFAULT '',
        retry_count        INTEGER NOT NULL DEFAULT 0,
        updated_at         INTEGER NOT NULL,
        UNIQUE(job_id, rel_path)
      );
      CREATE INDEX bank_import_items_job_status ON bank_import_items(job_id, status);
      CREATE INDEX bank_import_items_hash ON bank_import_items(file_hash, status);

      ALTER TABLE bank_questions ADD COLUMN batch_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE bank_questions ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
      CREATE INDEX bank_questions_batch ON bank_questions(batch_id);
      CREATE INDEX bank_questions_content_hash ON bank_questions(content_hash);
    `,
    run: (db) => {
      const upd = db.prepare('UPDATE bank_questions SET content_hash = ?, batch_id = ? WHERE id = ?');
      const rows = db.prepare('SELECT id, stem, source_json, question_json FROM bank_questions').all() as {
        id: string;
        stem: string;
        source_json: string;
        question_json: string;
      }[];
      for (const r of rows) {
        let stem = r.stem || '';
        let options: { text?: string }[] = [];
        let batchId = '';
        try {
          const q = JSON.parse(r.question_json) as { stem?: unknown; options?: unknown };
          if (typeof q?.stem === 'string' && q.stem.trim()) stem = q.stem;
          if (Array.isArray(q?.options)) options = q.options as { text?: string }[];
        } catch {
          /* ignore */
        }
        try {
          const src = JSON.parse(r.source_json) as { batchId?: unknown };
          if (typeof src?.batchId === 'string') batchId = src.batchId.slice(0, 120);
        } catch {
          /* ignore */
        }
        upd.run(computeBankContentHash(stem, options), batchId, r.id);
      }
    },
  },
  {
    version: 14,
    name: '独立知识点库（全局知识点库 + 单白板知识点库，支持 AI 识别与出题自动收录）',
    up: `
      CREATE TABLE knowledge_library (
        id          TEXT PRIMARY KEY,
        point       TEXT NOT NULL,
        norm_key    TEXT NOT NULL,
        subject     TEXT NOT NULL DEFAULT 'math',
        grade       TEXT NOT NULL DEFAULT '',
        source      TEXT NOT NULL DEFAULT 'manual',
        note        TEXT NOT NULL DEFAULT '',
        pinned      INTEGER NOT NULL DEFAULT 0,
        usage_count INTEGER NOT NULL DEFAULT 0,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        UNIQUE(subject, norm_key)
      );
      CREATE INDEX knowledge_library_subject ON knowledge_library(subject, pinned DESC, usage_count DESC, updated_at DESC);

      CREATE TABLE board_knowledge_library (
        board_id   TEXT NOT NULL,
        point      TEXT NOT NULL,
        norm_key   TEXT NOT NULL,
        subject    TEXT NOT NULL DEFAULT 'math',
        grade      TEXT NOT NULL DEFAULT '',
        source     TEXT NOT NULL DEFAULT 'manual',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (board_id, norm_key)
      );
      CREATE INDEX board_knowledge_board ON board_knowledge_library(board_id, updated_at DESC);
    `,
    run: (db) => {
      const now = Date.now();
      const normKey = (s: string) => s.toLowerCase().replace(/\s+/g, '');
      const insGlobal = db.prepare(
        `INSERT OR IGNORE INTO knowledge_library
           (id, point, norm_key, subject, grade, source, note, pinned, usage_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, '', 0, ?, ?, ?)`,
      );
      const insBoard = db.prepare(
        `INSERT OR IGNORE INTO board_knowledge_library
           (board_id, point, norm_key, subject, grade, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, '', 'card', ?, ?)`,
      );
      let seq = 0;
      const kpId = () => `kp_${now.toString(36)}_${(++seq).toString(36)}`;

      // 1) 从已有白板题卡知识点回填到全局知识点库 + 单白板知识点库
      const boardRows = db
        .prepare(
          `SELECT kp.board_id, kp.point, COALESCE(b.subject, 'math') AS subject, COUNT(*) AS n
           FROM knowledge_points kp
           LEFT JOIN boards b ON b.id = kp.board_id
           GROUP BY kp.board_id, kp.point`,
        )
        .all() as { board_id: string; point: string; subject: string; n: number }[];
      for (const r of boardRows) {
        const pt = r.point.trim();
        if (!pt) continue;
        const k = normKey(pt);
        insBoard.run(r.board_id, pt, k, r.subject || 'math', now, now);
        insGlobal.run(kpId(), pt, k, r.subject || 'math', '', 'board', Number(r.n) || 1, now, now);
      }

      // 2) 从已有题库题目知识点回填到全局知识点库
      const bankRows = db
        .prepare(
          `SELECT bk.point, COALESCE(q.subject, 'math') AS subject, COALESCE(q.grade, '') AS grade, COUNT(*) AS n
           FROM bank_question_kps bk
           LEFT JOIN bank_questions q ON q.id = bk.question_id
           GROUP BY bk.point, q.subject`,
        )
        .all() as { point: string; subject: string; grade: string; n: number }[];
      for (const r of bankRows) {
        const pt = r.point.trim();
        if (!pt) continue;
        const k = normKey(pt);
        insGlobal.run(kpId(), pt, k, r.subject || 'math', r.grade || '', 'bank', Number(r.n) || 1, now, now);
      }
    },
  },
  {
    version: 15,
    name: 'AI 知识图谱（节点专题/坐标/位置锁定与语义关系边，所有知识点自动入图）',
    up: `
      CREATE TABLE knowledge_graph_nodes (
        kp_id      TEXT PRIMARY KEY,
        subject    TEXT NOT NULL DEFAULT 'math',
        cluster    TEXT NOT NULL DEFAULT '',
        x          REAL,
        y          REAL,
        pinned_pos INTEGER NOT NULL DEFAULT 0,
        status     TEXT NOT NULL DEFAULT 'pending',
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX kg_nodes_subject ON knowledge_graph_nodes(subject, status);

      CREATE TABLE knowledge_graph_edges (
        id         TEXT PRIMARY KEY,
        subject    TEXT NOT NULL DEFAULT 'math',
        from_id    TEXT NOT NULL,
        to_id      TEXT NOT NULL,
        relation   TEXT NOT NULL DEFAULT 'related',
        label      TEXT NOT NULL DEFAULT '',
        weight     REAL NOT NULL DEFAULT 1,
        origin     TEXT NOT NULL DEFAULT 'ai',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(from_id, to_id, relation)
      );
      CREATE INDEX kg_edges_subject ON knowledge_graph_edges(subject);
      CREATE INDEX kg_edges_from ON knowledge_graph_edges(from_id);
      CREATE INDEX kg_edges_to ON knowledge_graph_edges(to_id);
    `,
    run: (db) => {
      const now = Date.now();
      const rows = db.prepare('SELECT id, subject FROM knowledge_library').all() as { id: string; subject: string }[];
      const ins = db.prepare(
        `INSERT OR IGNORE INTO knowledge_graph_nodes (kp_id, subject, cluster, x, y, pinned_pos, status, updated_at)
         VALUES (?, ?, '', NULL, NULL, 0, 'pending', ?)`,
      );
      for (const r of rows) {
        ins.run(r.id, r.subject || 'math', now);
      }
    },
  },
  {
    version: 16,
    name: '按本地日期、模型服务与模型汇总 Token 用量',
    up: `
      CREATE TABLE ai_token_usage (
        day TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        provider_name TEXT NOT NULL,
        model TEXT NOT NULL,
        calls INTEGER NOT NULL,
        unreported INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        PRIMARY KEY (day, provider_id, model)
      ) WITHOUT ROWID;
    `,
  },
  {
    version: 17,
    name: 'Token 用量表记录缓存命中输入 Token',
    up: `
      ALTER TABLE ai_token_usage ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 0;
    `,
  },
];

/** 题目内容指纹（去空白/全角标点与题号前缀后取 SHA-256 前 32 位），用于批量导入去重。 */
export function computeBankContentHash(stem: string, options?: readonly { text?: unknown }[]): string {
  const norm = (s: string) =>
    s
      .normalize('NFKC')
      .replace(/^\s*(?:第?\s*\d+\s*题|\d+\s*[.、．)）]|[(（]\s*\d+\s*[)）])\s*/u, '')
      .replace(/[\s\u3000]+/g, '')
      .toLowerCase();
  const optStr = Array.isArray(options)
    ? options
        .map((o) => (typeof o?.text === 'string' ? norm(o.text) : ''))
        .filter(Boolean)
        .join('|')
    : '';
  const base = `${norm(stem)}##${optStr}`;
  return createHash('sha256').update(base).digest('hex').slice(0, 32);
}

/** 板书 JSON 里每张题卡的知识点（规范化后）：[题卡 id, 知识点][] */
export function knowledgeRows(board: unknown): [string, string][] {
  const out: [string, string][] = [];
  const cards = (board as { cards?: unknown })?.cards;
  if (!Array.isArray(cards)) return out;
  for (const c of cards) {
    const id = (c as { id?: unknown })?.id;
    if (typeof id !== 'string') continue;
    for (const kp of normalizeKnowledgePoints((c as { question?: { knowledgePoints?: unknown } })?.question?.knowledgePoints, 8)) out.push([id, kp]);
  }
  return out;
}

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export function schemaVersion(db: SqliteDatabase): number {
  if (db.getSchemaVersion) return db.getSchemaVersion();
  return Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
}

function writeSchemaVersion(db: SqliteDatabase, version: number): void {
  if (db.setSchemaVersion) {
    db.setSchemaVersion(version);
  } else {
    db.exec(`PRAGMA user_version = ${version}`);
  }
}

/** 执行尚未执行的迁移；返回执行了哪些版本。upTo 只用于测试（模拟旧版本数据库）。 */
export function migrate(db: SqliteDatabase, upTo = SCHEMA_VERSION, list: readonly Migration[] = MIGRATIONS): number[] {
  const done: number[] = [];
  let cur = schemaVersion(db);
  if (cur > SCHEMA_VERSION && list === MIGRATIONS)
    throw new Error(`数据库版本（${cur}）比当前程序支持的（${SCHEMA_VERSION}）更新：请升级 WeduBoard 后再打开，避免损坏数据`);
  for (const m of list) {
    if (m.version <= cur || m.version > upTo) continue;
    try {
      if (db.transactionSync) {
        db.transactionSync(() => {
          db.exec(m.up);
          m.run?.(db);
          writeSchemaVersion(db, m.version);
        });
      } else {
        db.exec('BEGIN IMMEDIATE');
        try {
          db.exec(m.up);
          m.run?.(db);
          writeSchemaVersion(db, m.version);
          db.exec('COMMIT');
        } catch (inner) {
          db.exec('ROLLBACK');
          throw inner;
        }
      }
    } catch (e) {
      throw new Error(`数据库迁移 v${m.version}（${m.name}）失败，已回滚：${e instanceof Error ? e.message : String(e)}`);
    }
    cur = m.version;
    done.push(m.version);
  }
  return done;
}
