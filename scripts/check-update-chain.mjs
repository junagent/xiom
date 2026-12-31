#!/usr/bin/env node
/**
 * 本机更新链路校验：用临时 HTTP 服务托管 release/latest.yml 与 Setup 安装包，
 * 走一遍「拉取更新元数据 → 解析 YAML → 相对路径解析出下载地址 → 下载 → SHA-512 校验」。
 *
 * 用法：node scripts/check-update-chain.mjs [--release-dir <dir>]
 *
 * 实测边界：这里验证的是更新元数据与下载校验链路，不执行静默覆盖安装。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { parseLatest, parseSums } from './release-gate.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const releaseDir = argv.includes('--release-dir') ? resolve(argv[argv.indexOf('--release-dir') + 1]) : join(ROOT, 'release')
const say = (text) => process.stdout.write('[update-chain] ' + text + '\n')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

function fail(message) { throw new Error(message) }

async function fetchAndVerify(url, expected) {
  const res = await fetch(url, { signal: AbortSignal.timeout(180000) })
  if (res.status !== 200) return { ok: false, reason: 'HTTP ' + res.status, bytes: 0 }
  const sha512 = createHash('sha512')
  const sha256 = createHash('sha256')
  let bytes = 0
  for await (const chunk of res.body) {
    sha512.update(chunk)
    sha256.update(chunk)
    bytes += chunk.length
  }
  const b64 = sha512.digest('base64')
  const hex = sha256.digest('hex')
  const reasons = []
  if (bytes !== expected.size) reasons.push('size ' + bytes + ' ≠ ' + expected.size)
  if (b64 !== expected.sha512) reasons.push('sha512 不匹配')
  if (expected.sha256 !== undefined && hex !== expected.sha256) reasons.push('sha256 不匹配')
  return { ok: reasons.length === 0, reason: reasons.join('；') || null, bytes, sha512Base64: b64, sha256: hex }
}

async function main() {
  const ymlPath = join(releaseDir, 'latest.yml')
  const sumsPath = join(releaseDir, 'SHA256SUMS.txt')
  for (const file of [ymlPath, sumsPath]) if (!existsSync(file)) fail('缺少产物：' + file)
  const rawYml = readFileSync(ymlPath, 'utf8')
  const flat = parseLatest(rawYml)

  // 1) 用真正的 YAML 解析器读 latest.yml，并与 release-gate 的逐字段解析结果交叉核对。
  const meta = yaml.load(rawYml)
  assert.ok(meta !== null && typeof meta === 'object', 'latest.yml 不是 YAML 映射')
  assert.ok(Array.isArray(meta.files) && meta.files.length >= 1, 'latest.yml 缺少 files 列表')
  const file = meta.files[0]
  assert.equal(meta.version, pkg.version, 'latest.yml version 与 package.json 不一致')
  assert.equal(meta.version, flat.version)
  assert.equal(meta.path, file.url, 'latest.yml 顶层 path 与 files[0].url 不一致')
  assert.equal(meta.path, flat.path)
  assert.equal(meta.sha512, file.sha512, 'latest.yml 顶层 sha512 与 files[0].sha512 不一致')
  assert.equal(meta.sha512, flat.fileSha512)
  assert.equal(meta.sha512, flat.topSha512)
  assert.equal(file.size, flat.size)
  assert.match(file.url, /^XIOM-Setup-\d+\.\d+\.\d+\.exe$/u, 'files[0].url 文件名异常：' + file.url)
  assert.ok(!file.url.includes('/') && !file.url.includes('\\') && !file.url.includes('..'), 'files[0].url 含路径成分，拒绝托管')
  assert.ok(Number.isFinite(Date.parse(meta.releaseDate ?? '')), 'releaseDate 不是可解析的时间')

  // electron-builder 的 latest.yml 用连字符文件名，GitHub Release 上的 Setup 资产同名；本地磁盘文件带空格。
  const diskPath = join(releaseDir, file.url.replace(/-/gu, ' '))
  if (!existsSync(diskPath)) fail('找不到托管用的安装包：' + diskPath)
  const diskStat = statSync(diskPath)
  assert.equal(diskStat.size, file.size, '磁盘安装包大小 ' + diskStat.size + ' 与 latest.yml size ' + file.size + ' 不一致')
  const sums = parseSums(readFileSync(sumsPath, 'utf8'))
  const diskName = diskPath.slice(releaseDir.length + 1)
  const sumEntry = sums.find((e) => e.name === diskName)
  if (!sumEntry) fail('SHA256SUMS.txt 里没有 ' + diskName)
  say('metadata: version=' + meta.version + ' path=' + meta.path + ' size=' + file.size + ' releaseDate=' + meta.releaseDate)
  say('disk: ' + diskName + ' bytes=' + diskStat.size + ' sha256=' + sumEntry.sha256)

  const hits = { metadata: 0, download: 0 }
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    let route = null
    if (pathname === '/feed/latest.yml') route = { kind: 'yml' }
    else if (pathname === '/feed/' + encodeURIComponent(file.url)) route = { kind: 'file', tamper: false }
    else if (pathname === '/corrupt/' + encodeURIComponent(file.url)) route = { kind: 'file', tamper: true }
    if (route === null) { res.writeHead(404); res.end('not found'); return }
    if (route.kind === 'yml') {
      hits.metadata += 1
      res.writeHead(200, { 'content-type': 'text/yaml; charset=utf-8', 'content-length': Buffer.byteLength(rawYml) })
      res.end(rawYml)
      return
    }
    hits.download += 1
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': diskStat.size })
    const source = createReadStream(diskPath)
    if (!route.tamper) { pipeline(source, res).catch(() => res.destroy()); return }
    // 篡改第一个字节，模拟传输损坏或被替换的安装包；长度保持不变，只能靠 SHA-512 发现。
    let first = true
    const flip = new Transform({
      transform(chunk, _encoding, callback) {
        if (first && chunk.length > 0) { const copy = Buffer.from(chunk); copy[0] ^= 0xff; first = false; callback(null, copy); return }
        callback(null, chunk)
      },
    })
    pipeline(source, flip, res).catch(() => res.destroy())
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const port = server.address().port
  const base = 'http://127.0.0.1:' + port
  try {
    // 2) 从 HTTP 拉 latest.yml，用响应里的相对路径解析下载地址。
    const feedUrl = base + '/feed/latest.yml'
    const feedRes = await fetch(feedUrl, { signal: AbortSignal.timeout(15000) })
    assert.equal(feedRes.status, 200)
    const downloadedYml = await feedRes.text()
    assert.equal(downloadedYml, rawYml, 'HTTP 返回的 latest.yml 与磁盘不一致')
    const feed = yaml.load(downloadedYml)
    const entry = feed.files[0]
    const downloadUrl = new URL(entry.url, feedUrl)
    assert.equal(downloadUrl.origin, base)
    assert.equal(downloadUrl.pathname, '/feed/' + entry.url, '相对路径拼接结果异常：' + downloadUrl.pathname)
    say('feed: ' + feedUrl + ' → files[0].url=' + entry.url + ' → 下载地址 ' + downloadUrl.href)

    // 3) 下载并校验：大小、SHA-512（base64，与 latest.yml 对比）、SHA-256（与 SHA256SUMS.txt 对比）。
    const good = await fetchAndVerify(downloadUrl.href, { size: entry.size, sha512: entry.sha512, sha256: sumEntry.sha256 })
    if (!good.ok) fail('正常安装包下载校验失败：' + good.reason)
    assert.equal(good.bytes, diskStat.size)
    say('download: HTTP 200 bytes=' + good.bytes + ' sha512(base64)=' + good.sha512Base64)
    say('verify: sha512 与 latest.yml files[0].sha512 / 顶层 sha512 一致；sha256 与 SHA256SUMS.txt 一致')

    // 4) 反向用例：把安装包首个字节翻转后，同一校验必须报错，证明校验链路不是摆设。
    const corruptUrl = base + '/corrupt/' + encodeURIComponent(entry.url)
    const bad = await fetchAndVerify(corruptUrl, { size: entry.size, sha512: entry.sha512, sha256: sumEntry.sha256 })
    assert.equal(bad.ok, false, '篡改后的安装包未被校验发现')
    assert.equal(bad.bytes, entry.size, '篡改响应长度应与原包一致（只变内容）')
    assert.ok(bad.reason !== null && bad.reason.includes('sha512') && bad.reason.includes('sha256'), '篡改检测原因不完整：' + bad.reason)
    say('tamper-check: 首字节翻转后校验拒绝（' + bad.reason + '），长度仍为 ' + bad.bytes)
  } finally {
    await new Promise((done) => server.close(done))
  }
  assert.equal(hits.metadata, 1, 'latest.yml 应被请求 1 次')
  assert.equal(hits.download, 2, '安装包应被下载 2 次（正常 + 篡改对照）')
  say('server: 临时 HTTP 服务已关闭（metadata 请求 ' + hits.metadata + ' 次，download 请求 ' + hits.download + ' 次）')
  say('boundary: 实测范围 = 更新元数据解析 + 相对下载路径拼接 + 下载完整性校验（含篡改拒绝）。')
  say('boundary: 未实测静默覆盖安装——本仓库主进程没有接入 electron-updater 自动安装器，本次不假设升级替换通过。')
}

main().then(() => { process.exitCode = 0 }, (error) => {
  process.stderr.write('[update-chain] FAIL: ' + (error?.stack ?? error?.message ?? String(error)) + '\n')
  process.exitCode = 1
})
