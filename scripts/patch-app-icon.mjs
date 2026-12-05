#!/usr/bin/env node
// XIOM: replace the pool's placeholder nav avatar (an inline SVG gradient mask) with the
// real application icon, so the top-left mark inside the app matches the desktop shortcut.
// Idempotent: the marker 'xiomAppIcon' guards a second run. Backs up the original once.
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'lib', 'client.js');
const backup = target + '.orig';
const dry = process.argv.includes('--dry');

if (!existsSync(target)) {
  console.error('[app-icon] client.js not found:', target);
  process.exit(0);
}

let source = readFileSync(target, 'utf8');
if (source.includes('xiomAppIcon')) {
  console.log('[app-icon] already patched, nothing to do');
  process.exit(0);
}

const anchor = 'style: { backgroundImage: `url("${avatar === "" || avatar === void 0 ? POOL_NAV_ICON_MASK_URL : avatar}")` }';
const replacement = 'style: { /* xiomAppIcon */ backgroundImage: \'url("/icon.png")\', backgroundSize: "contain", backgroundRepeat: "no-repeat", backgroundPosition: "center" }';

const hits = source.split(anchor).length - 1;
// Superseded: patch-brand-icon-only.mjs renders the whole .rail-brand block as null, so the
// avatar this patch used to rewrite no longer exists. On an already-patched tree (the normal
// state of a re-build) that leaves 0 anchors — that is not an error, and failing here would
// abort the whole strip chain and silently skip the patches that follow.
if (hits === 0 && source.includes('xiomNoRailBrand')) {
  console.log('[app-icon] superseded by patch-brand-icon-only (rail brand is null), nothing to do');
  process.exit(0);
}
if (hits !== 1) {
  console.error('[app-icon] expected exactly 1 anchor, found ' + hits);
  process.exit(1);
}

source = source.replace(anchor, replacement);
if (dry) {
  console.log('[app-icon] dry run ok, would rewrite 1 anchor');
  process.exit(0);
}
if (!existsSync(backup)) copyFileSync(target, backup);
writeFileSync(target, source);
console.log('[app-icon] patched rail logo -> /icon.png (backup: client.js.orig)');
