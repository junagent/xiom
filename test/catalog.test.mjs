/**
 * 模型目录（catalog.mjs）稳定性：磁盘上的旧数据/手改数据不能把计数器变成字符串拼接，
 * 上游错误里的换行不能穿进界面，坏文件（数组）不能当成模型表，写盘失败不抛异常。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCatalog } from '../catalog.mjs'

const temp = () => mkdtempSync(join(tmpdir(), 'xiom-catalog-'))

test('目录：磁盘上的字符串计数被当数字用，不会拼成 51', () => {
  const dir = temp()
  const file = join(dir, 'catalog.json')
  writeFileSync(file, JSON.stringify({
    version: 1,
    models: { 'buddy:m1': { id: 'buddy:m1', okCount: '5', failCount: '2', coolingUntil: '0', ttfbMs: '800', favorite: 'yes' } },
  }))
  const catalog = createCatalog({ file, log: () => {} })
  const entry = catalog.note({ model: 'buddy:m1', ok: true, ms: 400 })
  assert.equal(entry.okCount, 6, 'string "5" plus one is 6, not "51"')
  assert.equal(entry.failCount, 2)
  assert.equal(entry.coolingUntil, 0)
  assert.equal(entry.favorite, false, 'only a real true counts as favourite')
  assert.equal(catalog.healthOf('buddy:m1', Date.now()).state, 'ok')
  catalog.close()
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(stored.models['buddy:m1'].okCount, 6)
  rmSync(dir, { recursive: true, force: true })
})

test('目录：上游错误里的换行/控制字符被摊平', () => {
  const dir = temp()
  const catalog = createCatalog({ file: join(dir, 'catalog.json'), log: () => {} })
  const entry = catalog.note({ model: 'trae:m2', ok: false, error: 'HTTP 500\n[xiom] 伪装日志\u0007' })
  assert.equal(entry.lastError, 'HTTP 500 [xiom] 伪装日志')
  assert.ok(!/[\u0000-\u001F]/.test(entry.lastError))
  const probe = catalog.probeResult({ model: 'trae:m2', ok: false, error: 'line1\r\nline2' })
  assert.equal(probe.lastProbeNote, 'line1 line2')
  catalog.close()
  rmSync(dir, { recursive: true, force: true })
})

test('目录：models 是数组的坏文件不被当成模型表', () => {
  const dir = temp()
  const file = join(dir, 'catalog.json')
  writeFileSync(file, JSON.stringify({ version: 1, models: ['a', 'b'] }))
  const catalog = createCatalog({ file, log: () => {} })
  assert.deepEqual(catalog.list(), [], 'an array is not a model table')
  const entry = catalog.note({ model: 'buddy:m1', ok: true, ms: 100 })
  assert.equal(entry.id, 'buddy:m1')
  assert.equal(catalog.summary().tracked, 1)
  catalog.close()
  rmSync(dir, { recursive: true, force: true })
})

test('目录：坏条目被补齐成完整模型行', () => {
  const dir = temp()
  const file = join(dir, 'catalog.json')
  writeFileSync(file, JSON.stringify({ version: 1, models: { 'buddy:bad': null } }))
  const catalog = createCatalog({ file, log: () => {} })
  const entry = catalog.note({ model: 'buddy:bad', ok: true, ms: 50 })
  assert.equal(entry.channel, 'buddy')
  assert.equal(entry.ttfbMs, 50)
  assert.equal(entry.supportsTools, null)
  assert.equal(entry.favorite, false)
  catalog.close()
  rmSync(dir, { recursive: true, force: true })
})
