// 启动：node server.mjs
// 设置都从环境变量读：INVITE_CODES、PASS_SECRET（必填，少一个就一直关着门），
// GATE_DIR（看门程序）、SITE_DIR（打包好的网站）、DB_FILE（试错次数）、PORT。
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGate, loadSite, openDb } from './shell.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const from = (name, fallback) => resolve(process.env[name] || join(here, fallback));
const { default: worker } = await import(pathToFileURL(join(from('GATE_DIR', 'gate'), 'worker.js')).href);
const assets = loadSite(from('SITE_DIR', 'site'));
const db = openDb(from('DB_FILE', 'gate.sqlite'));
const { INVITE_CODES, PASS_SECRET } = process.env;
const port = Number(process.env.PORT || 8787);

const server = createGate({ worker, assets, db, bindings: { INVITE_CODES, PASS_SECRET } });
// 只听本机，外面的人只能从前面的网页服务进来
server.listen(port, '127.0.0.1', () => console.log(`看门程序开好了：${assets.files.size} 个文件，端口 ${port}`));
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => { db.close(); process.exit(0); });
    setTimeout(() => process.exit(0), 5000).unref();
    server.closeIdleConnections();
  });
}
