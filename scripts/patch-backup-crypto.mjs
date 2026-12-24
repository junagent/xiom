/**
 * Seal XIOM's backups in the backend (marker: xdpoolBackupSeal).
 *
 * dsh-xdpool's 备份 page asks the pack for `backup.export`, which answers with PLAIN TEXT
 * credentials, and only then encrypts that answer inside the page. The plaintext therefore
 * travels over loopback HTTP into the renderer, where devtools, an injected script or anything
 * else on the same origin can read it — the encryption protects the file on disk, not the trip.
 *
 * backend.mjs now seals and unseals inside the main process (export: password accompanies the
 * request and only an envelope comes back; import: a sealed envelope goes out and the pack only
 * ever sees plaintext produced inside the backend). This patch makes the upstream card use that
 * instead of doing the crypto itself — three small edits to a file we otherwise leave untouched.
 *
 * Idempotent: the edited anchors no longer match on a second run.
 */
import fs from 'node:fs';

const argPath = process.argv.slice(2).find((a) => !a.startsWith('--'));
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = argPath ?? join(ROOT, 'node_modules', 'dsh-xdpool', 'lib', 'client.js');
const DRY = process.argv.includes('--dry');
const original = fs.readFileSync(TARGET, 'utf8');
let s = original;
const log = [];

function replaceOnce(from, to, label) {
  const hits = s.split(from).length - 1;
  if (hits === 0) return false;
  if (hits > 1) throw new Error(label + ': anchor is not unique (' + String(hits) + ' hits)');
  s = s.replace(from, to);
  log.push(label);
  return true;
}

// 1) export: give the backend the password, so it can seal the payload before we ever see it
replaceOnce('callPack("backup.export", {})', 'callPack("backup.export", { password })', 'export request carries the password');

// 2) export: the answer now carries an envelope, not a payload — and that is success, not empty
replaceOnce('if (value?.payload === void 0) {', 'if (value?.payload === void 0 && value?.envelope === void 0) {', 'export empty-check accepts an envelope');

// 3) export: use the sealed envelope; keep the old in-page path as a fallback for a backend
//    that could not seal (older build, or an unavailable crypto module)
replaceOnce('const envelope = await encryptBackup(JSON.stringify(value.payload), password);',
  'const envelope = value?.envelope ?? await encryptBackup(JSON.stringify(value?.payload), password); /* xdpoolBackupSeal */',
  'export uses the sealed envelope');

// 4) import: hand the envelope over instead of decrypting it in the page
{
  const lines = s.split('\n');
  const at = lines.findIndex((line) => line.includes('payload = JSON.parse(await decryptBackup(parsed, restorePassword));'));
  if (at < 0) {
    if (s.includes('__xiomSealed')) log.push('import already sealed');
  } else {
    const block = lines.slice(at - 1, at + 5).map((line) => line.trim());
    const shapeOk = block[0] === 'try {' && block[2] === '} catch {' && block[3] === 'setError("密码不对，或文件已损坏。");' && block[4] === 'return;' && block[5] === '}';
    if (!shapeOk) throw new Error('import block does not look like the expected try/catch: ' + JSON.stringify(block));
    const indent = lines[at].slice(0, lines[at].indexOf('payload'));
    lines.splice(at - 1, 6,
      indent + '// xdpoolBackupSeal: the envelope goes to the backend, which decrypts it there.',
      indent + '// The password and the plaintext never meet inside this page.',
      indent + 'payload = { __xiomSealed: parsed, __xiomPassword: restorePassword };',
    );
    s = lines.join('\n');
    log.push('import forwards the sealed envelope');
  }
}

if (!s.includes('xdpoolBackupSeal')) log.push('WARNING: no marker in the result — anchors may have drifted');
const backupFile = TARGET + '.orig-backup-seal';
if (!fs.existsSync(backupFile)) fs.writeFileSync(backupFile, original);
const changed = s !== original;
if (!DRY && changed) fs.writeFileSync(TARGET, s);
if (log.length === 0) log.push('nothing to change (already patched)');
console.log(log.join('\n'));
console.log('size', original.length, '->', s.length, DRY ? '(dry)' : (changed ? '(written)' : '(unchanged)'));
