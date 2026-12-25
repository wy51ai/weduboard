#!/usr/bin/env node
// 构建 iPad 包的第一段：暂存网页 → 注入 shell.js →（原生工程就绪后）cap sync。
// 内嵌后端的组装在任务 2.4 中加入本脚本。只在 ios/ 内产生文件；
// Node < 24 时在改动任何文件之前退出（Capacitor CLI 要求 Node ≥ 24）。
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url)); // ios/scripts
const root = resolve(here, '..'); // ios/（Capacitor 应用根目录）
const repo = resolve(root, '..'); // 仓库根目录

const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor < 24) {
  console.error(`iPad 构建需要 Node 24 及以上（当前 ${process.versions.node}）。`);
  console.error('请改用 Node 24+，例如：npx -p node@24 node scripts/prepare.mjs');
  process.exit(1);
}

const webDist = resolve(repo, 'web', 'dist');
if (!existsSync(join(webDist, 'index.html'))) {
  console.error('未找到 web/dist/index.html：请先在仓库根目录执行 npm run build -w web');
  process.exit(1);
}

// 1. 暂存网页资源到 ios/www（capacitor.config.ts 的 webDir）
const www = join(root, 'www');
rmSync(www, { recursive: true, force: true });
cpSync(webDist, www, { recursive: true });

// 2. 注入 shell.js：同步脚本放在 <head> 最前面，先于应用模块执行
cpSync(join(root, 'shell', 'shell.js'), join(www, 'shell.js'));
const indexPath = join(www, 'index.html');
const html = readFileSync(indexPath, 'utf8');
if (!/src="\.\/shell\.js"|src="shell\.js"/.test(html)) {
  const injected = html.replace(/<head(\s[^>]*)?>/i, (m) => `${m}\n    <script src="shell.js"></script>`);
  if (injected === html) {
    console.error('注入失败：在 index.html 中找不到 <head>。');
    process.exit(1);
  }
  writeFileSync(indexPath, injected);
}

// 3. 组装内嵌后端（server/dist + 生产依赖 → ios/www/nodejs/）
const serverDist = resolve(repo, 'server', 'dist');
if (!existsSync(join(serverDist, 'index.js'))) {
  console.error('未找到 server/dist/index.js：请先在仓库根目录执行 npm run build -w server');
  process.exit(1);
}
const nodeDir = join(www, 'nodejs');
rmSync(nodeDir, { recursive: true, force: true });
// 只带清单与入口；依赖（含 npm 的 .bin 软链）由下一步统一解引用复制
cpSync(join(root, 'node'), nodeDir, {
  recursive: true,
  filter: (src) => !/(^|\/)node_modules(\/|$)/.test(src),
});
cpSync(serverDist, join(nodeDir, 'dist'), { recursive: true });
// 生产依赖：ios/node 里 npm ci --omit=dev（依赖已就绪时跳过），随后整体复制。
// 复制时解引用符号链接并排除 .bin（npm 的 bin 桩是指向包内脚本的软链接，
// iOS 安装器拒绝应用包内的符号链接——实测 installd 报 invalid symlink）。
const nodeDeps = join(root, 'node', 'node_modules');
if (!existsSync(join(nodeDeps, 'fastify', 'package.json'))) {
  execFileSync('npm', ['ci', '--omit=dev'], { cwd: join(root, 'node'), stdio: 'inherit' });
}
cpSync(nodeDeps, join(nodeDir, 'node_modules'), {
  recursive: true,
  dereference: true,
  filter: (src) => !/(^|\/)\.bin(\/|$)/.test(src),
});
// 版本戳：与根 package.json 保持一致（服务端版本号从最近的 package.json 读取）
const rootPkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const nodePkgPath = join(nodeDir, 'package.json');
const nodePkg = JSON.parse(readFileSync(nodePkgPath, 'utf8'));
nodePkg.version = rootPkg.version;
writeFileSync(nodePkgPath, `${JSON.stringify(nodePkg, null, 2)}\n`);

// 4. 同步到原生工程（工程由 npx cap add ios 生成；未生成时跳过）
const capBin = join(root, 'node_modules', '@capacitor', 'cli', 'bin', 'capacitor');
if (existsSync(join(root, 'App', 'App.xcodeproj'))) {
  execFileSync(process.execPath, [capBin, 'sync', 'ios'], { cwd: root, stdio: 'inherit' });
  // cap sync 会按依赖图中的最高平台版本重写 Package.swift，但模板仍是 swift-tools 5.9，
  // 不支持 .v18（Xcode 27 实测报 'v18' is unavailable）。压回 .v16 即可：应用部署目标 18.2
  // 由 Xcode 工程的 IPHONEOS_DEPLOYMENT_TARGET 控制，与包的平台声明无关。
  const appPackage = join(root, 'App', 'CapApp-SPM', 'Package.swift');
  if (existsSync(appPackage)) {
    const pkg = readFileSync(appPackage, 'utf8');
    const patched = pkg.replace(/platforms: \[\.iOS\(\.v1[0-9]\)\]/, 'platforms: [.iOS(.v16)]');
    if (patched !== pkg) writeFileSync(appPackage, patched);
  }
} else {
  console.log('（尚未生成 iOS 原生工程：跳过 cap sync。先执行 npx cap add ios。）');
}

console.log('prepare 完成：ios/www 已就绪。');
