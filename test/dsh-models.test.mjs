/**
 * DSH 回写监测（dsh-models.mjs 的 readTable / driftOf）与写入路径的契约测试。
 *
 * 盯的是一件事：XIOM 只拥有 profile 里 xiom provider 的 models 段，而整份文件归 DSH 所有。
 * DSH 保存设置时可能把它的旧副本整份换回来，我们的模型表和思考挡位会一起消失，文件却照样能解析。
 * 这里验证「磁盘上的表现在是什么」的判定，以及写回只动那一段、其余字节原样保留。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { driftOf, modelIdsOf, readTable, renderModels, spliceModels, syncProfile } from '../dsh-models.mjs'

const temp = () => mkdtempSync(join(tmpdir(), 'xiom-dsh-'))

const PROFILE = [
  '# DeepSeek Harness profile',
  '- type: llm-pi-ai',
  '  config:',
  '    providers:',
  '      panel:',
  '        baseURL: http://127.0.0.1:51903/v1',
  '        models:',
  '          - id: "panel:one"',
  '            name: "面板一号"',
  '      xiom:',
  '        baseURL: http://127.0.0.1:8326/v1',
  '        models:',
  '          - id: "buddy:hy4flash-free"',
  '            name: "Hy4 Flash"',
  '            reasoningEfforts:',
  '              off: null',
  '              low: low',
  '          - id: "trae:deepseek-v4.1-flash"',
  '            name: "v4.1 Flash"',
  '      zzz:',
  '        models: []',
  '',
].join('\n')

const MODELS = [
  { id: 'buddy:hy4flash-free', name: 'Hy4 Flash', contextWindow: 1000000, maxTokens: 64000, input: ['text'], efforts: ['low', 'high'] },
  { id: 'trae:deepseek-v4.1-flash', name: 'v4.1 Flash', contextWindow: 1000000, maxTokens: 64000, input: ['text'], efforts: ['low'] },
]

test('读回磁盘：id 列表与思考挡位条数', () => {
  const table = readTable(PROFILE)
  assert.deepEqual(table.ids, ['buddy:hy4flash-free', 'trae:deepseek-v4.1-flash'])
  assert.equal(table.rungs, 1)
  assert.deepEqual(modelIdsOf(PROFILE), table.ids)
  assert.equal(modelIdsOf('# 没有 xiom 段\n'), null, '找不到 provider 是 null，不是空表')
})

test('判定：一致 / 被 DSH 覆盖 / 变多 / 被手工改 / 段没了', () => {
  const written = ['a', 'b', 'c']
  assert.equal(driftOf(['a', 'b', 'c'], written, 3, 3), 'same')
  assert.equal(driftOf(['a', 'b', 'c'], written, 0, 3), 'reverted', '同 id 但挡位全丢 = 被旧副本覆盖')
  assert.equal(driftOf(['a', 'b'], written, 0, 3), 'reverted', '更短且挡位全丢 = 旧副本')
  assert.equal(driftOf(['a', 'b'], written, 2, 2), 'edited', '少了几个但挡位还在 = 手工删的，不敢动')
  assert.equal(driftOf(['a', 'b', 'c', 'd'], written, 4, 3), 'grown', '只增不减 = 别人加的，不覆盖')
  assert.equal(driftOf(['a', 'b', 'c', 'd'], written, 0, 3), 'grown', '加了模型但没挡位 = 手工加的，也不覆盖')
  assert.equal(driftOf(['x', 'y'], written, 2, 3), 'edited', '换成别的模型 = 手工编辑，不覆盖')
  assert.equal(driftOf(['zzz:x'], written, 0, 3), 'edited', '整表换成一个陌生 id = 手工编辑，不覆盖')
  assert.equal(driftOf(null, written, 0, 0), 'missing')
  assert.equal(driftOf(['a'], [], 0, 0), 'unknown', '没有写入记录时不猜')
})

test('写回只替换 xiom 的 models 段，其余字节（含其它 provider 与注释）原样保留', async () => {
  const dir = temp()
  const file = join(dir, 'cordis.patch.yml')
  writeFileSync(file, PROFILE)
  try {
    const result = await syncProfile({ profilePath: file, models: MODELS })
    assert.equal(result.ok, true)
    assert.equal(result.count, 2)
    assert.equal(result.verified, true)
    const text = readFileSync(file, 'utf8')
    const after = readTable(text)
    assert.deepEqual(after.ids, MODELS.map((model) => model.id))
    assert.equal(after.rungs, 2, '两个模型都写了 reasoningEfforts')
    assert.ok(text.includes('# DeepSeek Harness profile'), '注释还在')
    assert.ok(text.includes('panel:one'), '另一个 provider 没被动')
    assert.ok(!text.includes('"Hy4 Flash"\n            reasoningEfforts:\n              off: null\n              low: low'), '旧条目已被替换')
    const backup = readFileSync(file + '.bak-xiom-models', 'utf8')
    assert.equal(backup, PROFILE, '备份是写之前的原文')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('写入幂等：同样的模型连写两次，字节完全一致', async () => {
  const dir = temp()
  const file = join(dir, 'cordis.patch.yml')
  writeFileSync(file, PROFILE)
  try {
    await syncProfile({ profilePath: file, models: MODELS })
    const first = readFileSync(file, 'utf8')
    await syncProfile({ profilePath: file, models: MODELS })
    assert.equal(readFileSync(file, 'utf8'), first)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('渲染：id 一律带引号，挡位表带 off: null', () => {
  const lines = renderModels(MODELS).join('\n')
  assert.ok(lines.includes('- id: "buddy:hy4flash-free"'))
  assert.ok(lines.includes('reasoningEfforts:'))
  assert.ok(lines.includes('off: null'))
  assert.ok(!lines.includes('undefined'))
})

test('models 后面的同级字段不会被同步删掉', async () => {
  const dir = temp()
  const file = join(dir, 'cordis.patch.yml')
  const profile = [
    '- type: llm-pi-ai',
    '  config:',
    '    providers:',
    '      xiom:',
    '        baseURL: http://127.0.0.1:8326/v1',
    '        models:',
    '          - id: "old:model"',
    '            name: "old"',
    '        headers:',
    '          X-Keep: yes',
    '        apiKeyEnv: KEEP_ME',
    '',
  ].join('\n')
  writeFileSync(file, profile)
  try {
    await syncProfile({ profilePath: file, models: MODELS })
    const text = readFileSync(file, 'utf8')
    assert.ok(text.includes('        headers:\n          X-Keep: yes\n'), 'headers 留在原处')
    assert.ok(text.includes('        apiKeyEnv: KEEP_ME'), 'models 之后的 apiKeyEnv 留在原处')
    assert.deepEqual(modelIdsOf(text), MODELS.map((model) => model.id))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('空模型表写成 [] 而不是 YAML null', async () => {
  assert.deepEqual(renderModels([]), ['        models: []'])
  const dir = temp()
  const file = join(dir, 'cordis.patch.yml')
  writeFileSync(file, PROFILE)
  try {
    await syncProfile({ profilePath: file, models: [] })
    const text = readFileSync(file, 'utf8')
    assert.ok(text.includes('        models: []'), '空列表要能解析成数组')
    assert.deepEqual(modelIdsOf(text), [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
