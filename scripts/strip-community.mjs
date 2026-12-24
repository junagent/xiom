import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/* 仓库可能在任意路径下：一律以脚本所在目录为锚点，不能写死某个人的机器。 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const argPath = process.argv.slice(2).find((a) => !a.startsWith('--'));
const TARGET = argPath ?? join(ROOT, 'node_modules', 'dsh-xdpool', 'lib', 'client.js');
const DRY = process.argv.includes('--dry');
const original = fs.readFileSync(TARGET, 'utf8');
let s = original;
let changed = false;
const before = s.length;
const log = [];

// --- scanner: given index of '(' return index just past the matching ')' ---
function matchParen(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '\u0060') {
      const q = c;
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === q) break;
        i += 1;
      }
      continue;
    }
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
    if (c === '/' && src[i + 1] === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1; i += 1; continue; }
    if (c === '(') depth += 1;
    else if (c === ')') { depth -= 1; if (depth === 0) return i + 1; }
  }
  throw new Error('unbalanced at ' + String(open));
}
function backToCall(src, at, callee) {
  const i = src.lastIndexOf(callee, at);
  if (i < 0) throw new Error('callee not found: ' + callee);
  return i;
}
function cutCall(src, callStart) {
  const open = src.indexOf('(', src.indexOf(')', callStart));
  const close = matchParen(src, open);
  let end = close;
  if (src[end] === ';') end += 1;
  else if (src[end] === ',') end += 1;
  // eat trailing whitespace up to and including one newline
  while (src[end] === ' ' || src[end] === '\t') end += 1;
  if (src[end] === '\n') end += 1;
  return src.slice(0, callStart) + src.slice(end);
}

// 1) remove the "点 Star" rail link
{
  const refs = [...s.matchAll(/href: "https:\/\/github\.com\/XDTrees\/dsh-xdpool"/g)].map((m) => m.index);
  const rail = refs.find((i) => s.slice(i - 200, i).includes('className: "rail-item"'));
  if (rail === undefined) {
    log.push('star rail link already removed');
  } else {
  const start = backToCall(s, rail, '(0, react_jsx_runtime.jsxs)("a"');
  const open = s.indexOf('(', s.indexOf(')', start));
  const close = matchParen(s, open);
  log.push('star rail link removed ' + (close - start) + ' chars');
    s = cutCall(s, start);
  }
}

// 2) remove the 交流群 rail button
{
  const anchor = s.indexOf('"data-pop-trigger": "group"');
  if (anchor > 0) {
    const start = backToCall(s, anchor, '(0, react_jsx_runtime.jsxs)("button"');
    const open = s.indexOf('(', s.indexOf(')', start));
    const close = matchParen(s, open);
    log.push('group rail button removed ' + (close - start) + ' chars');
    s = cutCall(s, start);
  }
}

// 3) remove the whole 交流群 popup dialog (pop !== "group" ? ... : <dialog>)
{
  const anchor = s.indexOf('pop !== "group" ? null : ');
  if (anchor > 0) {
    const callStart = anchor + 'pop !== "group" ? null : '.length;
    const open = s.indexOf('(', s.indexOf(')', callStart));
    const close = matchParen(s, open);
    log.push('group dialog removed ' + (close - anchor) + ' chars');
    s = s.slice(0, anchor) + 'null' + s.slice(close);
  }
}

// 4) drop the two community QR image constants
for (const name of ['COMMUNITY_QR_WECHAT', 'COMMUNITY_QR_QQ']) {
  const re = new RegExp('\\n\\t\\tconst ' + name + ' = "[^"]*";');
  if (re.test(s)) { s = s.replace(re, ''); log.push(name + ' removed'); }
}

// 5) drop now-dead locale keys (en + zh)
{
  const re = /"shell\.(?:star|starHint|group[A-Za-z]*)":\s*"(?:[^"\\]|\\.)*",\n\t\t\t/g;
  const n = (s.match(re) ?? []).length;
  s = s.replace(re, '');
  log.push('locale keys removed: ' + n);
}

// 6) drop now-dead rail icon paths
{
  const lines = s.split('\n');
  const kept = lines.filter((line) => {
    const tr = line.trimStart();
    return !(['star: ', 'group: '].some((k) => tr.startsWith(k)) && tr.includes('<path') && line.startsWith('\t\t\t'));
  });
  log.push('icon lines removed: ' + String(lines.length - kept.length));
  s = kept.join('\n');
}

// 8) remove the upstream external links in the update panel (npm page / GitHub releases)
{
  let removed = 0;
  for (const constName of ['NPM_PAGE', 'RELEASES_PAGE']) {
    for (;;) {
      const anchor = s.indexOf('href: ' + constName + ',');
      if (anchor < 0) break;
      const start = backToCall(s, anchor, '(0, react_jsx_runtime.jsx)("a"');
      const open = s.indexOf('(', s.indexOf(')', start));
      matchParen(s, open);
      s = cutCall(s, start);
      removed += 1;
    }
  }
  log.push('update-panel external links removed: ' + removed);
  for (const constName of ['NPM_PAGE', 'RELEASES_PAGE']) {
    const re = new RegExp('\\n\\t\\tconst ' + constName + ' = "[^"]*";');
    if (re.test(s)) { s = s.replace(re, ''); log.push(constName + ' constant removed'); }
  }
  s = s.replace('比 npm 上的', '比线上版本');
}

// 9) drop the upstream "restart the host" prompt (a single-build desktop app is always in sync)
{
  const from = 'const restartPending = clientVersion !== void 0 && backendVersion !== void 0 && compareVersions(clientVersion, backendVersion) !== 0;';
  if (s.includes(from)) { s = s.replace(from, 'const restartPending = false;'); log.push('restartPending prompt disabled'); }
}

// 10) rebrand leftover host-name strings (DSH -> XIOM), skipping base64 payloads
{
  const inBase64 = (idx) => /[A-Za-z0-9+/]{80,}/.test(s.slice(Math.max(0, idx - 300), idx + 300));
  let out = '';
  let i = 0;
  let replaced = 0;
  let kept = 0;
  for (;;) {
    const at = s.indexOf('DSH', i);
    if (at < 0) { out += s.slice(i); break; }
    out += s.slice(i, at);
    if (inBase64(at)) { out += 'DSH'; kept += 1; } else { out += 'XIOM'; replaced += 1; }
    i = at + 3;
  }
  s = out;
  log.push('DSH->XIOM replacements: ' + replaced + ' (base64 skipped: ' + kept + ')');
}

// 7) neutralise the comments that still name the removed entries (they ship inside the bundle)
s = s.replace('（Star、交流群、侧栏入口都塞不进 dock）', '（底栏塞不进 dock）');
s = s.replace('/* 底栏只放 7 个功能页，Star / 群 / 侧栏入口收起 */', '/* 底栏只放 7 个功能页 */');
s = s.replace('（侧栏入口塞不进 dock）', '（底栏塞不进 dock）');

// 12) pin the displayed version to the app's own version (popup used the baked plugin version).
// package.json is the single source of truth: XIOM's product version is whatever is shipped in
// the installer, so read it here instead of restating the literal in this script.
{
  let version = '1.0.0';
  try { version = JSON.parse(fs.readFileSync(join(ROOT, 'package.json'), 'utf8')).version ?? version } catch {}
  const at = /const POOL_VERSION = "[^"]*";/.exec(s);
  if (at) {
    const want = 'const POOL_VERSION = "' + version + '";';
    if (at[0] !== want) { s = s.replace(at[0], want); log.push('POOL_VERSION pinned to ' + version); }
  }
}

// 11) drop the leftover WeChat/QQ group QR images and their dead source-region marker
{
  const assetsDir = TARGET.replace(/lib[\\/]client\.js$/, '') + 'assets';
  let removedAssets = 0;
  try {
    for (const name of fs.readdirSync(assetsDir)) {
      if (/^community-qr-.*\.(jpe?g|png|webp|svg)$/iu.test(name)) {
        fs.rmSync(assetsDir + '/' + name, { force: true });
        removedAssets += 1;
      }
    }
  } catch {}
  log.push('group QR assets removed: ' + removedAssets);
  const marker = /\t*\/\/#region src\/client\/community-qr\.ts\n\t*\/\/#endregion\n/;
  if (marker.test(s)) { s = s.replace(marker, ''); log.push('community-qr region marker removed'); }
}

const backup = join(ROOT, 'scripts', 'client.js.orig');
if (!fs.existsSync(backup)) fs.writeFileSync(backup, fs.readFileSync(TARGET));
changed = s !== original;
if (!DRY && changed) {
  fs.writeFileSync(TARGET, s);
} else if (!DRY) {
  log.push('nothing to change (already clean)');
}
console.log(log.join('\n'));
console.log('size', before, '->', s.length, DRY ? '(dry)' : (changed ? '(written)' : '(unchanged)'));
