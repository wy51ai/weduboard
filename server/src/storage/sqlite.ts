// SQLite 连接与迁移（node:sqlite，Node 内置，无原生编译依赖；macOS / Linux 同一套行为）。
// - WAL：读写并发更好，崩溃后由 SQLite 自行恢复；synchronous=NORMAL 在 WAL 下是推荐的安全/性能折中。
// - foreign_keys=ON；busy_timeout 避免偶发的锁等待直接报错。
// - 版本：PRAGMA user_version。每个迁移在一个事务里执行，失败整体回滚，版本号不前进。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrate } from './migrations.js';

export type { SqliteDatabase, SqliteRunResult, SqliteStatement, AssetBlobStore } from './dbInterface.js';
export {
  MIGRATIONS,
  SCHEMA_VERSION,
  computeBankContentHash,
  knowledgeRows,
  migrate,
  schemaVersion,
  type Migration,
} from './migrations.js';

export function openDatabase(path: string, opts: { upTo?: number } = {}): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db, opts.upTo);
  return db;
}
