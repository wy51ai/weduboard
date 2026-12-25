// iPad 壳适配层（ios/shell/shell.js）的逻辑验证：在 Node 中用假的 window.Capacitor 与 fetch 断言——
// - 未就绪时 /api 请求立即被拒绝且不调用真实 fetch，错误携带 offlineNote（离线横幅文案）；
// - serverReady 后请求被改写到 http://127.0.0.1:<port> 并附加 X-Desktop-Token；
// - serverError / 15 秒超时时进入降级，/api 请求同样被短路；
// - 非 /api 的请求原样放行。
// 用法：npm run check:shell
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

let n = 0;
const ok = (name: string) => console.log(`✔ ${++n}. ${name}`);

const shellSource = readFileSync(new URL('../ios/shell/shell.js', import.meta.url), 'utf8');
const vm = createRequire(import.meta.url)('node:vm');

/** 在受控沙盒里执行 shell.js。setTimeout 只记录不执行；用 fireTimers() 手动触发（模拟 15 秒超时）。 */
function runShell({ cap, fetchImpl }: { cap?: unknown; fetchImpl?: (url: string, init?: unknown) => Promise<unknown> } = {}) {
  const calls: { url: string; init: unknown }[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const sandbox: Record<string, unknown> = {
    console,
    URL,
    Headers,
    Request: class {
      url: string;
      constructor(input: unknown) {
        this.url = typeof input === 'string' ? input : String((input as { url: string }).url);
      }
    },
    setTimeout: (fn: () => void, ms: number) => {
      timers.push({ fn, ms });
      return timers.length;
    },
  };
  const windowObj: Record<string, unknown> = {
    fetch:
      fetchImpl ??
      (() => {
        throw new Error('real fetch should not be called');
      }),
    location: { href: 'https://capacitor.localhost/index.html' },
  };
  if (cap !== undefined) windowObj.Capacitor = cap;
  sandbox.window = windowObj;
  vm.createContext(sandbox);
  vm.runInContext(shellSource, sandbox, { filename: 'shell.js' });
  const shell = windowObj.weduboardShell as {
    whenReady: () => Promise<{ degraded?: boolean; message?: string }>;
    shareFile: (b: Blob, n: string) => Promise<unknown>;
  };
  const fetchApi = windowObj.fetch as (input: string | { url: string }, init?: Record<string, unknown>) => Promise<unknown>;
  return {
    window: { fetch: fetchApi, shell },
    calls,
    fireTimers: () => {
      const list = timers.slice();
      timers.length = 0;
      for (const t of list) t.fn();
    },
    timers,
  };
}

type Listener = (event: { eventName: string; args: unknown[] }) => void;

function makeCap() {
  const listeners: Record<string, Listener[]> = {};
  return {
    cap: {
      addListener: (_plugin: string, event: string, fn: Listener) => {
        (listeners[event] ??= []).push(fn);
        return { remove: async () => undefined };
      },
    },
    send(event: string, payload: unknown) {
      // Nodejs 插件只有一条 'message' 监听通道，事件名与参数在载荷里
      for (const fn of listeners['message'] ?? []) fn({ eventName: event, args: [payload] });
    },
  };
}

// ---------- 1) 未就绪：/api 请求短路，不调用真实 fetch ----------
{
  const { cap } = makeCap();
  let realCalls = 0;
  const { window } = runShell({
    cap,
    fetchImpl: () => {
      realCalls++;
      return Promise.resolve(new Response('{}'));
    },
  });
  await assert.rejects(
    window.fetch('/api/data/board', { method: 'GET' }),
    (e: Error & { offlineNote?: string }) => {
      assert.match(e.message, /本地服务未能启动/);
      assert.equal(e.offlineNote, '本地服务未能启动，改动暂存本机，请重新打开应用');
      return true;
    },
  );
  assert.equal(realCalls, 0, '未就绪时不得调用真实 fetch');
  ok('未就绪时 /api 请求立即短路并携带 offlineNote');
}

// ---------- 2) serverReady 后：改写基址并附加令牌 ----------
{
  const { cap, send } = makeCap();
  const seen: { url: string; init: Record<string, unknown> }[] = [];
  const { window } = runShell({
    cap,
    fetchImpl: (url: string, init: Record<string, unknown>) => {
      seen.push({ url: String(url), init: init ?? {} });
      return Promise.resolve(new Response('{}'));
    },
  });
  send('serverReady', { port: 45678, token: 'tok-1' });
  await window.shell.whenReady();
  await window.fetch('/api/data/board');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'http://127.0.0.1:45678/api/data/board');
  // headers 对象创建在 VM 沙盒里（跨 realm），用 JSON 比较而不是 deepStrictEqual
  assert.equal(JSON.stringify(seen[0].init.headers), JSON.stringify({ 'X-Desktop-Token': 'tok-1' }));
  await window.fetch('/api/bank/extract', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  assert.equal(
    JSON.stringify(seen[1].init.headers),
    JSON.stringify({ 'Content-Type': 'application/json', 'X-Desktop-Token': 'tok-1' }),
  );
  ok('serverReady 后 /api 请求改写到内嵌后端并附加 X-Desktop-Token');
}

// ---------- 3) 非 /api 请求原样放行 ----------
{
  const { cap } = makeCap();
  const seen: string[] = [];
  const { window } = runShell({
    cap,
    fetchImpl: (url: string) => {
      seen.push(String(url));
      return Promise.resolve(new Response('{}'));
    },
  });
  await window.fetch('https://example.com/other');
  await window.fetch('sw.js');
  assert.deepEqual(seen, ['https://example.com/other', 'sw.js']);
  ok('非 /api 请求原样放行，不改写、不加令牌');
}

// ---------- 4) serverError：降级短路 ----------
{
  const { cap, send } = makeCap();
  let realCalls = 0;
  const { window } = runShell({
    cap,
    fetchImpl: () => {
      realCalls++;
      return Promise.resolve(new Response('{}'));
    },
  });
  send('serverError', { message: '数据库打不开' });
  const ready = await window.shell.whenReady();
  assert.equal(ready.degraded, true);
  assert.equal(ready.message, '数据库打不开');
  await assert.rejects(
    window.fetch('/api/data/board'),
    (e: Error & { offlineNote?: string }) => e.offlineNote === '本地服务未能启动，改动暂存本机，请重新打开应用',
  );
  assert.equal(realCalls, 0);
  ok('serverError 后进入降级，/api 请求仍被短路');
}

// ---------- 5) 15 秒超时降级 ----------
{
  const { cap } = makeCap();
  const { window, fireTimers, timers } = runShell({ cap });
  assert.deepEqual(timers.map((t) => t.ms), [15000], '就绪门只安排一个 15 秒定时器');
  fireTimers();
  const ready = await window.shell.whenReady();
  assert.equal(ready.degraded, true);
  ok('15 秒超时后降级，whenReady 放行');
}

console.log(`\n全部通过（${n} 项）`);
