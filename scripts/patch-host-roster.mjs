#!/usr/bin/env node
/**
 * XIOM patch: the login-channel roster must accumulate per channel, never flap (upstream defect).
 *
 * lib/index.js ends up with `let hostRosterCache = []` replaced wholesale by
 * `channelLane.rows()`. channelLane caches an EMPTY list per provider for LISTING_TTL_MS
 * (60s) whenever a listing fails — and a failure is normal right after boot or while a
 * channel reconnects. rows() therefore RESOLVES with an incomplete answer, the cache is
 * overwritten with it, and every chain member from a channel that happened to be cold
 * disappears:
 *   - 路由 prints 「这些成员暂时不在册」 and the editor's 平台顺序 shrinks;
 *   - worse, the executor's chain row (AggregateCatalog.chainRows) keeps whatever it saw at
 *     its last refresh, so a chain can end up rotating over a single surviving member
 *     (observed: 9 gateway calls all served by qodercn:qfmodel).
 *
 * The old cache must therefore be:
 *   - PER CHANNEL, so one channel being cold cannot erase another's rows;
 *   - only overwritten when that channel's new answer is NON-EMPTY (v1 of this patch reset
 *     every listed channel to [] each call, which is exactly the same flap in slower motion);
 *   - expired after 10 minutes, so a genuinely unplugged channel does not linger forever;
 *   - published as globalThis.__xdpoolHostRoster so the chain catalog's rows thunk
 *     (patch-chain-catalog.mjs) reads the same merged answer.
 *
 * Idempotent (upgrades v1 in place); backs up to lib/index.js.orig-host-roster.
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'lib', 'index.js');
const MARKER = 'xdpoolRosterByChannel';
let source = readFileSync(target, 'utf8');

const V1 = [
  '\t/* ' + MARKER + ': keep a channel\'s last good rows instead of letting a failed',
  '\t * listing (channelLane caches [] for 60s) erase them from every chain. */',
  '\tconst hostRosterCache = /* @__PURE__ */ new Map();',
  '\tconst HOST_ROSTER_TTL_MS = 6e5;',
  '\tconst hostRoster = async () => {',
  '\t\ttry {',
  '\t\t\tconst listed = (await channelLane.rows()).map((row) => ({',
  '\t\t\t\tid: row.id,',
  '\t\t\t\tchannel: row.channel,',
  '\t\t\t\tmodelId: row.modelId,',
  '\t\t\t\tname: row.name',
  '\t\t\t}));',
  '\t\t\tconst now = Date.now();',
  '\t\t\tfor (const row of listed) {',
  '\t\t\t\tconst entry = hostRosterCache.get(row.channel);',
  '\t\t\t\tif (entry === void 0 || entry.at !== now) hostRosterCache.set(row.channel, { at: now, rows: [] });',
  '\t\t\t}',
  '\t\t\tfor (const row of listed) hostRosterCache.get(row.channel).rows.push(row);',
  '\t\t\tfor (const [channel, entry] of [...hostRosterCache]) {',
  '\t\t\t\tif (now - entry.at > HOST_ROSTER_TTL_MS) hostRosterCache.delete(channel);',
  '\t\t\t}',
  '\t\t} catch (error) {',
  '\t\t\tctx.logger?.warn?.("dsh-xdpool: could not list login-channel models:", error);',
  '\t\t}',
  '\t\tconst merged = [];',
  '\t\tfor (const entry of hostRosterCache.values()) merged.push(...entry.rows);',
  '\t\treturn merged;',
  '\t};',
  '\tglobalThis["__xdpoolHostRoster"] = hostRoster;'
].join('\n');

const V2 = [
  '\t/* ' + MARKER + ': hostRosterCache is per channel and only replaced by a NON-EMPTY',
  '\t * answer — channelLane caches [] for 60s after a failed listing, and overwriting with it',
  '\t * used to erase every chain member from that channel (路由 「这些成员暂时不在册」, and an',
  '\t * executor chain row that rotated over a single surviving member). */',
  '\tconst hostRosterCache = /* @__PURE__ */ new Map();',
  '\tconst HOST_ROSTER_TTL_MS = 6e5;',
  '\tconst hostRoster = async () => {',
  '\t\ttry {',
  '\t\t\tconst grouped = /* @__PURE__ */ new Map();',
  '\t\t\tfor (const row of await channelLane.rows()) {',
  '\t\t\t\tconst entry = {',
  '\t\t\t\t\tid: row.id,',
  '\t\t\t\t\tchannel: row.channel,',
  '\t\t\t\t\tmodelId: row.modelId,',
  '\t\t\t\t\tname: row.name',
  '\t\t\t\t};',
  '\t\t\t\tconst bucket = grouped.get(row.channel);',
  '\t\t\t\tif (bucket === void 0) grouped.set(row.channel, [entry]);',
  '\t\t\t\telse bucket.push(entry);',
  '\t\t\t}',
  '\t\t\tconst now = Date.now();',
  '\t\t\tfor (const [channel, rows] of grouped) {',
  '\t\t\t\tif (rows.length > 0) hostRosterCache.set(channel, { at: now, rows });',
  '\t\t\t}',
  '\t\t\tfor (const [channel, entry] of [...hostRosterCache]) {',
  '\t\t\t\tif (now - entry.at > HOST_ROSTER_TTL_MS) hostRosterCache.delete(channel);',
  '\t\t\t}',
  '\t\t} catch (error) {',
  '\t\t\tctx.logger?.warn?.("dsh-xdpool: could not list login-channel models:", error);',
  '\t\t}',
  '\t\tconst merged = [];',
  '\t\tfor (const entry of hostRosterCache.values()) merged.push(...entry.rows);',
  '\t\treturn merged;',
  '\t};',
  '\tglobalThis["__xdpoolHostRoster"] = hostRoster;'
].join('\n');

if (source.includes(V2)) {
  console.log('[patch-host-roster] already applied (v2)');
  process.exit(0);
}
if (source.includes(V1)) {
  source = source.split(V1).join(V2);
  writeFileSync(target, source);
  console.log('[patch-host-roster] upgraded v1 → v2 (per-channel, non-empty only)');
  process.exit(0);
}
const ANCHOR = [
  '\t\t\tconst listed = (await channelLane.rows()).map((row) => ({',
  '\t\t\t\tid: row.id,',
  '\t\t\t\tchannel: row.channel,',
  '\t\t\t\tmodelId: row.modelId,',
  '\t\t\t\tname: row.name',
  '\t\t\t}));'
].join('\n');
if (!source.includes('let hostRosterCache = [];')) {
  console.error('[patch-host-roster] neither v1 nor the upstream anchor found');
  process.exit(1);
}
const ORIGINAL = [
  '\tlet hostRosterCache = [];',
  '\tconst hostRoster = async () => {',
  '\t\ttry {',
  ANCHOR,
  '\t\t} catch (error) {',
  '\t\t\tctx.logger?.warn?.("dsh-xdpool: could not list login-channel models:", error);',
  '\t\t}',
  '\t\treturn hostRosterCache;',
  '\t};'
].join('\n');
// dsh-xdpool 3.0.7 ships the same block written slightly differently (wholesale assignment
// instead of a local const), so both shapes are accepted.
const ORIGINAL_307 = [
  '\tlet hostRosterCache = [];',
  '\tconst hostRoster = async () => {',
  '\t\ttry {',
  '\t\t\thostRosterCache = (await channelLane.rows()).map((row) => ({',
  '\t\t\t\tid: row.id,',
  '\t\t\t\tchannel: row.channel,',
  '\t\t\t\tmodelId: row.modelId,',
  '\t\t\t\tname: row.name',
  '\t\t\t}));',
  '\t\t} catch (error) {',
  '\t\t\tctx.logger?.warn?.("dsh-xdpool: could not list login-channel models:", error);',
  '\t\t}',
  '\t\treturn hostRosterCache;',
  '\t};'
].join('\n');
const original = [ORIGINAL, ORIGINAL_307].find((o) => source.includes(o));
if (original === undefined) {
  console.error('[patch-host-roster] upstream hostRoster block not found (neither shape)');
  process.exit(1);
}
source = source.split(original).join(V2);
if (!existsSync(target + '.orig-host-roster')) copyFileSync(target, target + '.orig-host-roster');
writeFileSync(target, source);
console.log('[patch-host-roster] roster now accumulates per channel (v2)');
