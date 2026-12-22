// 将 Cloudflare Durable Object 的同步 SQLite（ctx.storage.sql）适配为服务端共用的 SqliteDatabase 接口。
// 关键差异处理：
// 1. BLOB 参数：Node Buffer / Uint8Array 规整为紧凑 Uint8Array 视图传给 SqlStorage.exec；
// 2. BLOB 返回值：SqlStorage 返回 ArrayBuffer，统一转为 Uint8Array 与 node:sqlite 保持一致；
// 3. 事务：DO SQLite 禁止直接执行 BEGIN/COMMIT/SAVEPOINT，由 transactionSync 委托给 ctx.storage.transactionSync；
// 4. 迁移版本：DO SQLite 不支持 PRAGMA user_version，改由同步 KV（__weduboard_schema_version）在同一事务内原子读写；
// 5. changes：通过 SELECT changes() 获取精准受影响行数（避免 cursor.rowsWritten 计入二级索引更新）。
import type { SqliteDatabase, SqliteRunResult, SqliteStatement } from '../server/src/storage/dbInterface.js';

const SCHEMA_VERSION_KEY = '__weduboard_schema_version';

function toSqlBinding(v: unknown): SqlStorageValue {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' || typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof ArrayBuffer) return v;
  if (ArrayBuffer.isView(v)) {
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice().buffer;
  }
  return String(v);
}

function normalizeRow(row: Record<string, SqlStorageValue>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v instanceof ArrayBuffer) {
      out[k] = new Uint8Array(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export class DoSqliteDatabase implements SqliteDatabase {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
  }

  prepare(query: string): SqliteStatement {
    const sql = this.sql;
    return {
      get(...params: unknown[]): Record<string, unknown> | undefined {
        const bindings = params.map(toSqlBinding);
        const rows = sql.exec(query, ...bindings).toArray();
        return rows.length > 0 ? normalizeRow(rows[0]!) : undefined;
      },
      all(...params: unknown[]): Record<string, unknown>[] {
        const bindings = params.map(toSqlBinding);
        return sql.exec(query, ...bindings).toArray().map(normalizeRow);
      },
      run(...params: unknown[]): SqliteRunResult {
        const bindings = params.map(toSqlBinding);
        const cursor = sql.exec(query, ...bindings);
        // 同步消费游标，确保语句完整执行完毕
        cursor.toArray();
        let changes = cursor.rowsWritten;
        let lastInsertRowid: number | undefined;
        try {
          const meta = sql.exec('SELECT changes() AS c, last_insert_rowid() AS id').one() as {
            c?: unknown;
            id?: unknown;
          };
          if (typeof meta?.c === 'number') changes = meta.c;
          if (typeof meta?.id === 'number') lastInsertRowid = meta.id;
        } catch {
          /* 回退使用 cursor.rowsWritten */
        }
        return { changes, lastInsertRowid };
      },
    };
  }

  exec(query: string): void {
    const trimmed = query.trim();
    if (!trimmed) return;
    // DO SQLite 由平台托管 WAL 与锁等待，跳过不允许的 PRAGMA 语句
    if (/^PRAGMA\s+(journal_mode|synchronous|busy_timeout)\b/i.test(trimmed)) return;
    this.sql.exec(query);
  }

  transactionSync<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  getSchemaVersion(): number {
    const v = this.storage.kv.get<number>(SCHEMA_VERSION_KEY);
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  }

  setSchemaVersion(version: number): void {
    this.storage.kv.put(SCHEMA_VERSION_KEY, version);
  }
}
