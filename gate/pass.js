// 邀请码和通行证。通行证存在访客浏览器里，带签名，改不了；
// 里面记着是用哪个邀请码换的，所以删掉那个邀请码，通行证马上失效。

export const PASS_DAYS = 30;
const COOKIE = '__Host-pass'; // 这个前缀保证只有主站自己能读写，其他子域名碰不到

const enc = new TextEncoder();

// 大小写、空格、横线、全角半角都不计较
export function normalizeCode(text) {
  return String(text).normalize('NFKC').toUpperCase().replace(/[\s-]+/g, '');
}

async function sign(secret, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sameText(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function isReady(env) {
  return Boolean(env.PASS_SECRET?.trim() && codeList(env).length);
}

function codeList(env) {
  return (env.INVITE_CODES || '').split(',').map(normalizeCode).filter(Boolean);
}

const codeIds = (env) => Promise.all(codeList(env).map((code) => sign(env.PASS_SECRET, `code:${code}`)));

// 邀请码对就返回它的编号，不对返回 null
export async function matchCode(env, input) {
  const id = await sign(env.PASS_SECRET, `code:${normalizeCode(input)}`);
  const ids = await codeIds(env);
  return ids.filter((known) => sameText(known, id)).length ? id : null;
}

export async function passCookie(env, codeId) {
  const seconds = PASS_DAYS * 24 * 3600;
  const body = `${codeId}.${Date.now() + seconds * 1000}`;
  const value = `${body}.${await sign(env.PASS_SECRET, `pass:${body}`)}`;
  return `${COOKIE}=${value}; Max-Age=${seconds}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

export async function hasPass(env, request) {
  const found = (request.headers.get('Cookie') || '').split(';').map((x) => x.trim()).find((x) => x.startsWith(`${COOKIE}=`));
  if (!found) return false;
  const [codeId, until, signature] = found.slice(COOKIE.length + 1).split('.');
  if (!codeId || !until || !signature) return false;
  if (!sameText(signature, await sign(env.PASS_SECRET, `pass:${codeId}.${until}`))) return false;
  if (!(Number(until) > Date.now())) return false;
  return (await codeIds(env)).includes(codeId);
}
