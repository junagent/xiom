#!/usr/bin/env node
/**
 * XIOM patch: give the chain catalog the login-channel roster (upstream #177, half-done).
 *
 * In dsh-xdpool 3.0.7 the AggregateCatalog is constructed with a placeholder rows thunk
 * (`async () => []`) and `aggregateCatalog.refresh()` runs once, during apply(), before any
 * login channel has ever been listed. The shim's own `hostRows` option IS wired to
 * channelLane.rows(), so a chain member naming `trae:deepseek-v4.1-flash` resolves fine when
 * the routing page asks (combosStatusOf awaits hostRoster() live) but NOT for the catalog the
 * executor actually reads: there the chain keeps only its pool members. Symptom: the routing
 * page shows a 5-platform chain while `model: combo:<chain>` round-robins over the two WorkBuddy
 * members only, and channel members never receive a turn.
 *
 * This patch (1) makes the catalog's rows thunk read the lane once it exists, (2) re-refreshes
 * the catalog in a burst after start (the lane caches an EMPTY roster for LISTING_TTL_MS = 60s
 * when its first listing races the channel connect, so early refreshes see nothing) and then
 * every 5 minutes, (3) refreshes whenever the routing page reads the chain document.
 *
 * Idempotent; backs up to lib/index.js.orig-chain-catalog before the first edit.
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'lib', 'index.js');
const backup = target + '.orig-chain-catalog';
const source = readFileSync(target, 'utf8');
const OLD_TIMERS = '\tfor (const delay of [12e3, 45e3]) setTimeout(xdpoolWarmChainCatalog, delay);\n\tsetInterval(xdpoolWarmChainCatalog, 9e5).unref?.();';
const NEW_TIMERS = '\tfor (const delay of [12e3, 30e3, 5e4, 8e4, 12e4]) setTimeout(xdpoolWarmChainCatalog, delay);\n\tsetInterval(xdpoolWarmChainCatalog, 3e5).unref?.();';
if (source.includes('xdpoolWarmChainCatalog')) {
  if (!source.includes(OLD_TIMERS)) {
    console.log('[patch-chain-catalog] already applied (warm schedule current)');
    process.exit(0);
  }
  writeFileSync(target, source.replace(OLD_TIMERS, NEW_TIMERS));
  console.log('[patch-chain-catalog] warm schedule upgraded');
  process.exit(0);
}
const edits = [
  {
    label: 'rows thunk',
    from: '\t\tasync () => []\n\t);',
    to: [
      '\t\tasync () => {',
      '\t\t\tconst lane = globalThis["__xdpoolChannelLane"];',
      '\t\t\tif (lane === void 0) return [];',
      '\t\t\ttry {',
      '\t\t\t\treturn await lane.rows();',
      '\t\t\t} catch {',
      '\t\t\t\treturn [];',
      '\t\t\t}',
      '\t\t}',
      '\t);'
    ].join('\n')
  },
  {
    label: 'lane registration',
    from: '\tconst lanModelsOf = () => {',
    to: [
      '\t/** XIOM: the catalog rows thunk above needs the lane once it exists. */',
      '\tglobalThis["__xdpoolChannelLane"] = channelLane;',
      '\tconst lanModelsOf = () => {'
    ].join('\n')
  },
  {
    label: 'boot refresh',
    from: '\taggregateCatalog.refresh();\n\tconst freeCatalog',
    to: [
      '\taggregateCatalog.refresh();',
      '\t/** XIOM: the refresh above ran before any channel was listed. */',
      '\tconst xdpoolWarmChainCatalog = () => {',
      '\t\ttry {',
      '\t\t\tvoid aggregateCatalog.refresh();',
      '\t\t} catch {',
      '\t\t}',
      '\t};',
      '\tfor (const delay of [12e3, 30e3, 5e4, 8e4, 12e4]) setTimeout(xdpoolWarmChainCatalog, delay);',
      '\tsetInterval(xdpoolWarmChainCatalog, 3e5).unref?.();',
      '\tconst freeCatalog'
    ].join('\n')
  },
  {
    label: 'routing page refresh',
    from: 'combosDocument: async () => combosStatusOf(readAggregateSettingsSync(), aggregateCatalog, core.catalogs.cn.current(), await hostRoster()),',
    to: [
      'combosDocument: async () => {',
      '\t\t\t\t\tconst rows = await hostRoster();',
      '\t\t\t\t\txdpoolWarmChainCatalog();',
      '\t\t\t\t\treturn combosStatusOf(readAggregateSettingsSync(), aggregateCatalog, core.catalogs.cn.current(), rows);',
      '\t\t\t\t},'
    ].join('\n')
  }
];
let next = source;
for (const edit of edits) {
  const hits = next.split(edit.from).length - 1;
  if (hits !== 1) {
    console.error('[patch-chain-catalog] ' + edit.label + ': expected 1 anchor, found ' + hits);
    process.exit(1);
  }
  next = next.split(edit.from).join(edit.to);
}
if (!existsSync(backup)) copyFileSync(target, backup);
writeFileSync(target, next);
console.log('[patch-chain-catalog] catalog now sees the channel roster');
