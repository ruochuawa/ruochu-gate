// 试错限次，规则和域名邮箱一样：同一个网络连错 5 次，锁 15 分钟。
// 先记一次再验证，验证通过就清掉。这样同时发来一大批请求也绕不过去。

const LOCK_MS = 15 * 60 * 1000;
const MAX_TRIES = 5;

const readyDbs = new WeakSet();

async function ensureTable(env) {
  if (readyDbs.has(env.DB)) return;
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS gate_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL)'
  ).run();
  readyDbs.add(env.DB);
}

// 家用宽带的 IPv6（新一代网络地址）后半段可以随意换，只看前半段
export function clientNetwork(request) {
  const ip = (request.headers.get('CF-Connecting-IP') || 'unknown').trim().toLowerCase();
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return full.slice(0, 4).map((part) => part.replace(/^0+(?=.)/, '')).join(':');
}

// 记一次尝试。没超过次数返回 0，超过了返回还要等多少毫秒。
// 锁住以后再来试，不会把等待时间往后推。
export async function countAttempt(env, network) {
  await ensureTable(env);
  const now = Date.now();
  const [, hit] = await env.DB.batch([
    env.DB.prepare('DELETE FROM gate_attempts WHERE expires_at <= ?').bind(now),
    env.DB.prepare(
      `INSERT INTO gate_attempts (key, count, expires_at) VALUES (?1, 1, ?2)
       ON CONFLICT(key) DO UPDATE SET
         expires_at = CASE WHEN count < ?3 THEN excluded.expires_at ELSE expires_at END,
         count = count + 1
       RETURNING count, expires_at`
    ).bind(network, now + LOCK_MS, MAX_TRIES),
  ]);
  const row = hit.results[0];
  return row.count > MAX_TRIES ? row.expires_at - now : 0;
}

export async function clearAttempts(env, network) {
  await env.DB.prepare('DELETE FROM gate_attempts WHERE key = ?').bind(network).run();
}
