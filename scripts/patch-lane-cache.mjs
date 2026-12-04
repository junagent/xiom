/**
 * Upstream keeps an EMPTY model listing for a whole LISTING_TTL_MS (60s) window.
 *
 * `createChannelLane` caches `[]` when a channel is not ready yet — an unauthenticated
 * channel, or one whose catalogue has not been discovered in this process — and the
 * cache check is `Date.now() - hit.at < LISTING_TTL_MS` regardless of what it stored.
 * On a cold start that pins the 路由 roster at the pool rows only for a full minute
 * (observed: 39 candidates instead of 69, six chain members reported 不在册), and the
 * empty answer is refreshed again at the end of every window, so a chain can stay
 * crippled indefinitely.
 *
 * This patch keeps the 60s window for a real listing but retries an EMPTY one after
 * 15s, so a channel that becomes listable right after boot heals on the next ask.
 *
 * Idempotent; pass --dry to inspect without writing.
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const target = process.argv[2] ?? fileURLToPath(new URL('../node_modules/dsh-xdpool/lib/index.js', import.meta.url))
const dry = process.argv.includes('--dry')
const MARK = 'xdpoolEmptyListingRetry'
const ANCHOR = 'if (hit !== void 0 && Date.now() - hit.at < LISTING_TTL_MS) return Promise.resolve(hit.rows);'
const REPLACEMENT = 'if (hit !== void 0 && Date.now() - hit.at < (hit.rows.length > 0 ? LISTING_TTL_MS : 15e3)) return Promise.resolve(hit.rows); /* ' + MARK + ' */'

let source = readFileSync(target, 'utf8')
if (source.includes(MARK)) { console.log('lane-cache: already patched'); process.exit(0) }
const count = source.split(ANCHOR).length - 1
if (count !== 1) { console.error('lane-cache: expected exactly 1 anchor, found ' + count); process.exit(1) }
const next = source.replace(ANCHOR, REPLACEMENT)
if (dry) { console.log('lane-cache: would patch', target); process.exit(0) }
const backup = target + '.orig-lane-cache'
if (!existsSync(backup)) copyFileSync(target, backup)
writeFileSync(target, next)
console.log('lane-cache: patched', target)