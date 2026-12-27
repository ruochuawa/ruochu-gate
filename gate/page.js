// 邀请码页面。没有通行证的人只能看到这一页，所以这里不写作品、学校等任何主页内容。
import { PASS_DAYS } from './pass.js';

const STYLE = `
:root { --mask: #0d4436; --trace: #1f6b56; --gold: #e0bb6b; --silk: #eef5ee; --silk-soft: #b5cfc3; --chip: #0b1a15; }
* { box-sizing: border-box; margin: 0; }
body {
  min-height: 100vh; min-height: 100dvh; display: grid; align-items: center; padding: 40px 24px;
  background: var(--mask); color: var(--silk); overflow-x: hidden;
  font: 17px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif;
  -webkit-font-smoothing: antialiased;
}
main { width: min(440px, 100%); margin-inline: auto; }
h1 { font-size: clamp(52px, 13vw, 76px); line-height: 1.05; font-weight: 800; letter-spacing: 0.02em; }
h1 small { font: 400 0.28em Consolas, "SF Mono", Menlo, monospace; letter-spacing: 0; color: var(--silk-soft); margin-left: 0.5em; }
.lead { margin-top: 18px; font-size: 19px; }
form { margin-top: 34px; }
label { display: block; font-weight: 700; margin-bottom: 18px; }
/* 芯片：上下两排金色引脚，左边一根走线接到屏幕外 */
.chip { position: relative; padding-block: 9px; }
.chip::before {
  content: ""; position: absolute; inset: 0 11px 0 20px;
  background: linear-gradient(90deg, var(--gold) 50%, transparent 50%) 0 0 / 18px 100% round;
}
.chip::after {
  content: ""; position: absolute; right: 100%; top: 50%; width: 50vw; height: 21px; margin-top: -10px;
  background: linear-gradient(var(--trace) 0 7px, transparent 7px 14px, var(--trace) 14px);
}
input {
  position: relative; display: block; width: 100%; height: 68px; padding: 0 20px;
  border: 2px solid var(--silk); border-radius: 6px; background: var(--chip); color: var(--silk);
  font: 700 25px Consolas, "SF Mono", Menlo, "PingFang SC", "Microsoft YaHei", monospace; letter-spacing: 0.08em; text-transform: uppercase;
}
input[aria-invalid] { border-color: #ffb199; }
input:focus-visible, button:focus-visible { outline: 3px solid var(--gold); outline-offset: 3px; }
.error { margin-top: 14px; color: #ffc9b8; font-weight: 700; }
button {
  width: 100%; margin-top: 20px; padding: 13px 24px; border: 2px solid var(--gold); border-radius: 6px;
  background: var(--gold); color: #1c1606; font: inherit; font-weight: 700; cursor: pointer;
}
button:hover { background: #efcd84; border-color: #efcd84; }
.hint { margin-top: 26px; font-size: 16px; color: var(--silk-soft); }
`;

const ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='16' fill='%23111827'/%3E%3Cpath d='M20 44V20h14c6 0 10 3.5 10 8.5 0 3.8-2.2 6.6-5.8 7.8L45 44h-7.5l-5.8-6.8H26.5V44H20zm6.5-12h6.8c2.6 0 4.2-1.2 4.2-3.4s-1.6-3.4-4.2-3.4h-6.8V32z' fill='%23f59e0b'/%3E%3C/svg%3E";

// message 只传本程序里写死的句子，不要把访客输入的内容放进来
export function gatePage(message = '') {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${message ? '再试一次' : '输入邀请码'} · 若初 Ruochu</title>
<link rel="icon" type="image/svg+xml" href="${ICON}">
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>若初<small>Ruochu</small></h1>
<p class="lead">这里要有邀请码才能进。</p>
<form method="post" action="">
<label for="code">邀请码</label>
<div class="chip"><input id="code" name="code" type="text" required maxlength="64" autofocus autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="go"${message ? ' aria-invalid="true" aria-describedby="error"' : ''}></div>
${message ? `<p class="error" id="error" role="alert">${message}</p>` : ''}
<button>进入</button>
</form>
<p class="hint">邀请码找给你网址的人要。<br>输对一次，${PASS_DAYS} 天内在这台设备上不用再输。</p>
</main>
</body>
</html>`;
}
