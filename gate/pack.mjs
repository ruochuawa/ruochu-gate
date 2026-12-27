// 上线前打包：把 dist/（公开版）整理成 dist-gate/，门禁从这里取文件。
// 视频切成小块，访客要哪一段只取哪几块。整个读一遍再切太费云端计算，免费额度不够。
import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';

const from = new URL('../dist/', import.meta.url);
const to = new URL('../dist-gate/', import.meta.url);
const PIECE = 1024 * 1024;

rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });

const videos = {};
for (const name of readdirSync(to, { recursive: true }).map((x) => x.replaceAll('\\', '/')).filter((x) => x.endsWith('.mp4'))) {
  const bytes = readFileSync(new URL(name, to));
  rmSync(new URL(name, to));
  mkdirSync(new URL(`${name}.parts/`, to));
  for (let i = 0; i * PIECE < bytes.length; i++) writeFileSync(new URL(`${name}.parts/${i}`, to), bytes.subarray(i * PIECE, (i + 1) * PIECE));
  videos[`/${name}`] = bytes.length;
}
writeFileSync(new URL('./videos.js', import.meta.url), `// 由 pack.mjs 生成，不要手改：视频地址和总大小（字节）\nexport const PIECE = ${PIECE};\nexport const VIDEOS = ${JSON.stringify(videos, null, 2)};\n`);
console.log(`打包好了：${Object.keys(videos).length} 个视频切成每块 1 MB，放在 dist-gate/`);
