#!/usr/bin/env node
/**
 * XIOM patch: channel failures printed the provider prefix twice (cosmetic, upstream defect).
 *
 * The pack's adapters already prefix their failures with the provider ("codearts: 您当前无权调用…"),
 * and the lane wraps every failure as `channel <x>: <message>`, so the user read
 *   「channel codearts: codearts: 您当前无权调用该模型，请联系企业管理员开通。」
 * Fix: strip a leading "<channel>: " before composing the message. Idempotent; backs up to
 * lib/index.js.orig-channel-prefix.
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'lib', 'index.js');
const MARKER = 'xdpoolNoDuplicateChannelPrefix';
let source = readFileSync(target, 'utf8');
if (source.includes(MARKER)) { console.log('[patch-channel-prefix] already applied'); process.exit(0); }

const HELPER = [
  '/* ' + MARKER + ': the adapters already prefix failures with the provider name — do not',
  '   print "channel trae: trae: ..." for every upstream error. */',
  'function channelFailureMessage(channel, body) {',
  '\tconst text = typeof body === "string" ? body : String(body ?? "");',
  '\tconst prefix = channel + ": ";',
  '\treturn text.startsWith(prefix) ? `channel \${channel}: \${text.slice(prefix.length)}` : `channel \${channel}: \${text}`;',
  '}',
  ''
].join('\n');

const ANCHOR_FN = '\tconst rawStatus = inner.status ?? inner.code ?? record.status;';
if (source.split(ANCHOR_FN).length - 1 !== 1) { console.error('[patch-channel-prefix] failureOf anchor not unique'); process.exit(1); }

const REPLACEMENTS = [
  ['const message = `channel ${target.channel}: ${event.message}`;', 'const message = channelFailureMessage(target.channel, event.message);'],
  ['writeOpenAIError(res, 502, "channel_upstream_error", `channel ${target.channel}: ${message}`);', 'writeOpenAIError(res, 502, "channel_upstream_error", channelFailureMessage(target.channel, message));']
];
for (const [from, to] of REPLACEMENTS) {
  if (source.split(from).length - 1 !== 1) { console.error('[patch-channel-prefix] anchor not unique: ' + from.slice(0, 40)); process.exit(1); }
  source = source.replace(from, to);
}
// insert the helper right after failureOf() — anchor on its closing lines
const AFTER = '\t\tstatus: typeof rawStatus === "number" && Number.isFinite(rawStatus) ? rawStatus : void 0\n\t};\n}';
if (source.split(AFTER).length - 1 !== 1) { console.error('[patch-channel-prefix] helper insertion point not unique'); process.exit(1); }
source = source.replace(AFTER, AFTER + '\n' + HELPER);

if (!existsSync(target + '.orig-channel-prefix')) copyFileSync(target, target + '.orig-channel-prefix');
writeFileSync(target, source);
console.log('[patch-channel-prefix] channel errors no longer repeat the provider name');
