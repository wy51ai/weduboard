// 运行时无关的 SQLite 同步接口与可选对象存储接口：
// - 本地 Node 后端：node:sqlite 的 DatabaseSync 结构上直接兼容 SqliteDatabase；
// - Cloudflare Workers：Durable Object 的 SqlStorage 通过薄适配层实现 SqliteDatabase。

export interface SqliteRunResult {
  changes: number | bigint;
  lastInsertRowid?: number | bigint;
}

export interface SqliteStatement {
  get(...params: any[]): Record<string, unknown> | undefined;
  all(...params: any[]): Record<string, unknown>[];
  run(...params: any[]): SqliteRunResult;
}

export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  /** 可选原生同步事务（Cloudflare DO SQLite 禁止直接执行 BEGIN/COMMIT，需委托给 ctx.storage.transactionSync）。 */
  transactionSync?<T>(fn: () => T): T;
  /** 可选迁移版本读取（Cloudflare DO SQLite 不支持 PRAGMA user_version）。 */
  getSchemaVersion?(): number;
  /** 可选迁移版本写入。 */
  setSchemaVersion?(version: number): void;
  close?(): void;
}

/**
 * 可选的外部图片二进制存储（如 Cloudflare R2）。
 * 启用后，SQLite `assets` 表仅保存元信息（id/mime/width/height/bytes/created_at，data 为空），
 * 二进制内容存入外部对象存储，突破 DO SQLite 单行 8 MB 限制并降低数据库存储开销。
 */
export interface AssetBlobStore {
  get(id: string): Promise<Uint8Array | null>;
  put(id: string, data: Uint8Array, mime: string): Promise<void>;
  delete(id: string): Promise<void>;
  deleteAll(): Promise<void>;
}
