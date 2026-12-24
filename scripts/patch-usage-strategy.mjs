import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Patch the vendored channel-pack so that the per-channel 「账号使用方式」
// (POST /plugins/dsh-xdpool/channels/usage) actually influences account
// selection. Upstream 3.0.7 only publishes the override map to
// process.env.DSH_XDPOOL_CHANNEL_USAGE; nothing inside the pack ever reads it,
// so every mode behaved like 「优先」. Idempotent: re-running is a no-op once the
// marker below is present.

const argPath = process.argv.slice(2).find((a) => !a.startsWith('--'));
const TARGET =
  argPath ?? join(ROOT, 'node_modules', 'dsh-xdpool', 'vendor', 'channel-pack', 'pack.js');
const DRY = process.argv.includes('--dry');
const MARK = 'xdpoolUsageOrder';

const original = fs.readFileSync(TARGET, 'utf8');
if (original.includes(MARK)) {
  console.log('[patch-usage-strategy] already patched, nothing to do');
  process.exit(0);
}

const IMPORT_ANCHOR = 'const require = __ofmCreateRequire(import.meta.url)\n';
const LOOP_ANCHOR =
  'if (candidates.length === 0) return null;\n    const failures = [];\n    for (const entry of candidates) {';

for (const [name, anchor] of [
  ['import', IMPORT_ANCHOR],
  ['loop', LOOP_ANCHOR],
]) {
  const n = original.split(anchor).length - 1;
  if (n !== 1) throw new Error('anchor ' + name + ' matched ' + n + ' times, expected 1');
}

const HELPER = `// [XIOM patch] 让「账号使用方式」真正生效。
// 上游 3.0.7 只把策略写进 process.env.DSH_XDPOOL_CHANNEL_USAGE，池里却没有读者，
// 于是五个选项全部退化成「优先」。这里在解析凭据前按策略重排候选账号，
// 任何异常都退回原始顺序（不影响请求主路径）。
function xdpoolUsageOrder(pool, provider, modelId, candidates) {
  try {
    if (!Array.isArray(candidates) || candidates.length < 2) return candidates;
    const raw = process.env.DSH_XDPOOL_CHANNEL_USAGE;
    if (!raw) return candidates;
    const overrides = JSON.parse(raw);
    const strategy = overrides && typeof overrides === "object" ? overrides[provider] : void 0;
    if (!strategy || strategy === "priority") return candidates;
    const state = pool.__xiomUsageState || (pool.__xiomUsageState = {
      cursor: new Map(),
      seq: new Map(),
      tick: 0,
      sticky: new Map()
    });
    const key = provider + "|" + modelId;
    const ordered = candidates.slice();
    if (strategy === "round-robin") {
      const at = (state.cursor.get(key) ?? 0) % ordered.length;
      state.cursor.set(key, at + 1);
      if (at > 0) ordered.push(...ordered.splice(0, at));
      return ordered;
    }
    if (strategy === "balanced") {
      let best = 0;
      let bestSeq = Infinity;
      for (let i = 0; i < ordered.length; i += 1) {
        const seen = state.seq.get(ordered[i].id) ?? 0;
        if (seen < bestSeq) {
          bestSeq = seen;
          best = i;
        }
      }
      if (best !== 0) ordered.unshift(ordered.splice(best, 1)[0]);
      state.tick += 1;
      state.seq.set(ordered[0].id, state.tick);
      return ordered;
    }
    if (strategy === "sticky") {
      const bound = state.sticky.get(key);
      const at = bound === void 0 ? -1 : ordered.findIndex((entry) => entry.id === bound);
      if (at > 0) ordered.unshift(ordered.splice(at, 1)[0]);
      if (at < 0) state.sticky.set(key, ordered[0].id);
      return ordered;
    }
    if (strategy === "expiry") {
      let best = -1;
      let bestAt = Infinity;
      for (let i = 1; i < ordered.length; i += 1) {
        const at = Number(ordered[i] && ordered[i].expiresAt) || Infinity;
        if (at < bestAt) {
          bestAt = at;
          best = i;
        }
      }
      if (best > 0) ordered.unshift(ordered.splice(best, 1)[0]);
      return ordered;
    }
    return candidates;
  } catch {
    return candidates;
  }
}
`;

let s = original.replace(IMPORT_ANCHOR, IMPORT_ANCHOR + HELPER);
s = s.replace(
  LOOP_ANCHOR,
  'if (candidates.length === 0) return null;\n    const failures = [];\n    for (const entry of xdpoolUsageOrder(this, provider, modelId, candidates)) {',
);

if (s === original) throw new Error('patch produced no change');
if (DRY) {
  console.log('[patch-usage-strategy] dry run ok, +' + (s.length - original.length) + ' bytes');
  process.exit(0);
}
const backup = TARGET + '.orig';
if (!fs.existsSync(backup)) fs.writeFileSync(backup, original);
fs.writeFileSync(TARGET, s);
console.log(
  '[patch-usage-strategy] patched ' + TARGET + ' (+' + (s.length - original.length) + ' bytes)',
);
