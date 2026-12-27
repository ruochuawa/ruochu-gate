// 让主站的看门程序（gate/worker.js，原来跑在 Cloudflare 上）能在普通服务器上原样运行。
// 看门的规矩全在 worker.js 里，这里只补上它要用的四样东西：取文件、记试错次数、发视频、认访客地址。
// 前面必须有一个网页服务（Caddy）负责加密，并把真实访客地址写在 X-Forwarded-For 的最后一个。
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { brotliCompressSync, constants } from 'node:zlib';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.wasm': 'application/wasm', '.glb': 'model/gltf-binary',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};
const PACKABLE = new Set(['.html', '.js', '.css', '.json', '.svg', '.wasm', '.txt']);
const MAX_BODY = 16 * 1024; // 只有邀请码表单会提交内容，很小

// worker.js 发视频时要用。Cloudflare 自带，Node.js 没有
globalThis.FixedLengthStream ??= class FixedLengthStream extends TransformStream {
  constructor(length) {
    let sent = 0;
    super({
      transform(chunk, out) {
        sent += chunk.byteLength;
        if (sent > length) throw new RangeError('发出的内容比说好的长');
        out.enqueue(chunk);
      },
      flush() {
        if (sent !== length) throw new RangeError('发出的内容比说好的短');
      },
    });
  }
};

// 整站二十多兆，启动时全部读进内存。只认这张表里的路径，表外的一律 404，所以翻不到别的文件夹
export function loadSite(dir) {
  const files = new Map();
  const packed = new Map(); // 版本号 → 压缩好的内容
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    const path = `/${full.slice(join(dir, '/').length).replaceAll('\\', '/')}`;
    const bytes = readFileSync(full);
    const ext = extname(entry.name).toLowerCase();
    const etag = `"${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}"`;
    files.set(path, { bytes, etag, type: TYPES[ext] || 'application/octet-stream' });
    if (PACKABLE.has(ext) && bytes.length > 1024 && !packed.has(etag)) {
      const small = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } });
      if (small.length < bytes.length * 0.95) packed.set(etag, small);
    }
  }
  if (!files.has('/index.html')) throw new Error(`${dir} 里没有 index.html`);

  const fetchFile = async (request) => {
    let path;
    try {
      path = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return new Response('Not Found', { status: 404 });
    }
    if (path === '/index.html') return new Response(null, { status: 307, headers: { Location: '/' } });
    const file = files.get(path === '/' ? '/index.html' : path);
    if (!file) return new Response('Not Found', { status: 404 });
    const known = (request.headers.get('If-None-Match') || '').split(',').map((x) => x.trim().replace(/^W\//, ''));
    if (known.includes(file.etag) || known.includes('*')) return new Response(null, { status: 304, headers: { ETag: file.etag } });
    return new Response(request.method === 'HEAD' ? null : file.bytes, {
      headers: { 'Content-Type': file.type, 'Content-Length': String(file.bytes.length), ETag: file.etag },
    });
  };
  return { fetch: fetchFile, packed, files };
}

// worker.js 用的是 Cloudflare 的数据库写法，这里用 Node.js 自带的数据库照样接上
export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
  const statement = (sql, values = []) => ({
    bind: (...next) => statement(sql, next),
    now: () => ({ success: true, results: db.prepare(sql).all(...values) }),
    async run() { return this.now(); },
    async all() { return this.now(); },
    async first() { return this.now().results[0] ?? null; },
  });
  return {
    prepare: (sql) => statement(sql),
    // 中间不让别的请求插进来，同时猜一大批也绕不过次数限制
    async batch(list) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const done = list.map((item) => item.now());
        db.exec('COMMIT');
        return done;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close(),
  };
}

class Refuse extends Error {
  constructor(status, text) { super(text); this.status = status; }
}

async function readBody(req) {
  const parts = [];
  let size = 0;
  // 超长时不能直接掐断，要留着连接把“内容太长”回给对方
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > MAX_BODY) throw new Refuse(413, '内容太长');
    parts.push(part);
  }
  return Buffer.concat(parts);
}

async function toRequest(req) {
  const last = (name) => String(req.headers[name] || '').split(',').at(-1).trim();
  const ip = last('x-forwarded-for');
  const scheme = last('x-forwarded-proto');
  // 少了这两样，就说明没经过前面的网页服务，或者它没配对。宁可不开，也不能把所有人当成同一个人
  if (!ip || !/^https?$/.test(scheme)) throw new Refuse(502, '入口没配好');
  const host = req.headers.host || '';
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host) || !req.url.startsWith('/')) throw new Refuse(400, '网址不对');

  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i];
    // 访客自己带来的这几种不算数，下面重新填
    if (!/^(cf-|x-forwarded-|forwarded$|connection$|transfer-encoding$)/i.test(name)) headers.append(name, req.rawHeaders[i + 1]);
  }
  headers.set('CF-Connecting-IP', ip);
  headers.set('CF-Visitor', JSON.stringify({ scheme }));
  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req);
  try {
    return new Request(`${scheme}://${host}${req.url}`, { method: req.method, headers, body: body?.length ? body : undefined });
  } catch {
    throw new Refuse(405, '不支持这种请求');
  }
}

const wantsBrotli = (req) => /(^|,)\s*br\s*(;\s*q=(?!0(\.0*)?\s*(,|$))[\d.]+\s*)?(,|$)/i.test(req.headers['accept-encoding'] || '');

async function send(req, res, response, packed) {
  const headers = new Headers(response.headers);
  const cookies = headers.getSetCookie();
  headers.delete('Set-Cookie');
  let { body } = response;

  // 文字类的文件换成压缩过的。版本号前加 W/，表示“内容一样、字节不一样”，不能拿来接着下
  const small = response.status === 200 ? packed.get(headers.get('ETag')) : null;
  if (small) {
    headers.set('Vary', 'Accept-Encoding');
    if (wantsBrotli(req)) {
      await body?.cancel();
      body = small;
      headers.set('Content-Encoding', 'br');
      headers.set('Content-Length', String(small.length));
      headers.set('ETag', `W/${headers.get('ETag')}`);
      headers.delete('Accept-Ranges');
    }
  }
  if (body && !headers.has('Content-Length')) {
    body = Buffer.from(await new Response(body).arrayBuffer());
    headers.set('Content-Length', String(body.length));
  }
  const out = Object.fromEntries(headers);
  if (cookies.length) out['set-cookie'] = cookies;
  res.writeHead(response.status, out);
  if (!body || req.method === 'HEAD') {
    if (body && !Buffer.isBuffer(body)) await body.cancel();
    res.end();
  } else if (Buffer.isBuffer(body)) {
    res.end(body);
  } else {
    await pipeline(Readable.fromWeb(body), res);
  }
}

export function createGate({ worker, assets, db, bindings }) {
  const env = { ...bindings, ASSETS: assets, DB: db };
  const packed = assets.packed ?? new Map();
  const ctx = { waitUntil: (work) => { Promise.resolve(work).catch(() => {}); }, passThroughOnException() {} };
  const server = createServer(async (req, res) => {
    try {
      await send(req, res, await worker.fetch(await toRequest(req), env, ctx), packed);
    } catch (error) {
      if (error.code === 'ERR_STREAM_PREMATURE_CLOSE' || error.code === 'ECONNRESET' || req.destroyed && !req.complete) return void res.destroy(); // 访客自己关掉了
      if (!(error instanceof Refuse)) console.error('处理请求出错', error);
      if (res.headersSent) return void res.destroy();
      res.writeHead(error.status || 500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
      res.end(error instanceof Refuse ? error.message : '出错了，过一会儿再试');
    }
  });
  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  return server;
}
