import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { brotliDecompressSync } from 'node:zlib';
import worker from '../gate/worker.js';
import { PIECE, VIDEOS } from '../gate/videos.js';
import { createGate, loadSite, openDb } from '../shell.mjs';

function makeStaticAssets(map) {
  return {
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const key = path === '/' ? '/index.html' : path;
      const item = map.get(key);
      if (!item) return new Response('Not Found', { status: 404 });
      return new Response(item.bytes, {
        status: 200,
        headers: {
          'Content-Type': item.type || 'application/octet-stream',
          'Content-Length': String(item.bytes.length),
          ETag: item.etag || '"etag-1"',
        },
      });
    },
  };
}

function createWorkerHarness({ codes = 'open sesame, second pass', secret = 'gate-test-secret', assetsMap } = {}) {
  const db = openDb(':memory:');
  const defaultMap = new Map([
    ['/index.html', { bytes: Buffer.from('<h1>secret home</h1>'), type: 'text/html; charset=utf-8' }],
  ]);
  const env = {
    INVITE_CODES: codes,
    PASS_SECRET: secret,
    DB: db,
    ASSETS: makeStaticAssets(assetsMap || defaultMap),
  };

  async function call(path, { method = 'GET', headers = {}, body, ip = '198.51.100.5' } = {}) {
    const h = new Headers(headers);
    if (!h.has('CF-Connecting-IP')) h.set('CF-Connecting-IP', ip);
    h.set('CF-Visitor', JSON.stringify({ scheme: 'https' }));
    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(Promise.resolve(p)) };
    const req = new Request(`https://gate.example.test${path}`, { method, headers: h, body });
    const res = await worker.fetch(req, env, ctx);
    return { res, flush: () => Promise.all(pending) };
  }

  async function submitCode(code, ip = '198.51.100.5') {
    const form = new URLSearchParams({ code });
    return call('/', {
      method: 'POST',
      ip,
      headers: {
        Origin: 'https://gate.example.test',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    });
  }

  return { db, env, call, submitCode };
}

test('无通行证返回 401，邀请码归一化后签发 __Host-pass，且单码撤销只影响该码访客', async (t) => {
  const h = createWorkerHarness();
  t.after(() => h.db.close());

  const denied = await h.call('/', { headers: { Accept: 'text/html' } });
  assert.equal(denied.res.status, 401);

  // 大小写、空格和连字符归一化后仍可匹配 'open sesame'
  const ok1 = await h.submitCode('  OPEN-sesame  ');
  assert.equal(ok1.res.status, 303);
  const cookie1 = (ok1.res.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie1.startsWith('__Host-pass='));

  const ok2 = await h.submitCode('second pass');
  assert.equal(ok2.res.status, 303);
  const cookie2 = (ok2.res.headers.get('set-cookie') || '').split(';')[0];

  // 两个通行证都能访问主页
  const page1 = await h.call('/', { headers: { Cookie: cookie1 } });
  assert.equal(page1.res.status, 200);
  assert.match(await page1.res.text(), /secret home/);

  // 撤销第一个邀请码后，仅第一个通行证失效，第二个通行证仍有效
  h.env.INVITE_CODES = 'second pass';
  const after1 = await h.call('/', { headers: { Cookie: cookie1 } });
  assert.equal(after1.res.status, 401);

  const after2 = await h.call('/', { headers: { Cookie: cookie2 } });
  assert.equal(after2.res.status, 200);
});

test('连续 5 次输错邀请码触发 429，且 IPv6 按 /64 网段共享限流', async (t) => {
  const h = createWorkerHarness();
  t.after(() => h.db.close());

  for (let i = 1; i <= 5; i++) {
    const res = (await h.submitCode('wrong code', `2001:db8:cafe:0042::${i}`)).res;
    assert.equal(res.status, 401);
  }

  const locked = (await h.submitCode('open sesame', '2001:db8:cafe:0042::9999')).res;
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get('retry-after')) > 0);
});

test('分片视频支持跨块 Range 请求并返回 206 Partial Content', async (t) => {
  const videoPath = '/assets/demo-clip.mp4';
  const piece0 = new Uint8Array(PIECE);
  const piece1 = new Uint8Array(64);
  piece0.fill(0x41);
  piece0[PIECE - 2] = 0x58;
  piece0[PIECE - 1] = 0x59;
  for (let i = 0; i < piece1.length; i++) piece1[i] = i;

  VIDEOS[videoPath] = PIECE + piece1.length;
  t.after(() => {
    delete VIDEOS[videoPath];
  });

  const assetsMap = new Map([
    ['/index.html', { bytes: Buffer.from('ok'), type: 'text/html' }],
    [`${videoPath}.parts/0`, { bytes: piece0 }],
    [`${videoPath}.parts/1`, { bytes: piece1 }],
  ]);

  const h = createWorkerHarness({ assetsMap });
  t.after(() => h.db.close());

  const login = await h.submitCode('open sesame');
  const cookie = (login.res.headers.get('set-cookie') || '').split(';')[0];

  // 跨越第 0 块末尾 2 字节与第 1 块前 4 字节（共 6 字节）
  const start = PIECE - 2;
  const end = PIECE + 3;
  const { res, flush } = await h.call(videoPath, {
    headers: { Cookie: cookie, Range: `bytes=${start}-${end}` },
  });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes ${start}-${end}/${PIECE + piece1.length}`);
  const body = new Uint8Array(await res.arrayBuffer());
  await flush();
  assert.deepEqual(Array.from(body), [0x58, 0x59, 0, 1, 2, 3]);
});

test('shell.mjs：缺少代理头返回 502，大静态文本自动启用 Brotli 压缩', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ruochu-gate-test-'));
  const bigHtml = `<!doctype html><main>${'hello gate '.repeat(300)}</main>`;
  writeFileSync(join(dir, 'index.html'), bigHtml, 'utf-8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const assets = loadSite(dir);
  const db = openDb(':memory:');
  const server = createGate({
    worker,
    assets,
    db,
    bindings: { INVITE_CODES: 'open sesame', PASS_SECRET: 'shell-test-secret' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise((resolve) => server.close(() => { db.close(); resolve(); })));

  // 1. 直接访问不带 X-Forwarded-For / X-Forwarded-Proto，返回 502
  const noProxy = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(noProxy.status, 502);

  // 2. 带上代理头提交邀请码拿到通行证，再请求主页并验证 Brotli 压缩
  const baseHeaders = {
    'X-Forwarded-For': '198.51.100.77',
    'X-Forwarded-Proto': 'https',
    Origin: `https://127.0.0.1:${port}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  const postRes = await fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: baseHeaders,
    body: 'code=open+sesame',
    redirect: 'manual',
  });
  assert.equal(postRes.status, 303);
  const cookie = (postRes.headers.get('set-cookie') || '').split(';')[0];

  // 用 node:http 直接发带 Accept-Encoding: br 的请求，以便检查原始 Content-Encoding 头
  const http = await import('node:http');
  const rawRes = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/',
        method: 'GET',
        headers: {
          'X-Forwarded-For': '198.51.100.77',
          'X-Forwarded-Proto': 'https',
          Cookie: cookie,
          'Accept-Encoding': 'br',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    req.on('error', reject);
    req.end();
  });

  assert.equal(rawRes.status, 200);
  assert.equal(rawRes.headers['content-encoding'], 'br');
  assert.equal(brotliDecompressSync(rawRes.body).toString('utf-8'), bigHtml);
});
