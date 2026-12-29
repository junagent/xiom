#!/usr/bin/env node
// XIOM release checksums.
//
// Produces two files next to the artifacts (default: ./release):
//   SHA256SUMS.txt    - sha256 of every .exe of this version (sha256sum-compatible)
//   ASAR-MANIFEST.txt - sha256 of every file inside app.asar + one aggregate tree digest
//
// Why both: the .exe hashes prove the download is the byte-for-byte file this project
// published. The manifest describes the content of the app, so somebody who builds from
// source can diff their own build against ours.
//
// Usage: node scripts/checksums.mjs [--version 1.1.1] [--dir release] [--asar path] [--no-write]
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
function arg(name, fallback = null) {
  const i = argv.indexOf('--' + name)
  return i === -1 ? fallback : argv[i + 1]
}
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const version = arg('version', pkg.version)
const outDir = resolve(ROOT, arg('dir', 'release'))
const write = !argv.includes('--no-write')

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}
// The checksum utilities accept spaces in names.  For the remaining characters
// with special meaning in their checksum format, use the escaping emitted by
// sha256sum itself rather than changing the published filename.
function checksumName(file) {
  const escaped = file.replaceAll('\\', '\\\\').replaceAll('\n', '\\n')
  return escaped === file ? file : '\\' + escaped
}
function hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}
function sizeOf(p) {
  try {
    return statSync(p).size
  } catch {
    return 0
  }
}
// ---------- 1. installers ----------
if (!existsSync(outDir)) {
  console.error('[checksums] no such directory: ' + outDir)
  process.exit(1)
}
const artifacts = readdirSync(outDir)
  .filter((f) => f.toLowerCase().endsWith('.exe') && f.includes(version))
  .sort()
  .map((f) => {
    const file = join(outDir, f)
    return { name: f, size: statSync(file).size, sha256: sha256File(file) }
  })
if (artifacts.length === 0) {
  console.error('[checksums] no .exe for version ' + version + ' in ' + outDir)
  process.exit(1)
}

// ---------- 2. app.asar manifest ----------
const asarPath =
  [arg('asar', null), join(outDir, 'win-unpacked', 'resources', 'app.asar')]
    .filter(Boolean)
    .find((p) => existsSync(p) && sizeOf(p) > 0) ?? null

let manifest = null
if (asarPath) {
  const asar = await import(
    pathToFileURL(join(ROOT, 'node_modules', '@electron', 'asar', 'lib', 'asar.js')).href,
  )
  const entries = asar.listPackage(asarPath).map((e) => e.replace(/^\\/, ''))
  const files = []
  for (const entry of entries) {
    let bytes = null
    try {
      bytes = asar.extractFile(asarPath, entry)
    } catch {
      continue // directories
    }
    files.push({ path: entry.split('\\').join('/'), size: bytes.length, sha256: hex(bytes) })
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const rows = files.map((f) => f.path + '\t' + f.size + '\t' + f.sha256)
  const treeDigest = hex(Buffer.from(rows.join('\n'), 'utf8'))
  const treeBytes = files.reduce((n, f) => n + f.size, 0)
  const notable = files.filter((f) =>
    !f.path.startsWith('node_modules/') || f.path === 'node_modules/dsh-xdpool/lib/client.js',
  )
  manifest = { files, treeDigest, treeBytes, notable }
} else {
  console.warn('[checksums] no app.asar found - manifest skipped')
}
// ---------- 3. write ----------
const stamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z')
const sumsText = [
  '# XIOM ' + version + ' - SHA256 of the published installers',
  '# generated ' + stamp + ' by scripts/checksums.mjs',
  '# Windows:     certutil -hashfile "XIOM Setup ' + version + '.exe" SHA256',
  '# macOS/Linux: shasum -a 256 -c SHA256SUMS.txt',
  '# names below are the exact published download names (spaces are preserved)',
  ...artifacts.map((a) => a.sha256 + '  ' + checksumName(a.name)),
].join('\n')

const manifestText = manifest
  ? [
      '# app.asar content manifest - XIOM ' + version,
      '# generated ' + stamp + ' by scripts/checksums.mjs',
      '#',
      '# asar-tree-sha256 hashes every entry (path, size, sha256) sorted by path.',
      '# Build from source, run this script on your own build, compare the two digests:',
      '# an equal tree digest means your build carries exactly the same files as ours.',
      'asar-tree-sha256: ' + manifest.treeDigest,
      'entries: ' + manifest.files.length,
      'bytes: ' + manifest.treeBytes,
      '',
      '# files this project authors or patches (the rest is unmodified node_modules)',
      ...manifest.notable.map((f) => f.sha256 + '  ' + pad(f.size) + '  ' + f.path),
      '',
      '# every entry: sha256, size, path',
      ...manifest.files.map((f) => f.sha256 + '  ' + pad(f.size) + '  ' + f.path),
      '',
    ].join('\n')
  : '# app.asar not found - manifest not produced' + '\n'

function pad(n) {
  return String(n).padStart(9)
}

if (write) {
  writeFileSync(join(outDir, 'SHA256SUMS.txt'), sumsText)
  writeFileSync(join(outDir, 'ASAR-MANIFEST.txt'), manifestText)
}

for (const a of artifacts) {
  console.log('  ' + a.sha256 + '  ' + a.name + '  (' + a.size + ' bytes)')
}
if (manifest) {
  console.log(
    '  ' + manifest.treeDigest + '  asar-tree  (' + manifest.files.length + ' entries, ' + manifest.treeBytes + ' bytes)',
  )
}
if (write) {
  console.log('[checksums] wrote SHA256SUMS.txt and ASAR-MANIFEST.txt into ' + outDir)
}
