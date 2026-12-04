#!/usr/bin/env node
/**
 * XIOM patch: surface the REAL upstream failure text for channel-backed models (upstream defect).
 *
 * The pack's host-llm adapters report failures as `{ kind: "error", failure: { message, code, status } }`
 * (see channel-pack/src/*-adapter.ts), but the lane's `failureOf(reason)` in lib/index.js only looks at
 * `reason.error` and `reason.message`. Result: every channel failure reached the user as
 *   「channel trae: the channel reported a failure without a message」
 * while the upstream had in fact said
 *   「We're sorry, the param is invalid. Please try with a valid param. (code=4001) —— 模型「deepseek-v4.1-flash」不被上游接受」
 * or 「您当前无权调用该模型，请联系企业管理员开通。」
 *
 * Fix: accept `reason.failure` as a message/status source too. Idempotent; backs up to
 * lib/index.js.orig-failure-reason.
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'lib', 'index.js');
const MARKER = 'xdpoolFailureReason';
let source = readFileSync(target, 'utf8');

if (source.includes(MARKER)) {
  console.log('[patch-failure-reason] already applied');
  process.exit(0);
}

const ANCHOR = '\tconst inner = typeof record.error === "object" && record.error !== null ? record.error : record;';
const REPLACEMENT = '\tconst inner = typeof record.error === "object" && record.error !== null ? record.error : typeof record.failure === "object" && record.failure !== null ? record.failure : record; /* ' + MARKER + ' */';

const count = source.split(ANCHOR).length - 1;
if (count !== 1) {
  console.error('[patch-failure-reason] anchor found ' + count + ' times (expected 1)');
  process.exit(1);
}
if (!existsSync(target + '.orig-failure-reason')) copyFileSync(target, target + '.orig-failure-reason');
source = source.replace(ANCHOR, REPLACEMENT);
writeFileSync(target, source);
console.log('[patch-failure-reason] channel failures now carry the upstream message');
