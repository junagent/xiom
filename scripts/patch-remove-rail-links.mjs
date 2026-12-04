#!/usr/bin/env node
// XIOM: the upstream "侧栏入口" (sidebarRow) row only decides whether the DSH host
// shows an XD Pool row in ITS sidebar. XIOM is standalone, so the switch has nothing
// to control and does nothing visible. This patch removes it from the UI:
//   A) drops the links prop from the PoolShell call site (markup is not built at all)
//   B) drops the links slot inside .rail-foot
//   C) drops the three row.sidebarRow* locale strings (zh + en)
// Idempotent via marker 'xiomNoRailLinks'. Supports --dry.
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'lib', 'client.js');
const backup = target + '.orig-rail-links';
const dry = process.argv.includes('--dry');

if (!existsSync(target)) { console.error('[links] client.js not found'); process.exit(0); }
let src = readFileSync(target, 'utf8');
if (src.includes('xiomNoRailLinks')) { console.log('[links] already patched, nothing to do'); process.exit(0); }
const fail = (m) => { console.error('[links] ' + m); process.exit(1); };
const steps = [];

// ---- A: remove the prop from the call site ----
const propStart = 'links: (0, react_jsx_runtime.jsxs)("button", {';
const a0 = src.indexOf(propStart);
if (a0 < 0) fail('sidebarRow prop not found at call site');
if (src.indexOf(propStart, a0 + 1) >= 0) fail('sidebarRow prop anchor is not unique');
const tail = '\n\t\t\t\tchildren: page === "aggregate" ?';
const a1 = src.indexOf(tail, a0);
if (a1 < 0) fail('call site tail anchor not found');
if (src.indexOf(tail, a1 + 1) >= 0) fail('call site tail anchor is not unique');
src = src.slice(0, a0) + '/* xiomNoRailLinks */' + src.slice(a1);
steps.push('call-site prop removed');

// ---- B: remove the links slot inside .rail-foot ----
const footIdx = src.indexOf('className: "rail-foot"');
if (footIdx < 0) fail('rail-foot not found');
const region = src.slice(footIdx, footIdx + 4000);
let li = -1;
for (let i = region.indexOf('links'); i >= 0; i = region.indexOf('links', i + 1)) {
  const before = region[i - 1] || '';
  const after = region[i + 5] || '';
  const okBefore = /[\s,([{]/.test(before);
  const isIdent = /[A-Za-z0-9_$]/.test(after);
  if (okBefore && !isIdent) { li = footIdx + i; break; }
}
if (li < 0) fail('links slot not found in rail-foot');
src = src.slice(0, li) + 'null' + src.slice(li + 5);
steps.push('rail-foot slot removed');

// ---- C: drop the locale strings ----
const before = src;
src = src.replace(/^\t{3}"row\.sidebarRow(?:Title|On|Off)": "[^"]*",\n/gm, '');
steps.push(src === before ? 'locale strings: none found' : 'locale strings removed');

if (dry) { console.log('[links] dry run ok: ' + steps.join(', ')); process.exit(0); }
if (!existsSync(backup)) copyFileSync(target, backup);
writeFileSync(target, src);
console.log('[links] patched: ' + steps.join(', '));
