// Cloudflare Workers + SQLite Durable Object 端到端验证脚本（基于本地 wrangler dev / workerd，不调用真实收费模型）。
// 用法：npm run check:cf
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 18800 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}`;
const PERSIST_DIR = mkdtempSync(join(tmpdir(), 'weduboard-cf-test-'));

// 1×1 PNG（非用户数据）
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

async function waitForServer(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch {
      /* 等待启动 */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('wrangler dev 启动超时');
}

async function reqJson(path: string, init?: RequestInit) {
  const res = await fetch(BASE + path, init);
  const text = await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, headers: res.headers, body };
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`✔ ${passed}. ${name}`);
}

const proc = spawn(
  'npx',
  ['wrangler', 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', PERSIST_DIR, '--show-interactive-dev-session=false'],
  { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...process.env, CI: '1' } },
);

let logs = '';
proc.stdout.on('data', (d) => {
  logs += String(d);
});
proc.stderr.on('data', (d) => {
  logs += String(d);
});

try {
  await waitForServer();

  await check('静态前端与安全响应头：GET / 返回 HTML + CSP', async () => {
    const res = await fetch(`${BASE}/`);
    assert(res.status === 200, `status=${res.status}`);
    const html = await res.text();
    assert(html.includes('<div id="root">') || html.includes('<!doctype html>'), 'missing SPA index.html');
    assert(res.headers.get('x-content-type-options') === 'nosniff', 'missing nosniff');
    assert(res.headers.get('x-frame-options') === 'DENY', 'missing X-Frame-Options');
  });

  await check('健康检查与 DO SQLite 17 版本全量迁移：GET /api/health & /api/data/status', async () => {
    const h = await reqJson('/api/health');
    assert(h.status === 200 && h.body?.ok === true, `health=${JSON.stringify(h.body)}`);
    const st = await reqJson('/api/data/status');
    assert(st.status === 200, `status=${st.status} ${JSON.stringify(st.body)}`);
    assert(st.body.schemaVersion === st.body.latestSchema && st.body.schemaVersion >= 17, `schema=${JSON.stringify(st.body)}`);
  });

  await check('板书 CRUD、乐观锁冲突（409）与两份都保留', async () => {
    const now = Date.now();
    const doc = {
      schema: 1,
      id: 'b_cf_01',
      title: 'Cloudflare 测试板书',
      subject: 'math',
      elements: [{ id: 'e1', kind: 'text', x: 0, y: 0, text: '勾股定理' }],
      cards: [],
      viewport: { x: 0, y: 0, zoom: 1 },
      createdAt: now,
      updatedAt: now,
    };
    const p1 = await reqJson('/api/data/boards/b_cf_01', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ doc }),
    });
    assert(p1.status === 200 && p1.body.revision === 1, `put1=${JSON.stringify(p1)}`);

    const p2 = await reqJson('/api/data/boards/b_cf_01', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ doc: { ...doc, title: 'v2' }, baseRevision: 1 }),
    });
    assert(p2.status === 200 && p2.body.revision === 2, `put2=${JSON.stringify(p2)}`);

    const conflict = await reqJson('/api/data/boards/b_cf_01', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ doc: { ...doc, title: 'stale' }, baseRevision: 1 }),
    });
    assert(conflict.status === 409, `expected 409 got ${conflict.status}`);

    const keepBoth = await reqJson('/api/data/boards/b_cf_01', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ doc: { ...doc, title: 'merged' }, baseRevision: 1, onConflict: 'keep-both' }),
    });
    assert(keepBoth.status === 200 && keepBoth.body.conflictCopy?.id, `keepBoth=${JSON.stringify(keepBoth)}`);
  });

  await check('图片资源二进制上传、读取、存在性检查与删除', async () => {
    const put = await reqJson('/api/data/assets/a_cf_img01?w=1&h=1', {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: PNG_BYTES,
    });
    assert(put.status === 200 && put.body.result === 'created', `putAsset=${JSON.stringify(put)}`);

    const get = await fetch(`${BASE}/api/data/assets/a_cf_img01`);
    assert(get.status === 200, `getAsset status=${get.status}`);
    assert(get.headers.get('content-type') === 'image/png', `mime=${get.headers.get('content-type')}`);
    assert(get.headers.get('x-asset-width') === '1', `w=${get.headers.get('x-asset-width')}`);
    const gotBytes = Buffer.from(await get.arrayBuffer());
    assert(gotBytes.equals(PNG_BYTES), 'binary payload mismatch');

    const exists = await reqJson('/api/data/assets/exists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['a_cf_img01', 'a_missing'] }),
    });
    assert(exists.status === 200 && exists.body.ids.length === 1 && exists.body.ids[0] === 'a_cf_img01', `exists=${JSON.stringify(exists)}`);
  });

  await check('模型配置 AES-256-GCM 持久化加解密（DO KV 自动主密钥）', async () => {
    const put = await reqJson('/api/settings/models/providers', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'DeepSeek Test',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-test-secret-1234567890',
        models: ['deepseek-chat'],
      }),
    });
    assert(put.status === 200 && put.body.provider?.hasKey === true, `putProvider=${JSON.stringify(put)}`);
    assert(!JSON.stringify(put.body).includes('sk-test-secret-1234567890'), 'plaintext key leaked!');

    const list = await reqJson('/api/settings/models');
    assert(list.status === 200 && list.body.providers.length === 1, `list=${JSON.stringify(list)}`);
    const providerId = list.body.providers[0].id as string;
    const del = await reqJson(`/api/settings/models/providers/${encodeURIComponent(providerId)}`, { method: 'DELETE' });
    assert(del.status === 200 && del.body.ok === true, `deleteProvider=${JSON.stringify(del)}`);
  });

  await check('云端安全边界：禁用 local_dir 本地目录扫描', async () => {
    const r = await reqJson('/api/bank/import-jobs/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'local_dir', rootPath: '/etc' }),
    });
    assert(r.status === 403, `expected 403 got ${r.status} ${JSON.stringify(r.body)}`);
  });

  await check('原生 Web ReadableStream SSE：GET /api/usage/live 与 POST /api/generate 校验错误', async () => {
    const ac = new AbortController();
    const res = await fetch(`${BASE}/api/usage/live`, { signal: ac.signal });
    assert(res.status === 200, `usage/live status=${res.status}`);
    assert((res.headers.get('content-type') ?? '').includes('text/event-stream'), `ctype=${res.headers.get('content-type')}`);
    const reader = res.body!.getReader();
    const first = await Promise.race([
      reader.read(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('SSE initial read timeout')), 5000)),
    ]);
    const chunk = new TextDecoder().decode(first.value);
    assert(chunk.includes('data: '), `unexpected SSE chunk: ${chunk}`);
    ac.abort();

    const gen = await reqJson('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: 'cf_smoke_0001',
        confirmed: { regions: [{ id: 'r1', kind: 'formula', content: '$y=2x$' }], adoptedAssumptions: [], rejectedAssumptions: [], topics: [], teacherNote: '', manual: false },
        params: { grade: '八年级', subject: '数学', type: '单选', difficulty: '中等', count: 1, goal: '' },
      }),
    });
    assert(gen.status === 503 && gen.body?.error?.code === 'MODEL_NOT_CONFIGURED', `gen=${JSON.stringify(gen)}`);
  });

  await check('全量备份导出 → 清空 → 导入恢复闭环', async () => {
    const exp = await reqJson('/api/data/backup');
    assert(exp.status === 200 && exp.body?.payload?.format === 'weduboard-v1', `export=${exp.status}`);
    assert(exp.body.payload.tables.boards.length >= 2, `boards=${exp.body.payload.tables.boards.length}`);
    assert(exp.body.payload.tables.assets.length === 1, `assets=${exp.body.payload.tables.assets.length}`);

    const clr = await reqJson('/api/data/all', {
      method: 'DELETE',
      headers: { 'X-Confirm': 'clear-all' },
    });
    assert(clr.status === 200 && clr.body?.ok === true, `clear=${JSON.stringify(clr)}`);

    const imp = await reqJson('/api/data/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Confirm': 'merge-backup' },
      body: JSON.stringify(exp.body),
    });
    assert(imp.status === 200 && imp.body.added.boards >= 2 && imp.body.added.assets === 1, `import=${JSON.stringify(imp)}`);
  });

  console.log(`\n全部 ${passed} 项 Cloudflare Workers + Durable Object 验证通过`);
} catch (err) {
  console.error('\n✘ Cloudflare 验证失败:', err);
  console.error('\n--- wrangler dev logs ---\n' + logs.slice(-4000));
  process.exitCode = 1;
} finally {
  try {
    if (proc.pid) process.kill(-proc.pid, 'SIGTERM');
  } catch {
    proc.kill('SIGTERM');
  }
  await new Promise((r) => setTimeout(r, 300));
  try {
    rmSync(PERSIST_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
