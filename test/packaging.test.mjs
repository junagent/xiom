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
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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
