// 本机零证书预览：加载 sample-site 静态页与内存 SQLite，无需前置 HTTPS 反代即可在浏览器体验门禁流程。
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import worker from './gate/worker.js';
import { loadSite, openDb } from './shell.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));

export function resolvePreviewConfig(envVars = process.env) {
  const port = Number(envVars.PORT || 4187);
  const host = String(envVars.HOST || '127.0.0.1').trim();
  const isLoopback = host === '127.0.0.1' || host === 'localhost';
  const rawSecret = String(envVars.PASS_SECRET || '').trim();
  const rawCodes = String(envVars.INVITE_CODES || '').trim();

  if (!isLoopback && (!rawSecret || !rawCodes)) {
    throw new Error(`当前监听地址为 ${host}（非本机回环），必须显式设置 PASS_SECRET 与 INVITE_CODES`);
  }

  return {
    port,
    host,
    passSecret: rawSecret || 'ruochu-gate-local-preview-secret',
    inviteCodes: rawCodes || 'open sesame',
    usingDefaults: !rawSecret || !rawCodes,
    siteDir: envVars.SITE_DIR || join(here, 'sample-site'),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = resolvePreviewConfig(process.env);
  const assets = loadSite(cfg.siteDir);
  const db = openDb(':memory:');
  const env = {
    ASSETS: assets,
    DB: db,
    PASS_SECRET: cfg.passSecret,
    INVITE_CODES: cfg.inviteCodes,
  };

  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      let total = 0;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        for await (const c of req) {
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          total += buf.length;
          if (total > 16 * 1024) {
            res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('内容太长');
            return;
          }
          chunks.push(buf);
        }
      }

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
        else if (v !== undefined) headers.set(k, v);
      }
      headers.set('CF-Connecting-IP', req.socket?.remoteAddress || '127.0.0.1');
      // 本机预览不注入 CF-Visitor 的 http 标记，避免在无证书环境下 301 跳转至 https
      headers.delete('CF-Visitor');

      const hostHeader = req.headers.host || `localhost:${cfg.port}`;
      const webReq = new Request(`http://${hostHeader}${req.url}`, {
        method: req.method,
        headers,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });

      const ctx = {
        waitUntil(p) {
          Promise.resolve(p).catch(() => {});
        },
        passThroughOnException() {},
      };

      const webRes = await worker.fetch(webReq, env, ctx);
      res.statusCode = webRes.status;
      const setCookies = webRes.headers.getSetCookie();
      webRes.headers.forEach((val, key) => {
        if (key.toLowerCase() !== 'set-cookie') res.setHeader(key, val);
      });
      if (setCookies.length) res.setHeader('Set-Cookie', setCookies);

      const body = Buffer.from(await webRes.arrayBuffer());
      res.end(body);
    } catch (err) {
      console.error('[Ruochu Gate 预览异常]', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('服务器内部错误');
    }
  });

  server.listen(cfg.port, cfg.host, () => {
    const codeHint = cfg.usingDefaults ? ` (默认演示邀请码: ${cfg.inviteCodes})` : '';
    console.log(`Ruochu Gate 本机预览已启动: http://localhost:${cfg.port}/${codeHint}`);
  });
}
