// 本机零依赖预览入口：加载示例站点、内存 SQLite 与默认演示邀请码，在 127.0.0.1 上直接体验门禁流程
import http from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from './gate/worker.js';
import { createGate, loadSite, openDb } from './shell.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT || 4187);
const siteDir = resolve(process.env.SITE_DIR || join(here, 'sample-site'));
const inviteCodes = process.env.INVITE_CODES || 'open sesame';
const passSecret = process.env.PASS_SECRET || 'ruochu-gate-local-preview-secret';

const assets = loadSite(siteDir);
const db = openDb(':memory:');
const inner = createGate({
  worker,
  assets,
  db,
  bindings: { INVITE_CODES: inviteCodes, PASS_SECRET: passSecret },
});

// 本机预览不经过反向代理，自动补上本地访客地址与 https 协议头，避免触发 502 或 301
const previewServer = http.createServer((req, res) => {
  if (!req.headers['x-forwarded-for']) req.headers['x-forwarded-for'] = req.socket?.remoteAddress || '127.0.0.1';
  if (!req.headers['x-forwarded-proto']) req.headers['x-forwarded-proto'] = 'https';
  inner.emit('request', req, res);
});

previewServer.listen(port, '127.0.0.1', () => {
  console.log(`Ruochu Gate 本机预览已启动: http://127.0.0.1:${port}/`);
  console.log(`演示邀请码: ${inviteCodes}`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    previewServer.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
