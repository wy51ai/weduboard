// iPad 内嵌后端的可嵌入性验证：
// - isMacDesktop() 在设置 WEDUBOARD_EMBEDDED 时必须为 false（即使运行在 macOS 上）；
// - 未设置时与 process.platform === 'darwin' 一致；
// - server/src 中除 platform.ts 外不允许再出现直接的 process.platform 判断；
// - corsOrigin 跨域钩子：匹配 Origin 的请求带跨域头并暴露 X-Asset-*，预检 204 无需令牌；
//   其他 Origin 与未启用时（桌面/浏览器现状）没有任何跨域头。
// 全部使用临时数据库，离线、不联网、不调用模型。用法：npm run check:embedded
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
let n = 0;
const ok = (name: string) => console.log(`✔ ${++n}. ${name}`);

process.env.LOG_LEVEL = 'silent';
process.env.WEDUBOARD_ACCESS_CODES = '';

const srv = (p: string) => new URL(`../server/src/${p}`, import.meta.url).href;

// ---------- 1) isMacDesktop ----------
process.env.WEDUBOARD_EMBEDDED = 'ios';
const { isMacDesktop } = await import(srv('platform.ts'));
assert.equal(isMacDesktop(), false, '设置 WEDUBOARD_EMBEDDED 后 isMacDesktop() 必须返回 false');
ok('设置 WEDUBOARD_EMBEDDED=ios 时 isMacDesktop() 返回 false');

delete process.env.WEDUBOARD_EMBEDDED;
assert.equal(isMacDesktop(), process.platform === 'darwin');
ok(`未设置时 isMacDesktop() 与平台判断一致（当前平台 ${process.platform}）`);

// ---------- 2) server/src 中不再有直接的 process.platform 判断 ----------
function walkTs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? walkTs(p) : e.name.endsWith('.ts') ? [p] : [];
  });
}
const srcRoot = new URL('../server/src', import.meta.url).pathname;
const offenders = walkTs(srcRoot)
  .filter((f) => !f.endsWith('platform.ts'))
  .filter((f) => readFileSync(f, 'utf8').includes('process.platform'));
assert.deepEqual(offenders, [], `以下文件仍直接判断 process.platform：\n${offenders.join('\n')}`);
ok('server/src 中没有直接的 process.platform 判断（platform.ts 除外）');

// ---------- 3) corsOrigin 跨域钩子（buildApp inject，不监听端口） ----------
const { openDatabase } = await import(srv('storage/sqlite.ts'));
const { Repo } = await import(srv('storage/repo.ts'));
const { buildApp } = await import(srv('app.ts'));
const { describeNetworkError } = await import(srv('harness/modelRouter.ts'));

const tmp = mkdtempSync(join(tmpdir(), 'wb-embedded-'));
const db = openDatabase(join(tmp, 'repo.sqlite'));
const repo = new Repo(db);
const APP_ORIGIN = 'capacitor://localhost';

const corsApp = await buildApp(repo, { logger: false, serveWeb: false, corsOrigin: APP_ORIGIN });

// 匹配 Origin 的普通请求：跨域头 + 暴露 X-Asset-*
let res = await corsApp.inject({ method: 'GET', url: '/api/health', headers: { origin: APP_ORIGIN } });
assert.equal(res.statusCode, 200, `/api/health 应为 200（实际 ${res.statusCode}）`);
assert.equal(res.headers['access-control-allow-origin'], APP_ORIGIN);
assert.equal(res.headers['vary'], 'Origin');
assert.ok(String(res.headers['access-control-expose-headers']).includes('X-Asset-Width'));
ok('匹配 Origin 的 GET /api/health 返回跨域头并暴露 X-Asset-*');

// 匹配 Origin 的预检：204 + 允许的请求头与方法
res = await corsApp.inject({
  method: 'OPTIONS',
  url: '/api/data/board',
  headers: { origin: APP_ORIGIN, 'access-control-request-method': 'PUT' },
});
assert.equal(res.statusCode, 204);
assert.equal(res.headers['access-control-allow-origin'], APP_ORIGIN);
assert.equal(res.headers['access-control-allow-headers'], 'Content-Type, X-Access-Code, X-Confirm, X-Desktop-Token');
assert.equal(res.headers['access-control-allow-methods'], 'GET, PUT, POST, PATCH, DELETE, OPTIONS');
ok('匹配 Origin 的预检返回 204 与允许的请求头/方法');

// 其他 Origin：普通请求与预检都没有跨域头
res = await corsApp.inject({ method: 'GET', url: '/api/health', headers: { origin: 'https://evil.example' } });
assert.equal(res.statusCode, 200);
assert.equal(res.headers['access-control-allow-origin'], undefined);
res = await corsApp.inject({ method: 'OPTIONS', url: '/api/health', headers: { origin: 'https://evil.example' } });
assert.equal(res.headers['access-control-allow-origin'], undefined);
res = await corsApp.inject({ method: 'GET', url: '/api/health' });
assert.equal(res.headers['access-control-allow-origin'], undefined);
ok('其他 Origin 与无 Origin 的请求都没有跨域头');

// 未启用 corsOrigin：与现状一致
const plainApp = await buildApp(repo, { logger: false, serveWeb: false });
res = await plainApp.inject({ method: 'GET', url: '/api/health', headers: { origin: APP_ORIGIN } });
assert.equal(res.headers['access-control-allow-origin'], undefined);
res = await plainApp.inject({ method: 'OPTIONS', url: '/api/health', headers: { origin: APP_ORIGIN } });
assert.notEqual(res.statusCode, 204);
ok('未启用 corsOrigin 时不存在跨域头（桌面/浏览器行为不变）');

// 令牌与跨域共存：预检不需要令牌，普通请求仍需令牌
const tokenApp = await buildApp(repo, { logger: false, serveWeb: false, corsOrigin: APP_ORIGIN, desktopToken: 't0ken' });
res = await tokenApp.inject({
  method: 'OPTIONS',
  url: '/api/data/board',
  headers: { origin: APP_ORIGIN, 'access-control-request-method': 'PUT' },
});
assert.equal(res.statusCode, 204);
res = await tokenApp.inject({ method: 'GET', url: '/api/health', headers: { origin: APP_ORIGIN } });
assert.equal(res.statusCode, 403);
res = await tokenApp.inject({ method: 'GET', url: '/api/health', headers: { origin: APP_ORIGIN, 'x-desktop-token': 't0ken' } });
assert.equal(res.statusCode, 200);
ok('开启令牌时预检无需令牌，普通请求仍需携带令牌');

await Promise.allSettled([corsApp.close(), plainApp.close(), tokenApp.close()]);

// ---------- 4) startEmbedded：随机端口 + 令牌 + 数据库落在数据目录 ----------
process.env.WEDUBOARD_EMBEDDED = 'ios';
const { startEmbedded } = await import(srv('embedded.ts'));
const dataDir = join(tmp, 'data');
const embedded = await startEmbedded({ dataDir, appVersion: 'test' });
const inj = (extra: Record<string, string> = {}) =>
  embedded.app.inject({ method: 'GET', url: '/api/health', headers: { origin: APP_ORIGIN, ...extra } });
res = await inj();
assert.equal(res.statusCode, 403, '不带令牌的内嵌后端请求应被拒绝');
res = await inj({ 'x-desktop-token': embedded.token });
assert.equal(res.statusCode, 200);
assert.ok(embedded.port > 0, `应拿到实际端口（${embedded.port}）`);
assert.ok(existsSync(join(dataDir, 'weduboard.sqlite')), '数据库文件应出现在数据目录');
ok(`startEmbedded：随机端口 ${embedded.port} + 令牌校验 + 数据库落在数据目录`);
await embedded.close();
delete process.env.WEDUBOARD_EMBEDDED;

// ---------- 5) fetch 垫片（nodejs-mobile 无 WebAssembly 运行时） ----------
const require_ = (await import('node:module')).createRequire(import.meta.url);
const { installFetchShim } = require_(new URL('../ios/node/fetch-shim.cjs', import.meta.url).href);
installFetchShim({ force: true });
ok('fetch 垫片已强制安装（真实运行时由 entry.cjs 按 WebAssembly 特性检测启用）');

let crossOriginBase = '';
let crossOriginReached = false;
const crossOriginServer = createServer((_req, res) => {
  crossOriginReached = true;
  res.writeHead(200);
  res.end('should not be reached');
});
await new Promise<void>((r) => crossOriginServer.listen(0, '127.0.0.1', r));
crossOriginBase = `http://127.0.0.1:${(crossOriginServer.address() as AddressInfo).port}`;

const testServer = createServer((req, res) => {
  if (req.url === '/json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ a: 1 }));
  } else if (req.url === '/echo') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, body, token: req.headers['x-token'] ?? null }));
    });
  } else if (req.url === '/sse') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"n":1}\n\n');
    setTimeout(() => {
      res.write('data: {"n":2}\n\n');
      res.end();
    }, 30);
  } else if (req.url === '/sse-abort') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
    setTimeout(() => {
      try {
        res.write('data: second\n\n');
      } catch {
        /* 已被客户端中止 */
      }
    }, 200);
  } else if (req.url === '/redirect') {
    res.writeHead(302, { location: '/json' });
    res.end();
  } else if (req.url === '/redirect-cross-307') {
    res.writeHead(307, { location: `${crossOriginBase}/target` });
    res.end();
  } else if (req.url === '/multipart') {
    let body = Buffer.alloc(0);
    req.on('data', (c) => (body = Buffer.concat([body, c])));
    req.on('end', () => {
      const ct = String(req.headers['content-type'] ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ct, hasFile: body.includes('filename="reference.png"'), bytes: body.length }));
    });
  } else if (req.url === '/slow') {
    setTimeout(() => {
      try {
        res.writeHead(200);
        res.end();
      } catch {
        /* 已被客户端中止 */
      }
    }, 500);
  } else {
    res.writeHead(404);
    res.end();
  }
});
await new Promise<void>((r) => testServer.listen(0, '127.0.0.1', r));
const shimBase = `http://127.0.0.1:${(testServer.address() as AddressInfo).port}`;

const jsonRes = await fetch(`${shimBase}/json`);
assert.equal(jsonRes.ok, true);
assert.equal((await jsonRes.json()).a, 1);
ok('垫片 fetch：GET JSON');

const echoRes = await fetch(`${shimBase}/echo`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-token': 't1' },
  body: JSON.stringify({ q: 7 }),
});
assert.equal(echoRes.status, 200);
const echo = (await echoRes.json()) as { method: string; body: string; token: string };
assert.equal(echo.method, 'POST');
assert.equal(JSON.parse(echo.body).q, 7);
assert.equal(echo.token, 't1');
ok('垫片 fetch：POST + 请求头透传');

const sseRes = await fetch(`${shimBase}/sse`);
assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
const reader = sseRes.body!.getReader();
const decoder = new TextDecoder();
let sseText = '';
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  sseText += decoder.decode(value, { stream: true });
}
assert.equal((sseText.match(/data:/g) ?? []).length, 2);
ok('垫片 fetch：响应 body 为可读流（SSE 流式）');

const sseAbort = new AbortController();
const abortRes = await fetch(`${shimBase}/sse-abort`, { signal: sseAbort.signal });
const abortReader = abortRes.body!.getReader();
const firstSseChunk = await abortReader.read();
assert.equal(firstSseChunk.done, false);
sseAbort.abort();
await assert.rejects(abortReader.read(), (e: Error) => e.name === 'AbortError');
ok('垫片 fetch：读取首段后 abort，中止后续正文读取');

const redirectRes = await fetch(`${shimBase}/redirect`);
assert.equal((await redirectRes.json()).a, 1);
ok('垫片 fetch：302 重定向跟随');

await assert.rejects(fetch(`${shimBase}/redirect-cross-307`, {
  method: 'POST',
  headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
  body: '{"question":"private"}',
}), (e: TypeError) => {
  assert.match((e.cause as Error).message, /跨源重定向/);
  return true;
});
assert.equal(crossOriginReached, false);
ok('垫片 fetch：拒绝跨源 307 重定向');

const form = new FormData();
form.set('model', 'img-1');
form.set('image', new Blob([Buffer.from('PNGDATA')], { type: 'image/png' }), 'reference.png');
const mpRes = await fetch(`${shimBase}/multipart`, { method: 'POST', headers: { Authorization: 'Bearer k' }, body: form });
const mp = (await mpRes.json()) as { ct: string; hasFile: boolean };
assert.match(mp.ct, /^multipart\/form-data; boundary=/);
assert.equal(mp.hasFile, true);
ok('垫片 fetch：FormData（含 Blob 文件）multipart 编码');

await assert.rejects(
  fetch(`${shimBase}/slow`, { signal: AbortSignal.timeout(80) }),
  (e: Error) => e.name === 'AbortError' || e.name === 'TimeoutError',
);
ok('垫片 fetch：AbortSignal 超时中止');

await assert.rejects(fetch('http://127.0.0.1:1/x'), (e: TypeError) => {
  assert.match(describeNetworkError(e), /ECONNREFUSED/);
  return true;
});
ok('垫片 fetch：连接失败保留底层错误码（供 describeNetworkError 显示）');

testServer.close();
crossOriginServer.close();

rmSync(tmp, { recursive: true, force: true });

console.log(`\n全部通过（${n} 项）`);
