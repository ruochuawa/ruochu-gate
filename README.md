# Ruochu Gate — 静态站点邀请码门禁与双端运行壳

一套零外部依赖的静态站点邀请码门禁，核心逻辑（`gate/worker.js`）既可以直接部署到 Cloudflare Workers + Assets + D1，也可以通过 `shell.mjs` + `server.mjs` 在普通 Linux 服务器上用 Node.js 26 内置的 `node:sqlite` 原样运行。

## 功能特点

- **统一门禁拦截**：静态页面、图片、3D 模型与视频请求均先经过门禁；未持有效通行证返回 `401` 并呈现门禁页，绝不泄露受保护资源。
- **独立可撤销的邀请码通行证**：支持配置多个邀请码（空格/大小写/连字符自动归一化），通行证 Cookie（`__Host-pass`）绑定对应邀请码摘要——从 `INVITE_CODES` 中删掉某一个邀请码，只会让该邀请码签发的通行证失效，不影响其他访客。
- **防爆破限流与 IPv6 `/64` 聚合**：先计数再校验，同一网段连续试错 5 次触发 `429` 冷却；采用事务内原子更新，防止并发请求绕过限制。
- **大视频分片与 `Range` 断点续传**：配套 `gate/pack.mjs` 在上线前将大体积 `.mp4` 切分为 1 MB 分片并生成 `gate/videos.js`，访问时按 `Range` 请求头流式拼装返回 `206 Partial Content`。
- **双端运行壳（Cloudflare / Node.js 26）**：`shell.mjs` 启动时将静态站点载入内存并预压缩 Brotli，强制要求反向代理（如 Caddy）传入 `X-Forwarded-For` 与 `X-Forwarded-Proto`，缺头直接返回 `502` 拒绝服务。

## 本机预览与测试

需要 Node.js 26 及以上版本：

```bash
npm test
npm run preview
```

默认监听 `http://127.0.0.1:4187/`，演示邀请码为 `open sesame`。

## 自有服务器部署（反向代理 + Node.js 26）

1. 如果站点包含大视频，先执行分片打包：

```bash
node gate/pack.mjs ./your-site-dist
```

2. 通过环境变量配置邀请码、签名密钥与站点目录并启动（`server.mjs` 仅监听 `127.0.0.1`，需由前置 Caddy/Nginx 终止 TLS 并写入 `X-Forwarded-For` 与 `X-Forwarded-Proto`）：

```bash
INVITE_CODES="code one, code two" PASS_SECRET="请换成强随机密钥" SITE_DIR=./your-site-dist PORT=8787 npm start
```

## 部署到 Cloudflare Workers

1. 在 `wrangler.toml` 中将 `[assets].directory` 指向你的构建产物目录，并配置 `[[d1_databases]]`。
2. 写入密钥并部署：

```bash
npx wrangler secret put INVITE_CODES
npx wrangler secret put PASS_SECRET
npx wrangler deploy
```

## 项目结构

- `gate/worker.js`：核心门禁逻辑、通行证校验、静态资源与分片视频 `Range` 流式输出。
- `gate/pass.js`：邀请码归一化、SHA-256 签名与单码独立撤销校验。
- `gate/limit.js`：D1 / SQLite 原子试错计数与 IPv6 `/64` 聚合限流。
- `gate/page.js`：无外链、严格 CSP 的极简中文门禁页面。
- `gate/pack.mjs`：大视频 1 MB 分片工具，生成 `gate/videos.js`。
- `shell.mjs` / `server.mjs`：Node.js 26 服务器运行壳（内存静态文件表、Brotli 预压缩、`node:sqlite` 适配与 `FixedLengthStream` 补丁）。
- `local-preview.mjs`：本机零配置预览入口。
- `test/gate.test.mjs`：覆盖未授权拦截、邀请码归一化、单码撤销、限流与 IPv6 `/64` 分组、视频跨片 `206` 拼接以及 `shell.mjs` 代理校验与 Brotli 压缩的单元测试。

---

本项目由作者与 AI 协作完成设计、编码与测试。
