#!/usr/bin/env node
// XIOM: the custom title bar owns the brand, so the sidebar carries no brand block at all.
// 1) moves the version chip (the only entry point to the update dialog) into .rail-foot,
// 2) drops the "XIOM" wordmark,
// 3) renders the whole .rail-brand block as null.
// Idempotent: marker 'xiomNoRailBrand'. Safe on a partly patched tree. Supports --dry.
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'lib', 'client.js');
const backup = target + '.orig-brand';
const dry = process.argv.includes('--dry');

if (!existsSync(target)) {
  console.error('[brand] client.js not found:', target);
  process.exit(0);
}

let src = readFileSync(target, 'utf8');
if (src.includes('xiomNoRailBrand')) {
  console.log('[brand] already patched, nothing to do');
  process.exit(0);
}

const fail = (why) => { console.error('[brand] ' + why); process.exit(1); };
const steps = [];

// ---- step A: pull the version chip out of the brand block (skip if already moved) ----
if (!src.includes('xiomBrandIconOnly')) {
  const brandIdx = src.indexOf('const brand = (');
  if (brandIdx < 0) fail('brand component not found');
  const spanAnchor = '(0, react_jsx_runtime.jsxs)("span", { children: [(0, react_jsx_runtime.jsx)("div", {';
  const spanIdx = src.indexOf(spanAnchor, brandIdx);
  if (spanIdx < 0) fail('brand text span not found');
  const chipStart = src.indexOf('version === void 0 || version === "" ? null :', spanIdx);
  if (chipStart < 0) fail('version chip not found');
  const endMarker = '})] })]';
  const endIdx = src.indexOf(endMarker, chipStart);
  if (endIdx < 0) fail('brand block end marker not found');

  let chip = src.slice(chipStart, endIdx + 2);
  if (!chip.endsWith('})')) fail('chip slice looks wrong: ' + JSON.stringify(chip.slice(-40)));
  chip = chip.replace('className: "rail-ver",', 'className: "rail-item rail-ver",');
  chip = '/* xiomBrandIconOnly */ ' + chip;

  // drop the wordmark + chip container from the brand children
  src = src.slice(0, spanIdx - 2) + src.slice(endIdx + 6);

  // re-home the chip into .rail-foot
  const footIdx = src.indexOf('className: "rail-foot"');
  if (footIdx < 0) fail('rail-foot not found');
  const rel = /\n[ \t]*links\n/.exec(src.slice(footIdx));
  if (!rel) fail('rail-foot links slot not found');
  const linksPos = footIdx + rel.index + rel[0].indexOf('links');
  src = src.slice(0, linksPos) + 'links, ' + chip + src.slice(linksPos + 'links'.length);
  steps.push('version chip -> rail-foot');
}

// ---- step B: the sidebar brand block is not rendered at all ----
const brandIdx2 = src.indexOf('const brand = (');
if (brandIdx2 < 0) fail('brand component not found for removal');
const brandEnd = src.indexOf('\n\t\t\t});', brandIdx2);
if (brandEnd < 0) fail('brand component end not found');
const stop = brandEnd + '\n\t\t\t});'.length;
src = src.slice(0, brandIdx2) + 'const brand = null; /* xiomNoRailBrand */' + src.slice(stop);
steps.push('rail-brand -> null');

if (dry) {
  console.log('[brand] dry run ok: ' + steps.join(', '));
  process.exit(0);
}
if (!existsSync(backup)) copyFileSync(target, backup);
writeFileSync(target, src);
console.log('[brand] patched: ' + steps.join(', '));
