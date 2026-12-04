#!/usr/bin/env node
/**
 * XIOM patch: make chain member flattening channel-aware (upstream #141 round-trip).
 *
 * dsh-xdpool 3.0.7 lib/index.js flattenPlatforms() rebuilds a chain's member list from its
 * platform groups as "owner/model" for every owner except "workbuddy". A scan-login channel
 * member is addressed as "channel:model" (one token) and the editor stores it as
 * { owner: "trae", models: ["trae:deepseek-v4.1-flash"] } - so the server wrote
 * "trae/trae:deepseek-v4.1-flash", which matches no candidate, and the chain then reported
 * every channel member as missing on the next read. The client bundle already applies the
 * right rule in both directions; this patch applies the same rule on the server.
 *
 * Idempotent; backs up to lib/index.js.orig-combo-platforms before the first edit.
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'lib', 'index.js');
const backup = target + '.orig-combo-platforms';
const BT = String.fromCharCode(96);
const DOL = String.fromCharCode(36);
const TAIL = BT + DOL + '{owner}/' + DOL + '{model}' + BT + ';';
const ANCHOR_LINE = 'const id = owner === "workbuddy" ? model : ' + TAIL;
const REPLACEMENT = [
  'const xdpoolSelfOwned = /^[A-Za-z0-9_-]+:/u.test(model);',
  'const id = owner === "workbuddy" || xdpoolSelfOwned ? model : ' + TAIL
].join('\n' + '\t\t\t');

const source = readFileSync(target, 'utf8');
if (source.includes('xdpoolSelfOwned')) {
  console.log('[patch-combo-platforms] already applied');
  process.exit(0);
}
const hits = source.split(ANCHOR_LINE).length - 1;
if (hits !== 1) {
  console.error('[patch-combo-platforms] expected exactly 1 anchor, found ' + hits);
  process.exit(1);
}
if (!existsSync(backup)) copyFileSync(target, backup);
writeFileSync(target, source.split(ANCHOR_LINE).join(REPLACEMENT));
console.log('[patch-combo-platforms] flattenPlatforms is now channel-aware');
