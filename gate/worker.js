// 主站的看门程序：每个请求（页面、图片、视频、模型）都先到这里，有通行证才放行。
import { clearAttempts, clientNetwork, countAttempt } from './limit.js';
import { hasPass, isReady, matchCode, passCookie } from './pass.js';
import { gatePage } from './page.js';
import { PIECE, VIDEOS } from './videos.js';

const COMMON = {
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  // 不能用 no-referrer，那样表单提交时浏览器不报来源，下面的来源检查会误拦
  'Referrer-Policy': 'same-origin',
};

// assets/ 里的文件名带校验码，内容变了名字就变，可以放心长期缓存
const LONG_CACHE = 'private, max-age=31536000, immutable';

function showGate(status, message = '', extra = {}) {
  return new Response(gatePage(message), {
    status,
    headers: {
      ...COMMON,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      ...extra,
    },
  });
}

function plain(status, text) {
  return new Response(text, { status, headers: { ...COMMON, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

async function enter(request, env, url) {
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return plain(403, '只能在本站提交');
  if (Number(request.headers.get('Content-Length') || 0) > 2048) return plain(413, '内容太长');

  let code;
  try {
    code = (await request.formData()).get('code');
  } catch {
    return plain(400, '提交的内容看不懂');
  }
  if (typeof code !== 'string' || !code.trim()) return showGate(400, '先填邀请码。');

  try {
    const network = clientNetwork(request);
    const wait = await countAttempt(env, network);
    if (wait) {
      return showGate(429, `试错次数太多，请 ${Math.ceil(wait / 60000)} 分钟后再试。`, { 'Retry-After': String(Math.ceil(wait / 1000)) });
    }
    const codeId = await matchCode(env, code);
    if (!codeId) return showGate(401, '这个邀请码不对，检查一下再输。');
    await clearAttempts(env, network);
    return new Response(null, {
      status: 303,
      // 带上完整网址，防止“//别的网站”这种路径把人带走
      headers: { ...COMMON, Location: url.origin + url.pathname + url.search, 'Set-Cookie': await passCookie(env, codeId), 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    console.error('邀请码验证出错', error);
    return showGate(503, '现在验证不了，过一会儿再试。');
  }
}

// 苹果手机放视频要一段一段地取，云端的静态文件不支持，这里自己做
function readRange(header, total) {
  const hit = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!hit || (!hit[1] && !hit[2])) return null;
  const start = hit[1] ? Number(hit[1]) : Math.max(0, total - Number(hit[2]));
  const end = hit[1] && hit[2] ? Math.min(Number(hit[2]), total - 1) : total - 1;
  return { start, end, ok: start <= end && start < total };
}

// 展厅文件不大，整个读出来截一段就行。手机下到一半断了，浏览器会要剩下的那段，不用从头再来
async function sendRest(request, file, headers) {
  const etag = headers.get('ETag');
  const asked = request.headers.get('If-Range');
  if (request.method !== 'GET' || file.status !== 200 || !request.headers.get('Range') || (asked && asked !== etag)) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const range = readRange(request.headers.get('Range'), bytes.length);
  headers.delete('Content-Length');
  if (!range) return new Response(bytes, { headers });
  if (!range.ok) {
    headers.set('Content-Range', `bytes */${bytes.length}`);
    return new Response(null, { status: 416, headers });
  }
  headers.set('Content-Range', `bytes ${range.start}-${range.end}/${bytes.length}`);
  return new Response(bytes.subarray(range.start, range.end + 1), { status: 206, headers });
}

// 视频在上线前切成了小块（见 pack.mjs），要哪一段就只取哪几块接起来
async function sendPieces(env, url, start, end, writable) {
  try {
    for (let i = Math.floor(start / PIECE); i * PIECE <= end; i++) {
      const piece = await env.ASSETS.fetch(new Request(`${url.origin}${url.pathname}.parts/${i}`));
      if (!piece.ok) throw new Error(`缺少视频第 ${i} 块`);
      const from = Math.max(0, start - i * PIECE);
      const to = Math.min(PIECE, end + 1 - i * PIECE);
      if (from === 0 && to === PIECE) {
        await piece.body.pipeTo(writable, { preventClose: true });
      } else {
        const writer = writable.getWriter();
        await writer.write(new Uint8Array(await piece.arrayBuffer()).subarray(from, to));
        writer.releaseLock();
      }
    }
    await writable.close();
  } catch (error) {
    // 访客关掉或跳着看时会走到这里，属于正常
    await writable.abort(error).catch(() => {});
  }
}

function serveVideo(request, env, url, ctx) {
  const total = VIDEOS[url.pathname];
  const etag = `"${url.pathname.split('/').pop()}"`; // 文件名带校验码，拿来当版本号正好
  const headers = new Headers({ ...COMMON, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': LONG_CACHE, ETag: etag });
  const sameVersion = [null, etag].includes(request.headers.get('If-Range'));
  const range = request.method === 'GET' && sameVersion ? readRange(request.headers.get('Range'), total) : null;
  if (range && !range.ok) {
    headers.set('Content-Range', `bytes */${total}`);
    return new Response(null, { status: 416, headers });
  }
  const { start, end } = range || { start: 0, end: total - 1 };
  const length = end - start + 1;
  headers.set('Content-Length', String(length));
  if (range) headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  if (request.method === 'HEAD') return new Response(null, { headers });
  const { readable, writable } = new FixedLengthStream(length);
  ctx.waitUntil(sendPieces(env, url, start, end, writable));
  return new Response(readable, { status: range ? 206 : 200, headers });
}

async function serve(request, env, url, ctx) {
  if (Object.hasOwn(VIDEOS, url.pathname)) return serveVideo(request, env, url, ctx);
  const headersIn = new Headers(request.headers);
  headersIn.delete('Range');
  headersIn.delete('Cookie');
  const file = await env.ASSETS.fetch(new Request(url, { method: request.method, headers: headersIn, redirect: 'manual' }));
  const headers = new Headers(file.headers);
  for (const [name, value] of Object.entries(COMMON)) headers.set(name, value);
  // 展厅文件的网址后面带校验码（?v=），和 assets/ 一样可以长期缓存
  const isHallFile = /^\/(models|draco)\//.test(url.pathname);
  const fixed = url.pathname.startsWith('/assets/') || (isHallFile && url.searchParams.has('v'));
  headers.set('Cache-Control', file.ok && fixed ? LONG_CACHE : 'private, max-age=0, must-revalidate');
  if (isHallFile && file.ok) {
    headers.set('Accept-Ranges', 'bytes');
    const rest = await sendRest(request, file, headers);
    if (rest) return rest;
  }
  return new Response(file.body, { status: file.status, statusText: file.statusText, headers });
}

// 用不加密的地址打开时返回 true。本机预览没有这个标记，不受影响
const isPlainHttp = (request) => (request.headers.get('CF-Visitor') || '').includes('"scheme":"http"');

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // 不加密的、带 www 的，都转到加密的主域名
    if (isPlainHttp(request) || url.hostname.startsWith('www.')) {
      const host = url.host.replace(/^www\./, '');
      return new Response(null, { status: 301, headers: { ...COMMON, Location: `https://${host}${url.pathname}${url.search}` } });
    }
    const { method } = request;
    // 邀请码或签名密钥没设好，就一直关着，不留后门
    if (!isReady(env)) {
      console.error('没有设置 INVITE_CODES 或 PASS_SECRET');
      return showGate(503, '门禁还没设好，暂时进不去。');
    }
    if (method === 'POST') return enter(request, env, url);
    if (method !== 'GET' && method !== 'HEAD') return plain(405, '不支持这种请求');
    if (await hasPass(env, request)) return serve(request, env, url, ctx);

    const wantsPage = (request.headers.get('Accept') || '').includes('text/html') || !/\.\w+$/.test(url.pathname);
    return wantsPage ? showGate(401) : plain(401, '需要邀请码');
  },
};
