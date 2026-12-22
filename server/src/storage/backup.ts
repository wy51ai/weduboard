import type { AssetBlobStore } from './dbInterface.js';
import { createHash } from 'node:crypto';
import { ApiError } from '../errors.js';
import { ID_RE, Repo, validBoard, validPaper } from './repo.js';

// 顺序也是恢复顺序。只迁移教学数据，不读取模型凭证、任务、日志或设备路径。
const tables = [
  'assets', 'snapshots', 'boards', 'board_history', 'knowledge_points', 'board_knowledge_library',
  'papers', 'bank_questions', 'bank_question_kps', 'bank_question_tags',
  'knowledge_library', 'knowledge_graph_nodes', 'knowledge_graph_edges', 'teaching_contexts', 'custom_skills',
] as const;
type Table = typeof tables[number];
type Row = Record<string, string | number | null>;
type Payload = { format: 'weduboard-v1'; createdAt: number; tables: Record<Table, Row[]> };
export const backupLimit = 500_000_000;

function checksum(payload: Payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function finalizeBackupJson(payload: Payload, limit: number): string {
  const json = JSON.stringify({ payload, checksum: checksum(payload) });
  if (Buffer.byteLength(json) > limit) {
    throw new ApiError('BAD_REQUEST', `备份超过 ${Math.round(limit / 1_000_000)} MB，暂时无法导出。`, 413);
  }
  return json;
}

export function exportData(repo: Repo, maxBytes = backupLimit) {
  const payload = repo.tx(() => {
    const data = {} as Payload['tables'];
    for (const table of tables) {
      data[table] = repo.db.prepare(`SELECT * FROM ${table}`).all().map((row) => {
        if (table === 'assets') row.data = Buffer.from(row.data as Uint8Array).toString('base64');
        if (table === 'board_history') delete row.id;
        return row as Row;
      });
    }
    return { format: 'weduboard-v1', createdAt: Date.now(), tables: data } as const;
  });
  return finalizeBackupJson(payload, maxBytes);
}

/** 支持可选外部对象存储（如 Cloudflare R2）的异步导出。 */
export async function exportDataAsync(repo: Repo, assetBlobStore?: AssetBlobStore, maxBytes = backupLimit) {
  if (!assetBlobStore) return exportData(repo, maxBytes);
  const rawAssets: Array<{ row: Record<string, unknown>; inline: Uint8Array }> = [];
  const data = repo.tx(() => {
    const out = {} as Payload['tables'];
    for (const table of tables) {
      if (table === 'assets') {
        const rows = repo.db.prepare('SELECT * FROM assets').all();
        for (const row of rows) {
          const inline = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data as ArrayBuffer);
          rawAssets.push({ row: { ...row }, inline });
        }
        out.assets = [];
        continue;
      }
      out[table] = repo.db.prepare(`SELECT * FROM ${table}`).all().map((row) => {
        if (table === 'board_history') delete row.id;
        return row as Row;
      });
    }
    return out;
  });
  for (const item of rawAssets) {
    const id = String(item.row.id);
    const bin = item.inline.byteLength > 0 ? item.inline : await assetBlobStore.get(id);
    if (!bin) continue;
    item.row.data = Buffer.from(bin).toString('base64');
    item.row.bytes = bin.byteLength;
    data.assets.push(item.row as Row);
  }
  const payload: Payload = { format: 'weduboard-v1', createdAt: Date.now(), tables: data };
  return finalizeBackupJson(payload, maxBytes);
}

function invalid(): never {
  throw new ApiError('BAD_REQUEST', '备份文件损坏或格式不匹配。请选择“导出全部数据”生成的文件。', 400);
}

function validateJson(table: Table, row: Row) {
  try {
    for (const [key, value] of Object.entries(row)) {
      if (key.endsWith('_json')) {
        const parsed = JSON.parse(String(value));
        if (key === 'question_json' && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) invalid();
      }
    }
    if (table === 'boards' || table === 'board_history' || table === 'papers') {
      const doc = JSON.parse(String(row.data));
      if (table === 'papers' ? !validPaper(doc) : !validBoard(doc)) invalid();
      if (doc.id !== (row.board_id ?? row.id)) invalid();
    }
    if (table === 'bank_questions' && !ID_RE.test(String(row.id))) invalid();
  } catch { invalid(); }
}

function importDataInternal(
  repo: Repo,
  input: unknown,
  onAssetPut?: (a: { id: string; mime: string; width: number; height: number; createdAt: number; data: Uint8Array }) => 'created' | 'exists',
) {
  const file = input as { payload: Payload; checksum: string };
  const payload = file?.payload;
  if (payload?.format !== 'weduboard-v1' || !payload.tables || checksum(payload) !== file.checksum) invalid();
  return repo.tx(() => {
    const added = {} as Record<Table, number>;
    const boards = new Set<string>();
    const questions = new Set<string>();
    const points = new Map<string, string | null>();
    const byId = repo.db.prepare('SELECT id, subject FROM knowledge_library WHERE id=?');
    const byName = repo.db.prepare('SELECT id, subject FROM knowledge_library WHERE subject=? AND norm_key=?');
    const latest = new Map<string, Row>();
    for (const table of tables) {
      const rows = payload.tables[table];
      if (!Array.isArray(rows)) invalid();
      added[table] = 0;
      // 表名、列名都来自本机。历史记录自增编号由目标库重新分配。
      const cols = repo.db.prepare(`PRAGMA table_info(${table})`).all()
        .filter((c) => table !== 'board_history' || c.name !== 'id');
      const insert = repo.db.prepare(`INSERT INTO ${table} (${cols.map(c => c.name)}) VALUES (${cols.map(() => '?')}) ON CONFLICT DO NOTHING`);
      for (const raw of rows) {
        if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== cols.length) invalid();
        const row = { ...raw };
        for (const c of cols) {
          const v = row[String(c.name)];
          if (v === null && !c.notnull && !c.pk) continue;
          if (c.type === 'INTEGER' ? !Number.isSafeInteger(v) : c.type === 'REAL' ? !Number.isFinite(v) : typeof v !== 'string') invalid();
        }
        validateJson(table, row);
        if (table === 'assets') {
          const data = Buffer.from(String(row.data), 'base64');
          if (data.length !== row.bytes || data.toString('base64') !== row.data) invalid();
          const assetRec = {
            id: String(row.id),
            mime: String(row.mime),
            width: Number(row.width),
            height: Number(row.height),
            createdAt: Number(row.created_at),
            data,
          };
          const status = onAssetPut ? onAssetPut(assetRec) : repo.putAsset(assetRec);
          if (status === 'created') added.assets++;
          continue;
        }
        if (row.board_id && !boards.has(String(row.board_id))) continue;
        if (row.question_id && !questions.has(String(row.question_id))) continue;
        if (table === 'knowledge_graph_nodes' || table === 'knowledge_graph_edges') {
          const keys = table === 'knowledge_graph_nodes' ? ['kp_id'] : ['from_id', 'to_id'];
          for (const key of keys) {
            const id = points.get(String(row[key]));
            if (id === undefined) invalid();
            row[key] = id;
          }
          // 本机已将知识点移至其他学科，或两个端点已合并，不恢复失效的关联。
          if (keys.some(key => row[key] === null) || (table === 'knowledge_graph_edges' && row.from_id === row.to_id)) continue;
        }
        if (table === 'teaching_contexts' && repo.db.prepare('SELECT 1 FROM teaching_contexts WHERE subject=? AND is_active=1').get(row.subject)) row.is_active = 0;
        const inserted = insert.run(...cols.map(c => row[String(c.name)])).changes;
        if (table === 'knowledge_library') {
          const local = byId.get(row.id) ?? byName.get(row.subject, row.norm_key);
          if (!local) invalid();
          points.set(String(row.id), local.subject === row.subject ? String(local.id) : null);
        }
        if (!inserted) continue;
        added[table]++;
        if (table === 'boards' || table === 'papers') {
          const key = table === 'boards' ? 'lastBoardId' : 'lastPaperId';
          if (Number(row.updated_at) > Number(latest.get(key)?.updated_at ?? -1)) latest.set(key, row);
        }
        if (table === 'boards') boards.add(String(row.id));
        if (table === 'bank_questions') questions.add(String(row.id));
      }
    }
    for (const [key, row] of latest) repo.setMeta(key, row.id);
    return { added, skipped: tables.reduce((sum, table) => sum + payload.tables[table].length - added[table], 0) };
  });
}

export function importData(repo: Repo, input: unknown) {
  return importDataInternal(repo, input);
}

/** 支持可选外部对象存储（如 Cloudflare R2）的异步导入。 */
export async function importDataAsync(repo: Repo, input: unknown, assetBlobStore?: AssetBlobStore) {
  if (!assetBlobStore) return importData(repo, input);
  const pendingBlobs: Array<{ id: string; mime: string; data: Uint8Array }> = [];
  const res = importDataInternal(repo, input, (asset) => {
    const status = repo.putAsset({
      id: asset.id,
      mime: asset.mime,
      width: asset.width,
      height: asset.height,
      createdAt: asset.createdAt,
      data: new Uint8Array(0),
      bytes: asset.data.byteLength,
    });
    if (status === 'created') {
      pendingBlobs.push({ id: asset.id, mime: asset.mime, data: asset.data });
    }
    return status;
  });
  for (const b of pendingBlobs) {
    await assetBlobStore.put(b.id, b.data, b.mime);
  }
  return res;
}
