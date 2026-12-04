#!/usr/bin/env node
/**
 * XIOM patch: 账号池 → 测试 must probe a model the account can actually call (upstream defect).
 *
 * Two upstream problems, one patch:
 *
 * 1. The UI calls RPC `account.test` with only { provider, accountId }. pack.js then falls back to
 *    `catalogIds[0]` of `fullCatalogIds()` — the WHOLE catalog, including models the user switched
 *    off. For trae the first entry is `Doubao-Seed-Code`, so every probe answered
 *    「无法确认：… (code=4001) —— 模型「Doubao-Seed-Code」不被上游接受」 on a perfectly healthy account.
 *    Fix: filter through the pool's model blacklist first.
 *
 * 2. Even the first ENABLED model can be a "仅可见但不可调用" custom model (trae: glm-5v-turbo answers
 *    4001 while deepseek-v4.1-flash works). A single probe therefore says nothing about the account.
 *    Fix: when no explicit modelId was requested, walk up to 4 enabled candidates and report the
 *    first real answer.
 *
 * NOTE `listDisabledModels(provider)` returns a MAP of modelId → boolean where **true means
 * disabled** (see `disabledModelsFor()`, which builds its Set from `perProvider[id] === true`).
 * Two earlier versions of this patch got that polarity wrong and were silently inert.
 *
 * Idempotent (upgrades the earlier insertions in place); backs up to
 * vendor/channel-pack/pack.js.orig-test-model.
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'vendor', 'channel-pack', 'pack.js');
let source = readFileSync(target, 'utf8');

const MARKER = 'xdpoolTestableModels';
const FALLBACK = 'xdpoolTestFallback';
const backup = () => { if (!existsSync(target + '.orig-test-model')) copyFileSync(target, target + '.orig-test-model'); };

// ── 1. polarity repair (v2 → v3) ────────────────────────────────────────────────
if (source.includes('raw[key] === false')) {
  source = source.split('raw[key] === false').join('raw[key] === true');
  backup();
  writeFileSync(target, source);
  console.log('[patch-test-model] polarity repaired (true = disabled)');
}

// ── 2. hoist the candidate list so the fallback loop can see it ─────────────────
if (!source.includes('let xdpoolTestable = [];')) {
  const anchor = '        let modelId = pickTestModel(entry, [], req.modelId);';
  const count = source.split(anchor).length - 1;
  if (count !== 1) { console.error('[patch-test-model] modelId anchor found ' + count + ' times'); process.exit(1); }
  source = source.replace(anchor, '        /* ' + MARKER + ' */\n        let xdpoolTestable = [];\n' + anchor);
  backup();
  writeFileSync(target, source);
  console.log('[patch-test-model] hoisted the enabled-model candidate list');
}

if (source.includes('          const xdpoolTestable = (() => {')) {
  source = source.replace('          const xdpoolTestable = (() => {', '          xdpoolTestable = (() => {');
  writeFileSync(target, source);
  console.log('[patch-test-model] inner declaration turned into an assignment');
}

// ── 3. the fallback loop ───────────────────────────────────────────────────────
if (source.includes(FALLBACK)) {
  console.log('[patch-test-model] already applied');
  process.exit(0);
}
const ANCHOR = '        const value = await testAccount(pool, accountId, modelId);\n        return { ok: true, value };';
if (!source.includes(ANCHOR)) { console.error('[patch-test-model] testAccount call site not found'); process.exit(1); }
const BLOCK = [
  '        let value = await testAccount(pool, accountId, modelId);',
  '        /* ' + FALLBACK + ': a "visible but not callable" model answers 4001 while the account is',
  '           healthy, so keep walking the enabled candidates until one really answers. */',
  '        if (value.ok !== true && (typeof req.modelId !== "string" || req.modelId === "")) {',
  '          const xdpoolTried = /* @__PURE__ */ new Set([modelId]);',
  '          for (const xdpoolCandidate of xdpoolTestable) {',
  '            if (value.ok === true || xdpoolTried.size >= 4) break;',
  '            if (xdpoolTried.has(xdpoolCandidate)) continue;',
  '            xdpoolTried.add(xdpoolCandidate);',
  '            value = await testAccount(pool, accountId, xdpoolCandidate);',
  '          }',
  '        }',
  '        return { ok: true, value };'
].join('\n');
source = source.replace(ANCHOR, BLOCK);
backup();
writeFileSync(target, source);
console.log('[patch-test-model] 测试 now probes enabled models and falls back through them');
