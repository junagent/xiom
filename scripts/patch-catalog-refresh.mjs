// Make AggregateCatalog.refresh() notice a chain whose MEMBERS changed while its
// id and member COUNT stayed the same. Upstream only compares row ids + lengths, so a
// chain that booted with 2 resolvable members and later resolves 8 keeps the stale row
// and the executor never sees the channel members.
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const TARGET = process.argv[2] ?? fileURLToPath(new URL('../node_modules/dsh-xdpool/lib/index.js', import.meta.url));
const MARKER = 'xdpoolChainMemberCompare';
const dry = process.argv.includes('--dry');

const src = readFileSync(TARGET, 'utf8');
if (src.includes(MARKER)) {
  console.log('[patch-catalog-refresh] already applied');
  process.exit(0);
}

const anchor = '\t\tif (next.length === this.rows.length && chains.length === this.chainRows.length && next.every((row, index) => row.id === this.rows[index]?.id) && chains.every((row, index) => row.id === this.chainRows[index]?.id)) return this.current();';
const occurrences = src.split(anchor).length - 1;
if (occurrences !== 1) {
  console.error('[patch-catalog-refresh] anchor occurrences =', occurrences, '- refusing to patch');
  process.exit(1);
}

const replacement = [
  '\t\t/* ' + MARKER + ': also compare chain MEMBERS, not just ids and counts */',
  '\t\tconst xdpoolChainMembers = (row) => JSON.stringify(row?.models ?? []);',
  '\t\tif (next.length === this.rows.length && chains.length === this.chainRows.length && next.every((row, index) => row.id === this.rows[index]?.id) && chains.every((row, index) => row.id === this.chainRows[index]?.id && xdpoolChainMembers(row) === xdpoolChainMembers(this.chainRows[index]))) return this.current();'
].join('\n');

if (dry) {
  console.log('[patch-catalog-refresh] dry run - would replace 1 anchor');
  process.exit(0);
}
copyFileSync(TARGET, TARGET + '.orig-catalog-refresh');
writeFileSync(TARGET, src.replace(anchor, replacement));
console.log('[patch-catalog-refresh] patched', TARGET);
