# Cloudflare Workers（GitHub 直连）全栈部署指南

本项目已支持通过 **Cloudflare Workers（Static Assets）+ SQLite-backed Durable Objects（+ 可选 R2）** 直接连接 GitHub 仓库实现全栈无服务器部署：

- **前端（`web/dist`）**：由 Workers Static Assets 在 Cloudflare 全球边缘直接托管（零冷启动、SPA 自动回退、安全响应头）。
- **后端（`server/` + `cloudflare/`）**：全部 `/api/*` 路由至 SQLite-backed Durable Object：
  - 复用 `server/src/storage/repo.ts` 完整 SQLite 业务与 17 个版本表迁移（通过 `cloudflare/doSqlite.ts` 适配 DO 同步 SQLite API）；
  - AI 流式出题（`/api/generate`）、教研编排（`/api/harness/orchestrate`）、模型活动推送（`/api/usage/live`）与题库导入进度（`/api/bank/import-jobs/:jobId/events`）通过 Workers 原生 Web `ReadableStream` 输出，不受 120s 硬截断；
  - 可选绑定 **Cloudflare R2** 外置图片二进制（突破 DO SQLite 单行 8 MB 限制）；未绑定 R2 时自动回退到 DO SQLite 内联 BLOB（默认限制单图 ≤ 6 MB），开箱即用。

> **套餐说明**：虽然 SQLite Durable Objects 已开放 Workers Free 套餐（1 GB/实例），但 Free 套餐的 **10 ms/请求 CPU 上限**容易在复杂路由与 JSON 校验时超限。生产完整运行建议开通 **Workers Paid（\$5/月）**，并在 `wrangler.jsonc` 中取消 `limits.cpu_ms` 注释。

---

## 一、GitHub 仓库直连一键部署（Workers Builds）

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → 左侧菜单 **Workers & Pages** → 点击 **Create** → 选择 **Import a repository（连接 GitHub）**。
2. 授权并选中你的 `weduboard` 仓库与分支（例如 `main`）。
3. 填写构建与部署配置：
   - **Project name**：`weduboard`（与 `wrangler.jsonc` 中 `name` 一致）
   - **Build command**：`npm run build:cf`
   - **Deploy command**：`npx wrangler deploy`
   - **Root directory**：留空（仓库根目录）
4. 点击 **Save and Deploy**，Cloudflare 会自动安装依赖、构建前端并部署 Worker 与 SQLite Durable Object。此后每次 `git push` 都会自动重新部署。

---

## 二、配置生产密钥（强烈建议）

公网部署请务必保护你的数据与模型额度。在 Worker 详情页 → **Settings → Variables and Secrets** 中添加以下 **Secret**（或本地执行 `npx wrangler secret put <KEY>`）：

| 变量名 | 是否必填 | 说明 |
| :--- | :--- | :--- |
| `WEDUBOARD_ACCESS_CODES` | **强烈建议** | 体验码（多个用英文逗号分隔，如 `code1,code2`）。配置后读写板书、题库、模型设置与 AI 出题均需输入体验码 |
| `WEDUBOARD_MASTER_KEY` | 建议 | 64 位十六进制或任意高强度随机串，用于 AES-256-GCM 加密你在网页设置面板中保存的模型 API Key。未配置时 DO 会在持久化 KV 中自动生成并保存一个主密钥 |
| `WEDUBOARD_AI_BASE_URL` | 可选 | 默认 OpenAI 兼容网关地址（不填也可部署后直接在网页「设置 → 模型」中加密配置） |
| `WEDUBOARD_AI_API_KEY` | 可选 | 默认模型 API Key |
| `WEDUBOARD_AI_MODEL` | 可选 | 默认模型 ID |

> **零信任登录加固（可选）**：也可以在 Cloudflare Zero Trust → **Access → Applications** 中为自定义域名开启邮箱 OTP / GitHub / Google 登录保护（50 用户内免费），与体验码双保险。

---

## 三、可选进阶配置

### 1. 启用 R2 存储大图片（推荐长期使用）

1. 在 Cloudflare Dashboard → **R2 Object Storage** 创建名为 `weduboard-assets` 的存储桶（或执行 `npx wrangler r2 bucket create weduboard-assets`）。
2. 取消 `wrangler.jsonc` 中 `r2_buckets` 代码块的注释并提交推送：
   ```jsonc
   "r2_buckets": [
     {
       "binding": "ASSETS_BUCKET",
       "bucket_name": "weduboard-assets"
     }
   ]
   ```
3. 生效后新上传的图片会自动存入 R2（按工作区前缀隔离），原有已存在 SQLite 内的图片仍可无缝读取。

### 2. 多人按体验码隔离独立数据库（`per-code` 模式）

默认 `WEDUBOARD_TENANT_MODE = "single"` 表示所有授权访问者共享同一个工作区。若希望不同老师使用不同体验码时**各自拥有完全独立的 SQLite 数据库与模型配置**：

1. 配置多个 `WEDUBOARD_ACCESS_CODES`（如 `teacher-a,teacher-b`）；
2. 在 `wrangler.jsonc` 或 Dashboard 变量中将 `WEDUBOARD_TENANT_MODE` 改为 `per-code`。

---

## 四、本地联调与验证

```bash
# 1. 类型检查（包含 cloudflare/ 目录）
npm run typecheck && npm run typecheck:cf

# 2. 本地模拟 Cloudflare Workers + SQLite Durable Object 运行完整应用
npm run dev:cf

# 3. 命令行直接手动部署（需先 npx wrangler login）
npm run deploy:cf
```

本地调试 Secrets 可创建 `.dev.vars`（已加入 `.gitignore`）：
```ini
WEDUBOARD_ACCESS_CODES=dev-secret-123
WEDUBOARD_MASTER_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
```

---

## 五、与本地/桌面版的已知差异

- **本机文件夹扫描（`local_dir`）与本机 CLI OCR 不可用**：云端模式下自动禁用服务器本地路径扫描，请直接使用浏览器「选择文件夹上传」模式并配置多模态视觉模型识图。
- **全量 JSON 备份上限**：受 Workers 128 MB 内存限制，默认将单次备份导出/导入上限设为 `20 MB`（`WEDUBOARD_BACKUP_MAX_BYTES`）；大规模数据备份可直接使用 Cloudflare CLI 导出整库 `.sqlite` 文件：
  ```bash
  npx cf durable-objects export --worker weduboard --class WeduBoardDO --name default
  ```
- **开源许可提醒**：本项目采用 AGPL-3.0 + 商业双许可，通过公网对外提供修改后的服务请遵守 [LICENSE](../LICENSE) 与 [COMMERCIAL-LICENSE.md](../COMMERCIAL-LICENSE.md)。
