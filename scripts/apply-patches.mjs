#!/usr/bin/env node
/**
 * XIOM — apply the vendored patches to node_modules/dsh-xdpool.
 *
 * Why a patch file instead of a pile of scripts: this project ships a modified copy of
 * `dsh-xdpool` (community links stripped, display and protocol fixes). That used to be done by
 * eighteen `scripts/patch-*.mjs` / `strip-community.mjs` scripts chained in `predist`, each one
 * doing string replacement on `node_modules/dsh-xdpool` at build time. They had to be re-read and
 * re-ordered whenever the dependency moved, some of them hard-coded a developer's absolute path,
 * and none of them left an auditable record of what the shipped copy actually changes.
 *
 * Now the whole patch is one unified diff under `patches/` (generated from pristine 3.0.7 to the
 * patched tree), next to a small JSON file naming the package version and the files it deletes.
 * `postinstall` runs this script so a plain `npm install --legacy-peer-deps` produces exactly the
 * tree the installers are built from; `npm run strip` stays as an alias (it is idempotent).
 *
 * No dependencies: the hunk applier below is ~60 lines and exact (no fuzz).
 */
import { readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PATCH_DIR = join(ROOT, 'patches')
const DRY = process.argv.includes('--dry-run')

/** Split text into lines that keep their own terminator; no extra empty line at EOF. */
export function splitLines(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/**
 * Parse a git-style unified diff into [{ file, hunks: [{ oldStart, oldLines, newLines, lines }] }].
 * `lines` keeps the leading ' ' / '+' / '-' marker, one entry per diff line (without terminator).
 * Sections without hunks (binary files) are ignored: deletions are listed in the JSON file.
 */
export function parsePatch(text) {
  const out = []
  let current = null
  let hunk = null
  const raw = text.split('\n')
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i]
    if (line.startsWith('diff --git ')) {
      current = null
      hunk = null
      continue
    }
    if (line.startsWith('--- ') && raw[i + 1]?.startsWith('+++ ')) {
      const next = raw[i + 1]
      /* --no-prefix diff of a/… and b/…: strip the leading directory component. */
      const rel = (p) => p.replace(/^(a|b)\//, '')
      const before = line.slice(4).trim()
      const after = next.slice(4).trim()
      current = { file: rel(after === '/dev/null' ? before : after), hunks: [] }
      out.push(current)
      i += 1
      hunk = null
      continue
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (m !== null && current !== null) {
      hunk = {
        oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
      }
      current.hunks.push(hunk)
      continue
    }
    if (hunk !== null) {
      if (line.startsWith('\\')) continue /* "\ No newline at end of file" */
      if (line === '' && i === raw.length - 1) continue /* trailing newline of the patch file */
      if (/^[ +-]/.test(line)) hunk.lines.push(line)
    }
  }
  return out.filter((f) => f.hunks.length > 0)
}

/** Index where block (array of lines with terminators) occurs, preferring the one nearest `hint`. */
function locate(lines, block, hint) {
  if (block.length === 0) return Math.min(Math.max(hint, 0), lines.length)
  let best = -1
  for (let i = 0; i + block.length <= lines.length; i++) {
    let ok = true
    for (let j = 0; j < block.length; j++) {
      if (lines[i + j] !== block[j]) { ok = false; break }
    }
    if (ok && (best === -1 || Math.abs(i - hint) < Math.abs(best - hint))) best = i
  }
  return best
}

/**
 * Apply one file's hunks to its text. Returns { text, applied, already } where `applied` counts the
 * hunks that changed the file and `already` the ones that were present verbatim; throws when a
 * hunk is neither (the dependency changed under the patch).
 */
export function applyFilePatch(original, filePatch) {
  /* Work on bare line content (terminators stripped), so LF/CRLF differences between the diff and
     the installed file never matter; the file's dominant terminator is restored when writing. */
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = splitLines(original).map((l) => l.replace(/\r?\n$/, ''))
  let applied = 0
  let already = 0
  /* Net line shift introduced by hunks we edited so far in this call. */
  let shift = 0
  for (let h = 0; h < filePatch.hunks.length; h++) {
    const hunk = filePatch.hunks[h]
    const oldBlock = []
    const newBlock = []
    for (const l of hunk.lines) {
      const mark = l[0]
      const body = l.slice(1)
      if (mark === ' ' || mark === '-') oldBlock.push(body)
      if (mark === ' ' || mark === '+') newBlock.push(body)
    }
    const wantOld = Math.min(Math.max(hunk.oldStart - 1 + shift, 0), lines.length)
    const wantNew = Math.min(Math.max(hunk.newStart - 1 + shift, 0), lines.length)
    /* Exact position first, so an insertion whose context also survives elsewhere is not replayed. */
    if (locate(lines, oldBlock, wantOld) === wantOld) {
      lines.splice(wantOld, oldBlock.length, ...newBlock)
      shift += newBlock.length - oldBlock.length
      applied += 1
      continue
    }
    /* Already patched? The new block sits where the diff's + side says it should. */
    if (locate(lines, newBlock, wantNew) === wantNew) { already += 1; continue }
    /* Position drifted (an earlier hunk was skipped or the file was reformatted): search by content. */
    const nearOld = locate(lines, oldBlock, wantOld)
    if (nearOld !== -1) {
      lines.splice(nearOld, oldBlock.length, ...newBlock)
      shift += newBlock.length - oldBlock.length
      applied += 1
      continue
    }
    if (locate(lines, newBlock, wantNew) !== -1) { already += 1; continue }
    throw new Error(`hunk #${h + 1} does not apply to ${filePatch.file} (starting line ${hunk.oldStart})`)
  }
  const endsWithNewline = /\r?\n$/.test(original)
  const text = lines.join(eol) + (endsWithNewline ? eol : '')
  return { text, applied, already }
}

/** Apply every patch + deletion recorded in patches/ to node_modules/<package>. */
export function applyVendoredPatches({ root = ROOT, dry = false, log = console.log } = {}) {
  const dir = join(root, 'patches')
  const metas = readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
  if (metas.length === 0) throw new Error('no patch metadata under ' + dir)
  let changed = 0
  let skipped = 0
  let removed = 0
  for (const metaFile of metas) {
    const meta = JSON.parse(readFileSync(join(dir, metaFile), 'utf8'))
    const patchFile = join(dir, meta.patch)
    if (!existsSync(patchFile)) throw new Error('patch file missing: ' + meta.patch)
    const pkgDir = join(root, 'node_modules', meta.package)
    const manifest = join(pkgDir, 'package.json')
    if (!existsSync(manifest)) throw new Error(meta.package + ' is not installed (run npm install first)')
    const have = JSON.parse(readFileSync(manifest, 'utf8')).version
    if (have !== meta.version) {
      throw new Error(`${meta.package}@${have} is installed but ${metaFile} was generated for ${meta.version}; ` +
        're-generate the patch against the new version instead of forcing it')
    }
    for (const file of parsePatch(readFileSync(patchFile, 'utf8'))) {
      const target = join(pkgDir, file.file)
      if (!existsSync(target)) throw new Error('patch target missing: ' + file.file)
      const result = applyFilePatch(readFileSync(target, 'utf8'), file)
      if (result.applied > 0) {
        changed += 1
        if (!dry) writeFileSync(target, result.text)
      } else if (result.already > 0) skipped += 1
    }
    for (const rel of meta.delete ?? []) {
      const target = join(pkgDir, rel)
      if (existsSync(target)) {
        removed += 1
        if (!dry) rmSync(target, { force: true })
      }
    }
    log(`[patch] ${meta.package}@${meta.version}: ${dry ? 'would apply' : 'patch'} ${changed} file(s), ` +
      `${skipped} already applied, ${removed} file(s) removed`)
  }
  return { changed, skipped, removed }
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    applyVendoredPatches({ dry: DRY })
  } catch (e) {
    console.error('[patch] FAILED: ' + (e?.message ?? e))
    process.exit(1)
  }
}
