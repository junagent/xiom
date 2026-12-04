#!/usr/bin/env node
/**
 * XIOM patch: keep a login-channel chain member in its `channel:model` form (upstream defect).
 *
 * `splitPlatforms()` turns a chain's flat member list back into editor platform groups.
 * For a channel member (`trae:glm-5.3-flashx`) it used to store the group as
 * `{ owner: "trae", models: ["glm-5.3-flashx"] }` — i.e. it DROPPED the channel half.
 * The editor then re-flattens that group with
 *
 *     const id = platform.owner === "workbuddy" || selfOwned ? model : `${owner}/${model}`;
 *
 * where `selfOwned` only matches a model that still carries its `channel:` prefix. With the
 * prefix gone, saving turned the member into `trae/glm-5.3-flashx`, which matches no
 * candidate: the chain silently lost that member, 路由 showed 「这些成员暂时不在册」, and the
 * executor stopped rotating over it. Editing ANY chain (even deleting another one) therefore
 * corrupted every channel member it contained.
 *
 * The fix keeps the full `channel:model` token in the group, so both the editor's flatten
 * and the server's flattenPlatforms() (already self-owned aware) preserve it.
 *
 * Idempotent; backs up to lib/index.js.orig-split-platforms.
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const target = join(here, '..', 'node_modules', 'dsh-xdpool', 'lib', 'index.js');
const MARKER = 'xdpoolKeepChannelToken';
let source = readFileSync(target, 'utf8');
if (source.includes(MARKER)) {
  console.log('[patch-split-platforms] already applied');
  process.exit(0);
}

const from = "\t\tconst channelMember = channelMemberOf(id);\n\t\tconst parsed = channelMember === void 0 ? parseProviderModelId(id) : null;\n\t\tconst owner = channelMember === void 0 ? parsed === null ? POOL_OWNER : parsed.providerId : channelMember.channel;\n\t\tconst model = channelMember === void 0 ? parsed === null ? id : parsed.modelId : channelMember.model;";

const to = [
  "		const channelMember = channelMemberOf(id);",
  "		const parsed = channelMember === void 0 ? parseProviderModelId(id) : null;",
  "		const owner = channelMember === void 0 ? parsed === null ? POOL_OWNER : parsed.providerId : channelMember.channel;",
  "		/** " + MARKER + ": a channel member keeps its full token — the editor only leaves an id",
  "		 * alone when it still reads `channel:model`, so stripping the channel here would turn",
  "		 * the member into `channel/model` on the next save and orphan it. */",
  "		const model = channelMember === void 0 ? parsed === null ? id : parsed.modelId : id;"
].join('\n');

const hits = source.split(from).length - 1;
if (hits !== 1) {
  console.error('[patch-split-platforms] expected 1 anchor, found ' + hits);
  process.exit(1);
}
source = source.replace(from, to);
if (!existsSync(target + '.orig-split-platforms')) copyFileSync(target, target + '.orig-split-platforms');
writeFileSync(target, source);
console.log('[patch-split-platforms] channel chain members keep their channel:model token');
