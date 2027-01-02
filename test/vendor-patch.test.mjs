/**
 * 随仓库携带的 dsh-xdpool 补丁（patches/ + scripts/apply-patches.mjs）：
 *  1) 解析并应用一个最小 unified diff；重复应用是幂等的（第二次报告 already）；
 *  2) 上下文对不上时抛出明确错误，而不是悄悄写坏文件；
 *  3) 仓库里的真实补丁能被解析：只动 dsh-xdpool 的三个文件，并删掉两张社区二维码；
 *  4) 元数据里的版本必须与 package.json 声明的 dsh-xdpool 版本一致，防止升依赖忘了重做补丁。
 * 不碰 node_modules，不联网。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parsePatch, applyFilePatch } from '../scripts/apply-patches.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

const SAMPLE = [
  'diff --git a/lib/x.js b/lib/x.js',
  '--- a/lib/x.js',
  '+++ b/lib/x.js',
  '@@ -1,4 +1,4 @@',
  ' const a = 1',
  '-const b = 2',
  '+const b = 3',
  ' const c = 3',
  ' const d = 4',
  '',
].join('\n')

test('解析 unified diff 并按块替换', () => {
  const files = parsePatch(SAMPLE)
  assert.equal(files.length, 1)
  assert.equal(files[0].file, 'lib/x.js')
  assert.equal(files[0].hunks.length, 1)
  const original = 'const a = 1\nconst b = 2\nconst c = 3\nconst d = 4\n'
  const first = applyFilePatch(original, files[0])
  assert.equal(first.text, 'const a = 1\nconst b = 3\nconst c = 3\nconst d = 4\n')
  assert.equal(first.applied, 1)
  assert.equal(first.already, 0)
  /* 幂等：再打一次时原块已不在、新块在，报告 already 而不是报错或二次改写。 */
  const second = applyFilePatch(first.text, files[0])
  assert.equal(second.text, first.text)
  assert.equal(second.applied, 0)
  assert.equal(second.already, 1)
})

test('上下文对不上时明确失败（不猜、不模糊匹配）', () => {
  const files = parsePatch(SAMPLE)
  assert.throws(() => applyFilePatch('const a = 1\nconst b = 9\nconst c = 3\nconst d = 4\n', files[0]), /does not apply to lib\/x\.js/)
})

test('真实补丁：只动 dsh-xdpool 的三个文件，删两张社区二维码，且版本与依赖声明一致', () => {
  const dir = join(ROOT, 'patches')
  const metas = readdirSync(dir).filter((f) => f.endsWith('.json'))
  assert.equal(metas.length, 1)
  const meta = JSON.parse(readFileSync(join(dir, metas[0]), 'utf8'))
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(meta.package, 'dsh-xdpool')
  assert.equal(String(pkg.dependencies[meta.package]).replace(/^[^\d]*/, ''), meta.version, 'dependency pin and patch version must match')
  assert.deepEqual([...meta.delete].sort(), ['assets/community-qr-qq.jpg', 'assets/community-qr-wechat.jpg'])

  const files = parsePatch(readFileSync(join(dir, meta.patch), 'utf8'))
  assert.deepEqual(files.map((f) => f.file).sort(), ['lib/client.js', 'lib/index.js', 'vendor/channel-pack/pack.js'])
  for (const f of files) assert.ok(f.hunks.length > 0, f.file + ' should carry hunks')
  /* 补丁的每一位都必须有去向：没有写进 package.json 的 postinstall，就不会在 npm install 时打上。 */
  assert.equal(pkg.scripts.postinstall, 'node scripts/apply-patches.mjs')
})
