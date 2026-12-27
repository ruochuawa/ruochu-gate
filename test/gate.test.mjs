// 邀请码门禁与自有服务器外壳测试：未授权拦截、归一化兑换与单码撤销、IPv6 /64 归并限流、分片视频跨块拼接、反代头校验与 Brotli 预压缩。
import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';
import worker from '../gate/worker.js';
import { PIECE, VIDEOS } from '../gate/videos.js';
import { createGate, loadSite, openDb } from '../shell.mjs';

const sampleDir = join(fileURLToPath(new URL('..', import.meta.url)), 'sample-site');

async function makeEnv(overrides = {}) {
  const db = openDb(':memory:');
  await db
    .prepare('CREATE TABLE IF NOT EXISTS gate_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL)')
    .run();
  const assets = loadSite(sampleDir);
  return {
    DB: db,
    ASSETS: assets,
    PASS_SECRET: 'unit-test-gate-hmac-secret',
    INVITE_CODES: 'open sesame, second pass',
    ...overrides,
  };
}

function makeCtx() {
  const tasks = [];
  return {
    waitUntil(p) {
      tasks.push(Promise.resolve(p));
    },
    passThroughOnException() {},
    async flush() {
      await Promise.all(tasks);
    },
  };
}

async function submitInvite(env, code, ip = '198.51.100.10') {
  const ctx = makeCtx();
  const form = new URLSearchParams({ code });
  const req = new Request('https://example.test/', {
    method: 'POST',
    headers: {
      Origin: 'https://example.test',
      'CF-Connecting-IP': ip,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  const res = await worker.fetch(req, env, ctx);
  await ctx.flush();
  return res;
}

test('无通行证返回 401 门禁页，输入邀请码自动忽略空格横线大小写并签发 __Host-pass', async () => {
  const env = await makeEnv();

  const unauthPage = await worker.fetch(
    new Request('https://example.test/', { headers: { Accept: 'text/html' } }),
    env,
    makeCtx()
  );
  assert.equal(unauthPage.status, 401);
  const gateHtml = await unauthPage.text();
  assert.ok(gateHtml.includes('邀请码'));

  const unauthAsset = await worker.fetch(new Request('https://example.test/demo.webp'), env, makeCtx());
  assert.equal(unauthAsset.status, 401);

  // 混入首尾空格、短横线和大写字母仍可匹配 'open sesame'
  const redeem = await submitInvite(env, '  Open - Sesame  ');
  assert.equal(redeem.status, 303);
  assert.equal(redeem.headers.get('Location'), 'https://example.test/');
  const setCookie = redeem.headers.get('Set-Cookie') || '';
  assert.ok(setCookie.startsWith('__Host-pass='));
  assert.ok(setCookie.includes('Secure'));
  assert.ok(setCookie.includes('HttpOnly'));

  const cookiePair = setCookie.split(';')[0];
  const authed = await worker.fetch(
    new Request('https://example.test/', { headers: { Cookie: cookiePair } }),
    env,
    makeCtx()
  );
  assert.equal(authed.status, 200);
  const pageHtml = await authed.text();
  assert.ok(pageHtml.includes('通行证核验通过'));
});

test('撤销单个邀请码后对应通行证立即失效，其余邀请码签发的通行证仍有效', async () => {
  const env = await makeEnv({ INVITE_CODES: 'open sesame, second pass' });

  const r1 = await submitInvite(env, 'open sesame', '198.51.100.21');
  const cookie1 = r1.headers.get('Set-Cookie').split(';')[0];

  const r2 = await submitInvite(env, 'second pass', '198.51.100.22');
  const cookie2 = r2.headers.get('Set-Cookie').split(';')[0];

  // 撤销第一个邀请码 'open sesame'，仅保留 'second pass'
  const revokedEnv = { ...env, INVITE_CODES: 'second pass' };

  const check1 = await worker.fetch(
    new Request('https://example.test/', { headers: { Cookie: cookie1, Accept: 'text/html' } }),
    revokedEnv,
    makeCtx()
  );
  assert.equal(check1.status, 401);

  const check2 = await worker.fetch(
    new Request('https://example.test/', { headers: { Cookie: cookie2 } }),
    revokedEnv,
    makeCtx()
  );
  assert.equal(check2.status, 200);
});

test('连续输错 5 次后第 6 次返回 429，且同一 IPv6 /64 网段更换后缀仍被拦截', async () => {
  const env = await makeEnv({ INVITE_CODES: 'open sesame' });

  for (let i = 1; i <= 5; i++) {
    const res = await submitInvite(env, `wrong attempt ${i}`, `2001:db8:00aa:00bb::${i}`);
    assert.equal(res.status, 401);
  }

  // 第 6 次在同一 /64 下更换全新接口后缀并填入正确邀请码，仍被 429 拦截
  const blocked = await submitInvite(env, 'open sesame', '2001:db8:aa:bb:1234:5678:9abc:def0');
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0);

  // 不同 /64 网段的正常访客不受影响
  const otherNet = await submitInvite(env, 'open sesame', '2001:db8:aa:bc::1');
  assert.equal(otherNet.status, 303);
});

test('分片视频 Range 请求返回 206 Partial Content 且跨块字节精确拼接', async () => {
  const totalBytes = PIECE * 2 + 12345;
  const fullVideo = new Uint8Array(totalBytes);
  for (let i = 0; i < totalBytes; i++) {
    fullVideo[i] = (i * 29 + 7) & 0xff;
  }

  const partMap = new Map([
    ['/media/demo.mp4.parts/0', fullVideo.subarray(0, PIECE)],
    ['/media/demo.mp4.parts/1', fullVideo.subarray(PIECE, PIECE * 2)],
    ['/media/demo.mp4.parts/2', fullVideo.subarray(PIECE * 2)],
  ]);

  const env = await makeEnv({
    ASSETS: {
      async fetch(request) {
        const p = new URL(request.url).pathname;
        const slice = partMap.get(p);
        if (!slice) return new Response('Not Found', { status: 404 });
        return new Response(slice, { status: 200 });
      },
    },
  });

  const redeem = await submitInvite(env, 'open sesame', '198.51.100.60');
  const cookie = redeem.headers.get('Set-Cookie').split(';')[0];

  VIDEOS['/media/demo.mp4'] = totalBytes;
  try {
    // 跨越第 0、1、2 三个分块边界的区间请求
    const start = PIECE - 37;
    const end = PIECE * 2 + 53;
    const ctx = makeCtx();
    const res = await worker.fetch(
      new Request('https://example.test/media/demo.mp4', {
        headers: {
          Cookie: cookie,
          Range: `bytes=${start}-${end}`,
        },
      }),
      env,
      ctx
    );

    assert.equal(res.status, 206);
    assert.equal(res.headers.get('Content-Range'), `bytes ${start}-${end}/${totalBytes}`);
    const body = new Uint8Array(await res.arrayBuffer());
    await ctx.flush();
    assert.deepEqual(body, fullVideo.subarray(start, end + 1));

    // 越界 Range 请求返回 416
    const badRange = await worker.fetch(
      new Request('https://example.test/media/demo.mp4', {
        headers: { Cookie: cookie, Range: `bytes=${totalBytes + 10}-${totalBytes + 20}` },
      }),
      env,
      makeCtx()
    );
    assert.equal(badRange.status, 416);
  } finally {
    delete VIDEOS['/media/demo.mp4'];
  }
});

function rawHttpRequest(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('shell.mjs 缺少反代转发头返回 502，携带反代头与 br 编码时返回 Brotli 预压缩静态页', async () => {
  const assets = loadSite(sampleDir);
  const db = openDb(':memory:');
  await db
    .prepare('CREATE TABLE IF NOT EXISTS gate_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL)')
    .run();
  const bindings = { PASS_SECRET: 'shell-test-secret', INVITE_CODES: 'open sesame' };

  const redeem = await submitInvite({ DB: db, ASSETS: assets, ...bindings }, 'open sesame', '198.51.100.77');
  const cookie = redeem.headers.get('Set-Cookie').split(';')[0];

  const server = createGate({ worker, assets, db, bindings });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1. 未经过前置反代（缺少 X-Forwarded-For / X-Forwarded-Proto）必须返回 502
    const bare = await rawHttpRequest(port, '/');
    assert.equal(bare.status, 502);

    // 2. 携带合法反代头、有效通行证与 Accept-Encoding: br 时返回 Brotli 压缩字节
    const compressed = await rawHttpRequest(port, '/', {
      Host: 'example.test',
      'X-Forwarded-For': '198.51.100.77',
      'X-Forwarded-Proto': 'https',
      'Accept-Encoding': 'gzip, br',
      Cookie: cookie,
    });
    assert.equal(compressed.status, 200);
    assert.equal(compressed.headers['content-encoding'], 'br');
    assert.ok(String(compressed.headers.etag || '').startsWith('W/"'));

    const html = brotliDecompressSync(compressed.body).toString('utf8');
    assert.ok(html.includes('通行证核验通过'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
