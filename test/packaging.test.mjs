/**
 * 打包清单覆盖测试。
 *
 * electron-builder 只把 `build.files` 里列出的文件放进 app.asar。漏掉一个被 import 的
 * 本地模块，开发模式（直接跑源码）完全正常，装好的 exe 却会在启动时抛出
 * ERR_MODULE_NOT_FOUND —— 1.4.0 的安装包就是这样坏掉的（漏了 channel-health.mjs）。
 * 这里从 main.mjs 出发走一遍本地 import 图，与清单逐个比对，以后再加模块忘了登记会当场失败。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { componentPackagePaths, normalizeAsarPath } from '../scripts/make-notices.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const listed = new Set((pkg.build?.files ?? []).filter((f) => f.endsWith('.mjs')))

function localImportsOf(file) {
  const src = readFileSync(join(ROOT, file), 'utf8')
  const out = []
  for (const m of src.matchAll(/from\s+'(\.\/[^']+)'/gu)) {
    const target = resolve(ROOT, dirname(file), m[1])
    if (existsSync(target)) out.push(m[1].replace(/^\.\//u, ''))
  }
  return out
}

test('build.files 覆盖 main.mjs 可达的每一个本地模块', () => {
  const seen = new Set()
  const queue = ['main.mjs']
  while (queue.length > 0) {
    const file = queue.pop()
    if (seen.has(file)) continue
    seen.add(file)
    queue.push(...localImportsOf(file))
  }
  const missing = [...seen].filter((f) => !listed.has(f)).sort()
  assert.deepEqual(missing, [], '这些模块会被 import，却没进安装包：' + missing.join(', '))
})

test('main.mjs 与所有被 import 的模块都在仓库里', () => {
  assert.equal(existsSync(join(ROOT, 'main.mjs')), true)
  for (const file of listed) assert.equal(existsSync(join(ROOT, file)), true, file + ' 在清单里，但文件不存在')
})

test('SHA256SUMS.txt 保留含空格的 artifact 文件名且可由 sha256sum/shasum/Node crypto 校验', () => {
  const dir = mkdtempSync(join(ROOT, '.test-checksums-'))
  try {
    const artifact = 'XIOM Setup 9.9.9.exe'
    writeFileSync(join(dir, artifact), 'artifact with spaces\n')
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'checksums.mjs'), '--version', '9.9.9', '--dir', dir], { stdio: 'pipe' })
    const sums = readFileSync(join(dir, 'SHA256SUMS.txt'), 'utf8')
    assert.match(sums, new RegExp('  ' + artifact.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '$', 'mu'))
    /* Windows 默认没有 shasum（Perl），很多环境也没有 sha256sum：有哪个用哪个验，
       两个都没有时用 Node 原生 crypto 逐行复核同一份清单，断言强度不变。 */
    const verifiers = [
      ['sha256sum', ['-c', 'SHA256SUMS.txt']],
      ['shasum', ['-a', '256', '-c', 'SHA256SUMS.txt']],
    ]
    let checked = 0
    for (const [cmd, args] of verifiers) {
      let output
      try {
        output = execFileSync(cmd, args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' })
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw error
      }
      assert.match(output, /OK/u)
      checked += 1
    }
    if (checked === 0) {
      let verified = 0
      for (const line of sums.split(/\r?\n/u)) {
        if (line === '' || line.startsWith('#')) continue
        const m = /^([0-9a-f]{64})  (.+)$/u.exec(line)
        assert.ok(m, 'SHA256SUMS.txt 行格式非法：' + line)
        const actual = createHash('sha256').update(readFileSync(join(dir, m[2]))).digest('hex')
        assert.equal(actual, m[1], 'SHA-256 不一致：' + m[2])
        verified += 1
      }
      assert.equal(verified, 1)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('声明脚本识别 POSIX/Windows asar 路径并拒绝空组件清单', () => {
  assert.equal(normalizeAsarPath('\\node_modules\\left-pad\\package.json'), 'node_modules/left-pad/package.json')
  assert.deepEqual(componentPackagePaths([
    '\\node_modules\\left-pad\\package.json',
    'node_modules/@scope/pkg/package.json',
  ]), ['@scope/pkg', 'left-pad'])
  assert.throws(
    () => componentPackagePaths(['node_modules\\left-pad\\index.js']),
    /node_modules but no component package\.json/u,
  )
})
