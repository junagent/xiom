#!/usr/bin/env node
// XIOM - build the Windows installers from source, in one command.
//
//   node scripts/build-from-source.mjs                # full build (installers + checksums)
//   node scripts/build-from-source.mjs --dir          # unpacked app only, faster
//   node scripts/build-from-source.mjs --skip-install # reuse the existing node_modules
//
// What it does, in order:
//   1. preflight: Node version, npm, clean-ish tree, free disk
//   2. npm ci --legacy-peer-deps           (exact dependency tree from package-lock.json)
//   3. node scripts/apply-patches.mjs      (apply patches/dsh-xdpool-*.patch to node_modules; idempotent, also run by postinstall)
//   4. node scripts/make-notices.mjs        (THIRD-PARTY-NOTICES.txt, version stamped)
//   5. npm test                            (node --test, no network needed)
//   6. node scripts/scan-secrets.mjs        (no credential ever lands in a package)
//   7. electron-builder --win nsis portable
//   8. node scripts/checksums.mjs           (SHA256SUMS.txt + ASAR-MANIFEST.txt)
//
// The result is not byte-identical to the published installers (NSIS timestamps and
// compression differ). The app content is: compare ASAR-MANIFEST.txt digests.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, readdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NODE = process.execPath
const argv = process.argv.slice(2)
const flag = (name) => argv.includes('--' + name)
const value = (name, fallback = null) => {
  const i = argv.indexOf('--' + name)
  return i === -1 ? fallback : argv[i + 1]
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const VERSION = pkg.version
const OUT_DIR = resolve(ROOT, value('out', 'release'))
const SKIP_INSTALL = flag('skip-install')
const SKIP_TEST = flag('skip-test')
const SKIP_SCAN = flag('skip-scan')
const SKIP_PACK = flag('skip-pack')
const DIR_ONLY = flag('dir')
const REGISTRY = value('registry', process.env.XIOM_NPM_REGISTRY || '')

const started = Date.now()
function log(msg) {
  console.log('[build] ' + msg)
}
function fail(msg) {
  console.error('[build] FAILED: ' + msg)
  process.exit(1)
}
function run(label, command, args, extraEnv = {}) {
  const t0 = Date.now()
  // only npm needs a shell (it is npm.cmd on Windows); everything else is spawned
  // directly so that paths containing spaces stay intact
  const needsShell = process.platform === 'win32' && command === 'npm'
  const finalArgs = needsShell
    ? args.map((a) => (/[\s"]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a))
    : args
  log(label + ' -> ' + command + ' ' + finalArgs.join(' '))
  const res = spawnSync(command, finalArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
    shell: needsShell,
  })
  const secs = ((Date.now() - t0) / 1000).toFixed(1)
  if (res.status !== 0) fail(label + ' exited with ' + res.status + ' (after ' + secs + 's)')
  log(label + ' ok in ' + secs + 's')
}

// ---------- 1. preflight ----------
const major = Number(process.versions.node.split('.')[0])
if (Number.isNaN(major) || major < 20) fail('Node.js 20 or newer is required, found ' + process.version)
if (!existsSync(join(ROOT, 'package-lock.json'))) fail('package-lock.json is missing; this script builds exactly what the lockfile says')
log('XIOM ' + VERSION + ' - Node ' + process.version + ' - ' + process.platform + '/' + process.arch)
if (process.platform !== 'win32') {
  log('warning: the Windows installers are normally built on Windows; electron-builder may need wine elsewhere')
}
if (SKIP_INSTALL && !existsSync(join(ROOT, 'node_modules', 'dsh-xdpool'))) {
  fail('--skip-install given but node_modules/dsh-xdpool is missing; run without it')
}
log('output directory: ' + OUT_DIR)
// ---------- 2. dependencies ----------
if (SKIP_INSTALL) {
  log('skipping npm ci (--skip-install)')
} else {
  const npmArgs = ['ci', '--legacy-peer-deps', '--no-audit', '--no-fund']
  if (REGISTRY) npmArgs.push('--registry', REGISTRY)
  run('dependencies', 'npm', npmArgs)
}

// ---------- 2b. Electron binary ----------
// npm sometimes installs the electron package without its binary (the tarball has no
// postinstall script, and skipped scripts or a broken cache leave dist\\ empty).
// electron-builder then dies with "The specified electronDist does not exist", so fetch
// the binary ourselves before packaging.
const electronDir = join(ROOT, 'node_modules', 'electron')
const electronBinary = join(electronDir, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
if (!existsSync(electronBinary)) {
  if (!existsSync(join(electronDir, 'install.js'))) {
    fail('node_modules/electron is incomplete; run without --skip-install')
  }
  log('fetching the Electron binary (node_modules/electron/dist is missing)')
  const mirror = process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/'
  run('electron', NODE, [join(electronDir, 'install.js')], { ELECTRON_MIRROR: mirror })
  if (!existsSync(electronBinary)) {
    fail('the Electron binary is still missing; point ELECTRON_MIRROR at a reachable mirror')
  }
}

// ---------- 3. patches onto the vendored pool ----------
// The pool is shipped as a patched build: patches/dsh-xdpool-3.0.7.patch is the auditable diff
// from pristine to patched, applied by scripts/apply-patches.mjs. npm ci's postinstall already
// ran it; calling it again is idempotent and keeps --skip-install honest.
run('patches', NODE, [join(ROOT, 'scripts', 'apply-patches.mjs')])

// ---------- 4. tests ----------
if (SKIP_TEST) {
  log('skipping tests (--skip-test)')
} else {
  const testDir = join(ROOT, 'test')
  const testFiles = existsSync(testDir)
    ? readdirSync(testDir)
        .filter((f) => f.endsWith('.test.mjs'))
        .sort()
        .map((f) => join(testDir, f))
    : []
  if (testFiles.length === 0) fail('no *.test.mjs found in ' + testDir)
  run('tests', NODE, ['--test', ...testFiles])
}

// ---------- 5. secret scan ----------
if (SKIP_SCAN) {
  log('skipping secret scan (--skip-scan)')
} else {
  run('scan', NODE, [join(ROOT, 'scripts', 'scan-secrets.mjs')])
}

// ---------- 6. package ----------
const builder = join(ROOT, 'node_modules', 'electron-builder', 'cli.js')
const buildEnv = {
  // never try to sign: an open-source build has no certificate
  CSC_IDENTITY_AUTO_DISCOVERY: 'false',
  // electron-builder reads these for the Electron / NSIS binary mirrors
  ...(process.env.ELECTRON_MIRROR ? { ELECTRON_MIRROR: process.env.ELECTRON_MIRROR } : {}),
  ...(process.env.ELECTRON_BUILDER_BINARIES_MIRROR
    ? { ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR }
    : {}),
}
/* Honour --out for the actual electron-builder output too. Previously OUT_DIR was only used
   for post-build lookups, so --out custom failed after packaging into the default release/. */
const pack = (args) => run('package', NODE, [builder, ...args, '--config.directories.output=' + OUT_DIR], buildEnv)

if (SKIP_PACK) {
  log('skipping electron-builder (--skip-pack)')
} else {
  if (!existsSync(builder)) fail('electron-builder is not installed; run without --skip-install')
  // THIRD-PARTY-NOTICES.txt lists only the packages that really ship inside app.asar,
  // so it is generated from a packaged tree: pack the unpacked app, scan it, then pack
  // the real targets with the fresh notices included.
  pack(['--win', '--dir'])
  const prepacked = join(OUT_DIR, 'win-unpacked', 'resources', 'app.asar')
  if (!existsSync(prepacked)) fail('expected ' + prepacked + ' after the --dir build')
  run('notices', NODE, [join(ROOT, 'scripts', 'make-notices.mjs'), prepacked])
  if (DIR_ONLY) {
    log('--dir given: stopping after the unpacked build')
  } else {
    pack(['--win', 'nsis', 'portable'])
  }
}

// ---------- 7. checksums ----------
if (!SKIP_PACK && !DIR_ONLY) {
  run('checksums', NODE, [join(ROOT, 'scripts', 'checksums.mjs'), '--dir', OUT_DIR])
}

// ---------- summary ----------
const mins = ((Date.now() - started) / 60000).toFixed(1)
console.log('')
log('done in ' + mins + ' min')
if (existsSync(OUT_DIR)) {
  const made = readdirSync(OUT_DIR).filter((f) => /\.exe$/i.test(f) && f.includes(VERSION))
  for (const f of made) {
    console.log('    ' + f + '  ' + statSync(join(OUT_DIR, f)).size + ' bytes')
  }
  const sums = join(OUT_DIR, 'SHA256SUMS.txt')
  if (existsSync(sums)) {
    console.log('')
    const rows = readFileSync(sums, 'utf8').split('\n').filter((l) => /^[0-9a-f]{64}/.test(l))
    console.log(rows.join('\n'))
    console.log('')
    log('compare ASAR-MANIFEST.txt with the one on the release page to check the app content')
  }
}
