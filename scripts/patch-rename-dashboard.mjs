#!/usr/bin/env node
// XIOM: the pool's own dashboard page and the host's "用量" ledger (usage.mjs) overlap
// by roughly 60% — both count calls/tokens/latency — which reads as two competing
// accounting pages. They are NOT the same thing, so instead of deleting either one we
// relabel the upstream page to what it actually is: a channel-level, in-memory view
// (2000 samples, cleared on restart) that additionally carries region views and
// retry-recovered counts the gateway cannot see. The host ledger stays the authoritative
// on-disk one (per key, per protocol, 30 days) and both pages point at each other.
//   A) sidebar tab + page title: 数据看板 -> 渠道明细 (zh + en)
//   B) the visible page subtitle says "memory only" and points at the top-bar 用量 button
//   C) the locale hints (shown elsewhere) carry the same pointer
// Idempotent per anchor: a swap whose replacement is already present is skipped, so new
// swaps can be appended after a build without rewinding the file. Supports --dry.
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'lib', 'client.js');
const backup = target + '.orig-channel-detail';
const dry = process.argv.includes('--dry');
const marker = '/* xiomChannelDetail */';

if (!existsSync(target)) { console.error('[detail] client.js not found'); process.exit(0); }
let src = readFileSync(target, 'utf8');
const fail = (m) => { console.error('[detail] ' + m); process.exit(1); };

// The page subtitle is a hardcoded JSX template (not a locale key) — this is the text a
// reader actually sees above the table, so the pointer has to be here, not in locale.
const orgFrom = 'children: \`全部渠道汇总 · 内存中保留最近 \${String(USAGE_MAX_SAMPLES)} 次调用\`';
const orgTo = 'children: \`全部渠道汇总 · 内存中保留最近 \${String(USAGE_MAX_SAMPLES)} 次调用（重启清零）· 长周期账本见顶栏「用量」\`';

const swaps = [
  // A — page/tab name (zh + en)
  ['"shell.tabLedger": "数据看板",', '"shell.tabLedger": "渠道明细",', 'zh tab label'],
  ['"ledger.title": "数据看板",', '"ledger.title": "渠道明细",', 'zh page title'],
  ['children: "数据看板"', 'children: "渠道明细"', 'zh page heading'],
  ['"shell.tabLedger": "Dashboard",', '"shell.tabLedger": "Channel detail",', 'en tab label'],
  ['"ledger.title": "Data dashboard"', '"ledger.title": "Channel detail"', 'en page title'],
  // B — the subtitle people actually read
  [orgFrom, orgTo, 'page subtitle (memory only + pointer)'],
  // C — locale hints
  [
    '"shell.subLedger": "这台机器发出去什么、收回来什么，从池子上次启动算起。",',
    '"shell.subLedger": "这台机器发出去什么、收回来什么，从池子上次启动算起（仅内存，重启清零）。按密钥与协议的长周期账本见顶栏「用量」。",',
    'zh sidebar hint',
  ],
  [
    '"ledger.sub": "这里每个数字，都是这个池子真实发出去的调用数出来的。",',
    '"ledger.sub": "这里每个数字，都是这个池子真实发出去的调用数出来的。本页只在内存里、重启清零；按密钥与协议的长周期账本请用顶栏「用量」。",',
    'zh page subtitle locale',
  ],
  [
    '"shell.subLedger": "What this machine sent and got back, since the pool last started.",',
    '"shell.subLedger": "What this machine sent and got back, since the pool last started (memory only, cleared on restart). For the on-disk ledger use the top-bar usage button.",',
    'en sidebar hint',
  ],
  [
    '"ledger.sub": "Every number here is counted from calls this pool actually made.",',
    '"ledger.sub": "Every number here is counted from calls this pool actually made. This page lives in memory only and is cleared on restart; for the on-disk per-key ledger use the top-bar usage button.",',
    'en page subtitle locale',
  ],
];

for (const [from, to, label] of swaps) {
  if (src.includes(to)) { console.log('[detail] ' + label + ' — already applied'); continue; }
  const first = src.indexOf(from);
  if (first < 0) fail('anchor not found: ' + label);
  if (src.indexOf(from, first + 1) >= 0) fail('anchor is not unique: ' + label);
  src = src.slice(0, first) + to + src.slice(first + from.length);
  console.log('[detail] ' + label);
}

if (!src.startsWith(marker)) src = marker + '\n' + src;
if (dry) { console.log('[detail] dry run, nothing written'); process.exit(0); }
if (src === readFileSync(target, 'utf8')) { console.log('[detail] nothing to write'); process.exit(0); }
copyFileSync(target, backup);
writeFileSync(target, src);
console.log('[detail] patched ' + target + ' (backup: ' + backup + ')');
