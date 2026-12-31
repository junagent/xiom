#!/usr/bin/env node
/**
 * XIOM 发布校验门禁与幂等资产上传助手。
 *
 *   node scripts/release-gate.mjs                 # 校验门禁（打包 + npm run checksums 之后）
 *   node scripts/release-gate.mjs upload [...]    # 逐个上传资产并回读远端 digest 核对
 *
 * 门禁顺序固定，任何一步失败都抛错并以非零退出码结束：
 *   1. 重新生成 THIRD-PARTY-NOTICES.txt，解析版本与组件数量，必须与 package.json 一致且非空
 *   2. 执行 npm run build:renderer，保证渲染层包是最新的
 *   3. 读取 release/win-unpacked/resources 里的许可声明与 workdir 根文件逐字节比对
 *   4. 核对 SHA256SUMS.txt / latest.yml / ASAR-MANIFEST.txt 与磁盘产物和 app.asar 一致
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RELEASE_DIR = join(ROOT, 'release')
const CREDENTIALS_FILE = join(homedir(), '.dsh', '.credentials.yaml')

const say = (text) => process.stdout.write(text + '\n')
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const sha512 = (buf) => createHash('sha512').update(buf).digest('base64')
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
const must = (ok, msg) => { if (!ok) throw new Error(msg) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function uploadNameFor(diskName) {
  return diskName.startsWith('XIOM Setup ') ? 'XIOM-Setup-' + diskName.slice('XIOM Setup '.length) : diskName
}

export function parseNotices(text) {
  const version = /^版本：(.+)$/mu.exec(text)?.[1]?.trim() ?? null
  const raw = /^三、随包分发的 npm 依赖（共 (\d+) 个）$/mu.exec(text)?.[1]
  const count = raw === undefined ? NaN : Number(raw)
  return { version, count }
}

export function parseLatest(text) {
  const field = (re) => {
    const m = re.exec(text)
    return m ? m[1].trim().replace(/^['"]|['"]$/gu, '') : null
  }
  return {
    version: field(/^version:\s*(.+)$/mu),
    path: field(/^path:\s*(.+)$/mu),
    topSha512: field(/^sha512:\s*(.+)$/mu),
    url: field(/^\s+-\s+url:\s*(.+)$/mu),
    fileSha512: field(/^\s+sha512:\s*(.+)$/mu),
    size: Number(field(/^\s+size:\s*(\d+)$/mu)),
  }
}

export function parseSums(text) {
  const entries = []
  for (const line of text.split(/\r?\n/u)) {
    if (line === '' || line.startsWith('#')) continue
    const m = /^([0-9a-f]{64})  (.+)$/u.exec(line)
    if (!m) throw new Error('SHA256SUMS.txt 行格式非法：' + line)
    entries.push({ sha256: m[1], name: m[2] })
  }
  return entries
}

export function parseAsarManifest(text) {
  const header = (/^# app\.asar content manifest - XIOM (.+)$/mu.exec(text)?.[1] ?? null)?.trim() ?? null
  const treeDigest = /^asar-tree-sha256: ([0-9a-f]{64})$/mu.exec(text)?.[1] ?? null
  const entriesRaw = /^entries: (\d+)$/mu.exec(text)?.[1]
  const bytesRaw = /^bytes: (\d+)$/mu.exec(text)?.[1]
  const files = new Map()
  for (const line of text.split(/\r?\n/u)) {
    const m = /^([0-9a-f]{64})\s+(\d+)  (.+)$/u.exec(line)
    if (!m) continue
    const row = { sha256: m[1], size: Number(m[2]) }
    const prev = files.get(m[3])
    if (prev && (prev.sha256 !== row.sha256 || prev.size !== row.size)) {
      throw new Error('ASAR-MANIFEST.txt 同一路径出现矛盾记录：' + m[3])
    }
    files.set(m[3], row)
  }
  return {
    header,
    treeDigest,
    entries: entriesRaw === undefined ? NaN : Number(entriesRaw),
    bytes: bytesRaw === undefined ? NaN : Number(bytesRaw),
    files,
  }
}

export function readAsarFiles(asarPath) {
  const require = createRequire(join(ROOT, 'package.json'))
  const asar = require('@electron/asar')
  const files = new Map()
  for (const entry of asar.listPackage(asarPath)) {
    const raw = entry.replace(/^\\/u, '')
    let bytes
    try {
      bytes = asar.extractFile(asarPath, raw)
    } catch (error) {
      // listPackage 也会列出目录条目（如 node_modules），它们没有文件内容可抽。
      if (/directory or link/iu.test(String(error?.message))) continue
      throw error
    }
    files.set(raw.split('\\').join('/'), bytes)
  }
  return files
}

export function hashAsarFiles(files) {
  const rows = new Map()
  let totalBytes = 0
  for (const [path, bytes] of files) {
    rows.set(path, { size: bytes.length, sha256: sha256(bytes) })
    totalBytes += bytes.length
  }
  const sorted = [...rows.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const treeDigest = sha256(Buffer.from(sorted.map((p) => p + '\t' + rows.get(p).size + '\t' + rows.get(p).sha256).join('\n'), 'utf8'))
  return { rows, totalBytes, treeDigest }
}

/** 校验 SHA256SUMS / latest.yml / ASAR-MANIFEST 与磁盘产物、app.asar 完全一致。 */
export function verifyRelease({ version, root = ROOT, releaseDir = RELEASE_DIR } = {}) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const wake = version ?? pkg.version
  const summary = { version: wake }

  // ---- SHA256SUMS.txt
  const sumsText = readFileSync(join(releaseDir, 'SHA256SUMS.txt'), 'utf8')
  must(new RegExp('^# XIOM ' + escapeRe(wake) + ' - SHA256 of the published installers$', 'mu').test(sumsText),
    'SHA256SUMS.txt 头部版本不是 ' + wake)
  const sums = parseSums(sumsText)
  must(sums.length > 0, 'SHA256SUMS.txt 没有任何产物记录')
  for (const entry of sums) {
    const file = join(releaseDir, entry.name)
    must(existsSync(file), 'SHA256SUMS.txt 指向的文件不存在：' + entry.name)
    const actual = sha256(readFileSync(file))
    must(actual === entry.sha256, 'SHA-256 不一致：' + entry.name + ' 清单=' + entry.sha256 + ' 磁盘=' + actual)
  }
  const listed = new Set(sums.map((e) => e.name))
  const diskExes = readdirSync(releaseDir).filter((n) => /\.exe$/iu.test(n) && n.includes(wake)).sort()
  must(diskExes.length > 0, 'release/ 里没有 ' + wake + ' 的 exe 产物')
  const unlisted = diskExes.filter((n) => !listed.has(n))
  must(unlisted.length === 0, 'release/ 里有未列入 SHA256SUMS.txt 的安装包（临时副本请清理）：' + unlisted.join(', '))
  must(sums.length === diskExes.length, 'SHA256SUMS.txt 条目数 ' + sums.length + ' 与磁盘安装包数 ' + diskExes.length + ' 不一致')
  summary.installers = sums.length
  summary.sums = sums.map((e) => e.name + '=' + e.sha256)

  // ---- latest.yml
  const latestText = readFileSync(join(releaseDir, 'latest.yml'), 'utf8')
  const latest = parseLatest(latestText)
  const setupUploadName = 'XIOM-Setup-' + wake + '.exe'
  must(latest.version === wake, 'latest.yml version=' + latest.version + '，期望 ' + wake)
  must(latest.path === setupUploadName, 'latest.yml path=' + latest.path + '，期望 ' + setupUploadName)
  must(latest.url === setupUploadName, 'latest.yml files[0].url=' + latest.url + '，期望 ' + setupUploadName)
  must(Number.isFinite(latest.size) && latest.size > 0, 'latest.yml size 非法：' + latest.size)
  must(typeof latest.fileSha512 === 'string' && latest.fileSha512.length > 0, 'latest.yml files[0].sha512 缺失')
  must(latest.fileSha512 === latest.topSha512, 'latest.yml 顶层 sha512 与 files[0].sha512 不一致')
  const setupDisk = sums.find((e) => uploadNameFor(e.name) === setupUploadName)
  must(setupDisk, 'SHA256SUMS.txt 中没有对应 ' + setupUploadName + ' 的安装包记录')
  const setupBuf = readFileSync(join(releaseDir, setupDisk.name))
  must(setupBuf.length === latest.size, 'latest.yml size=' + latest.size + ' 与磁盘 ' + setupBuf.length + ' 不一致')
  const setupSha512 = sha512(setupBuf)
  must(setupSha512 === latest.fileSha512, 'latest.yml sha512 与磁盘安装包不一致')
  summary.latest = { path: latest.path, size: latest.size, sha512: latest.fileSha512 }

  // ---- ASAR-MANIFEST.txt
  const asarPath = join(releaseDir, 'win-unpacked', 'resources', 'app.asar')
  must(existsSync(asarPath), '缺少 ' + asarPath + '（先运行 npm run dist）')
  const files = readAsarFiles(asarPath)
  const computed = hashAsarFiles(files)
  const manifestText = readFileSync(join(releaseDir, 'ASAR-MANIFEST.txt'), 'utf8')
  const manifest = parseAsarManifest(manifestText)
  must(manifest.header === wake, 'ASAR-MANIFEST.txt 头部版本=' + manifest.header + '，期望 ' + wake)
  must(manifest.treeDigest === computed.treeDigest, 'ASAR 树摘要不一致：清单=' + manifest.treeDigest + ' 实测=' + computed.treeDigest)
  must(manifest.entries === files.size, 'ASAR 条目数不一致：清单=' + manifest.entries + ' 实测=' + files.size)
  must(manifest.bytes === computed.totalBytes, 'ASAR 字节数不一致：清单=' + manifest.bytes + ' 实测=' + computed.totalBytes)
  must(manifest.files.size === files.size, 'ASAR-MANIFEST.txt 列出的文件数 ' + manifest.files.size + ' 与实际 ' + files.size + ' 不一致')
  let verifiedFiles = 0
  for (const [p, row] of manifest.files) {
    const actual = computed.rows.get(p)
    must(actual, 'ASAR-MANIFEST.txt 列出了包内不存在的文件：' + p)
    must(actual.size === row.size, 'ASAR 文件大小不一致：' + p + ' 清单=' + row.size + ' 实测=' + actual.size)
    must(actual.sha256 === row.sha256, 'ASAR 文件 SHA-256 不一致：' + p)
    verifiedFiles += 1
  }
  for (const p of computed.rows.keys()) {
    must(manifest.files.has(p), 'app.asar 中有文件不在 ASAR-MANIFEST.txt：' + p)
  }
  const embedded = files.get('package.json')
  must(embedded, 'app.asar 里没有 package.json')
  const embeddedPkg = JSON.parse(embedded.toString('utf8'))
  must(embeddedPkg.version === wake, 'app.asar 内 package.json 版本=' + embeddedPkg.version + '，期望 ' + wake)
  // 包内自研源码必须与工作区一致：防止改了源码却忘了重新打包。
  const authored = [
    ...pkg.build.files.filter((f) => f.endsWith('.mjs') && !f.startsWith('!')),
    'renderer/app.js', 'renderer/vendor.js', 'renderer/index.html', 'renderer/license-panel.js',
  ]
  for (const p of new Set(authored)) {
    const packed = files.get(p)
    must(packed, 'app.asar 缺少源码文件：' + p)
    const disk = join(root, p)
    must(existsSync(disk), '工作区缺少源码文件：' + p)
    must(packed.equals(readFileSync(disk)), 'app.asar 内的 ' + p + ' 与工作区不一致（源码已变更，需要重新打包）')
  }
  summary.asar = { entries: files.size, bytes: computed.totalBytes, treeDigest: computed.treeDigest, verifiedFiles }
  return summary
}

function runNpm(script) {
  // Windows 上直接 spawn npm 需要 shell:true，Node 会对带参数的 shell 调用发 DEP0190；
  // 这里只拼接内部固定脚本名，并通过 cmd /c 执行整条命令，不传未转义参数。
  const r = process.platform === 'win32'
    ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'npm run ' + script], { cwd: ROOT, stdio: 'inherit' })
    : spawnSync('npm', ['run', script], { cwd: ROOT, stdio: 'inherit' })
  must(r.status === 0, 'npm run ' + script + ' 失败，退出码 ' + r.status)
}

/** 强制顺序门禁：任一步失败抛错，不返回半成品结论。 */
export function runGate() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const version = pkg.version
  say('[release-gate] 1/4 重新生成 THIRD-PARTY-NOTICES.txt 并核对版本与组件数')
  runNpm('notices')
  const noticesText = readFileSync(join(ROOT, 'THIRD-PARTY-NOTICES.txt'), 'utf8')
  const notices = parseNotices(noticesText)
  must(notices.version === version, 'THIRD-PARTY-NOTICES.txt 版本=' + notices.version + '，期望 ' + version)
  must(Number.isInteger(notices.count) && notices.count > 0, 'THIRD-PARTY-NOTICES.txt 组件数量非法：' + notices.count)
  say('[release-gate]    version=' + notices.version + ' components=' + notices.count + ' sha256=' + sha256(Buffer.from(noticesText, 'utf8')))

  say('[release-gate] 2/4 执行 npm run build:renderer')
  runNpm('build:renderer')

  say('[release-gate] 3/4 核对包内 THIRD-PARTY-NOTICES.txt 与仓库文件逐字节一致')
  const packagedPath = join(RELEASE_DIR, 'win-unpacked', 'resources', 'THIRD-PARTY-NOTICES.txt')
  must(existsSync(packagedPath), '缺少 ' + packagedPath + '（先运行 npm run dist）')
  const packagedBuf = readFileSync(packagedPath)
  const repoBuf = readFileSync(join(ROOT, 'THIRD-PARTY-NOTICES.txt'))
  const packagedSha = sha256(packagedBuf)
  must(packagedBuf.equals(repoBuf), '包内许可声明与仓库根文件不一致：包内=' + packagedSha + ' 仓库=' + sha256(repoBuf) + '（重新 npm run dist）')
  say('[release-gate]    packaged=' + packagedSha + ' repo=' + sha256(repoBuf) + ' bytes=' + packagedBuf.length + ' identical')

  say('[release-gate] 4/4 核对 SHA256SUMS.txt / latest.yml / ASAR-MANIFEST.txt / app.asar')
  const verified = verifyRelease({ version, root: ROOT, releaseDir: RELEASE_DIR })
  say('[release-gate]    installers=' + verified.installers + ' latest=' + verified.latest.path + ' size=' + verified.latest.size + ' sha512=' + verified.latest.sha512)
  say('[release-gate]    asar entries=' + verified.asar.entries + ' bytes=' + verified.asar.bytes + ' tree=' + verified.asar.treeDigest)
  say('[release-gate] PASS version=' + version + ' components=' + notices.count)
  return { version, notices, ...verified }
}

// ---------------------------------------------------------------- upload helper

function resolveToken(tokenFile) {
  if (process.env.GITHUB_TOKEN) return { token: process.env.GITHUB_TOKEN.trim(), source: 'env GITHUB_TOKEN' }
  const target = tokenFile ?? CREDENTIALS_FILE
  must(existsSync(target), '读取凭据文件失败：' + target + '（也可设 GITHUB_TOKEN 环境变量）')
  const raw = readFileSync(target, 'utf8')
  const m = /GITHUB_TOKEN\s*:\s*["']?([A-Za-z0-9_.\-]+)/u.exec(raw)
  must(m, '凭据文件里没有 GITHUB_TOKEN：' + target)
  return { token: m[1], source: 'local credentials file' }
}

export function collectAssets(version, releaseDir = RELEASE_DIR) {
  const assets = [
    { diskName: 'XIOM Setup ' + version + '.exe', uploadName: 'XIOM-Setup-' + version + '.exe' },
    { diskName: 'XIOM-Portable-' + version + '.exe', uploadName: 'XIOM-Portable-' + version + '.exe' },
    { diskName: 'latest.yml', uploadName: 'latest.yml' },
    { diskName: 'SHA256SUMS.txt', uploadName: 'SHA256SUMS.txt' },
    { diskName: 'ASAR-MANIFEST.txt', uploadName: 'ASAR-MANIFEST.txt' },
  ]
  return assets.map((a) => {
    const diskPath = join(releaseDir, a.diskName)
    must(existsSync(diskPath), '上传源文件不存在：' + diskPath)
    return { ...a, diskPath }
  })
}

async function ghFetch(token, method, url, { body, headers } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'xiom-release-gate',
      ...headers,
    },
    body,
    signal: AbortSignal.timeout(900_000),
  })
  if (res.status === 204) return { status: 204, data: null }
  const text = await res.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  return { status: res.status, data }
}

async function verifyRemoteAsset(token, api, repo, assetId, expected) {
  let last = null
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const r = await ghFetch(token, 'GET', api + '/repos/' + repo + '/releases/assets/' + assetId)
    const a = r.data
    if (r.status === 200 && a && a.state === 'uploaded' && a.size === expected.size && a.digest === 'sha256:' + expected.sha256) return a
    last = r.status + ' ' + JSON.stringify(a && { name: a.name, state: a.state, size: a.size, digest: a.digest })
    if (attempt < 5) await sleep(2000)
  }
  throw new Error('远端资产回读核对失败 ' + expected.uploadName + '：' + last)
}

export async function runUpload(flags = {}) {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const version = pkg.version
  const tag = flags.tag ?? 'v' + version
  const repo = flags.repo ?? process.env.GITHUB_REPOSITORY ?? 'junagent/xiom'
  const api = (process.env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/u, '')
  const uploads = process.env.GITHUB_UPLOADS_URL ?? (api === 'https://api.github.com' ? 'https://uploads.github.com' : api)
  const { token, source } = resolveToken(flags['token-file'])
  say('[release] repo=' + repo + ' tag=' + tag + ' token=' + source)
  const relRes = await ghFetch(token, 'GET', api + '/repos/' + repo + '/releases/tags/' + encodeURIComponent(tag))
  must(relRes.status === 200 && relRes.data && relRes.data.id, '读取 Release 失败：HTTP ' + relRes.status + ' ' + JSON.stringify(relRes.data).slice(0, 300))
  const release = relRes.data
  const assets = collectAssets(version)
  say('[release] release id=' + release.id + ' ' + (release.html_url ?? ''))
  const done = []
  for (const asset of assets) {
    const buf = readFileSync(asset.diskPath)
    const expected = { uploadName: asset.uploadName, sha256: sha256(buf), size: buf.length }
    const existing = (release.assets ?? []).find((a) => a.name === asset.uploadName)
    let assetId = existing?.id ?? null
    let action = 'skip'
    if (existing && existing.state === 'uploaded' && existing.size === expected.size && existing.digest === 'sha256:' + expected.sha256) {
      say('[release] ' + asset.uploadName + ' 远端已一致，跳过上传')
    } else {
      if (existing) {
        must(flags.replace === true, '远端已存在 ' + asset.uploadName + ' 但大小或摘要不一致；确认替换请加 --replace（当前 id=' + existing.id + ' digest=' + existing.digest + ' size=' + existing.size + '）')
        say('[release] 删除旧资产 ' + asset.uploadName + ' id=' + existing.id + ' digest=' + existing.digest)
        const del = await ghFetch(token, 'DELETE', api + '/repos/' + repo + '/releases/assets/' + existing.id)
        must(del.status === 204, '删除旧资产失败：HTTP ' + del.status + ' ' + JSON.stringify(del.data).slice(0, 200))
        assetId = null
      }
      say('[release] 上传 ' + asset.uploadName + ' bytes=' + expected.size + ' sha256=' + expected.sha256)
      const url = uploads + '/repos/' + repo + '/releases/' + release.id + '/assets?name=' + encodeURIComponent(asset.uploadName)
      const up = await ghFetch(token, 'POST', url, {
        body: buf,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(expected.size) },
      })
      must(up.status === 201 && up.data && up.data.id, '上传 ' + asset.uploadName + ' 失败：HTTP ' + up.status + ' ' + JSON.stringify(up.data).slice(0, 300))
      assetId = up.data.id
      action = 'upload'
    }
    const remote = await verifyRemoteAsset(token, api, repo, assetId, expected)
    say('[release] ' + action + ' 核验通过 ' + asset.uploadName + ' id=' + remote.id + ' bytes=' + remote.size + ' digest=' + remote.digest)
    done.push({ name: asset.uploadName, id: remote.id, size: remote.size, digest: remote.digest, action })
  }
  const after = await ghFetch(token, 'GET', api + '/repos/' + repo + '/releases/' + release.id)
  must(after.status === 200 && Array.isArray(after.data?.assets), '回读 Release 失败：HTTP ' + after.status)
  for (const d of done) {
    const matches = after.data.assets.filter((a) => a.name === d.name)
    must(matches.length === 1 && matches[0].id === d.id && matches[0].digest === d.digest && matches[0].size === d.size && matches[0].state === 'uploaded', 'Release 终态核对失败：' + d.name)
  }
  say('[release] PASS uploaded/verified=' + done.length + ' assets=' + after.data.assets.map((a) => a.name).join(', '))
  return { release: after.data, assets: done }
}

function usage() {
  say('用法：')
  say('  node scripts/release-gate.mjs               校验门禁（先 npm run dist && npm run dist:portable && npm run checksums）')
  say('  node scripts/release-gate.mjs upload [--tag v1.5.0] [--repo owner/name] [--replace] [--token-file path]')
}

function parseFlags(args) {
  const out = {}
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    if (a === '--replace') out.replace = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (a === '--tag' || a === '--repo' || a === '--token-file') {
      must(i + 1 < args.length, a + ' 缺少参数值')
      out[a.slice(2)] = args[i + 1]
      i += 1
    } else throw new Error('未知参数：' + a)
  }
  return out
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv[0] === 'upload') {
    const flags = parseFlags(argv.slice(1))
    if (flags.help) { usage(); return }
    await runUpload(flags)
    return
  }
  if (argv.length === 0) { runGate(); return }
  if (argv[0] === 'gate' && argv.length === 1) { runGate(); return }
  if (argv[0] === '--help' || argv[0] === '-h') { usage(); return }
  usage()
  process.exitCode = 2
}

const invoked = process.argv[1] ? resolve(process.argv[1]).toLowerCase() : ''
if (invoked === fileURLToPath(import.meta.url).toLowerCase()) {
  main().catch((error) => {
    process.stderr.write('[release-gate] FAIL: ' + (error?.message ?? String(error)) + '\n')
    process.exit(1)
  })
}
