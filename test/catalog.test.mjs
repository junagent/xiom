/**
 * 模型目录（catalog.mjs）稳定性：磁盘上的旧数据/手改数据不能把计数器变成字符串拼接，
 * 上游错误里的换行不能穿进界面，坏文件（数组）不能当成模型表，写盘失败不抛异常。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCatalog, withChannelState } from '../catalog.mjs'

const temp = () => mkdtempSync(join(tmpdir(), 'xiom-catalog-'))

test('目录：被截断成乱码的模型 id（U+FFFD）读取时就丢掉，不再回到面板', () => {
  const dir = temp()
  const file = join(dir, 'catalog.json')
  writeFileSync(file, JSON.stringify({
    version: 1,
    models: {
      'combo:\uFFFD\uFFFD': { id: 'combo:\uFFFD\uFFFD', channel: 'combo' },
      'buddy:m1': { id: 'buddy:m1' },
    },
  }))
  const catalog = createCatalog({ file, log: () => {} })
  assert.deepEqual(catalog.list().map((row) => row.id), ['buddy:m1'])
  catalog.close()
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal('combo:\uFFFD\uFFFD' in stored.models, false, '乱码行落盘前就没了')
  rmSync(dir, { recursive: true, force: true })
})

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

test('目录行标注渠道是否还在：登出的渠道不再当可用，直连上游的模型不受影响', () => {
  const rows = [
    { id: 'trae:m1', channel: 'trae' },
    { id: 'qodercn:m2', channel: 'qodercn' },
    { id: 'local/mock-small', channel: '' },
    { id: 'combo:主力', channel: 'combo' },
  ]
  const tagged = withChannelState(rows, { live: new Set(['trae', 'buddy']), roster: new Set(['trae', 'qodercn', 'buddy']) })
  assert.equal(tagged.find((row) => row.id === 'trae:m1').loggedOut, false, '有账号的渠道照旧可用')
  assert.equal(tagged.find((row) => row.id === 'qodercn:m2').loggedOut, true, '在通道名单里但没有账号 = 已登出')
  assert.equal(tagged.find((row) => row.id === 'qodercn:m2').channelLive, false)
  assert.equal(tagged.find((row) => row.id === 'local/mock-small').loggedOut, false, '直连上游的别名/模型不是池子渠道')
  assert.equal(tagged.find((row) => row.id === 'combo:主力').loggedOut, false, '名单之外的聚合前缀也不动')
  /* 没有名单（池子刚启动、还没读到）时不敢下判断，一律当可用。 */
  const blind = withChannelState(rows, { live: new Set(['trae']), roster: new Set() })
  assert.equal(blind.some((row) => row.loggedOut === true), false)
})

test('目录清理：没有账号的渠道整批删掉并落盘，直连上游与其它渠道不动', () => {
  const dir = temp()
  const file = join(dir, 'catalog.json')
  writeFileSync(file, JSON.stringify({
    version: 1,
    models: {
      'qodercn:a': { id: 'qodercn:a', channel: 'qodercn' },
      'qodercn:b': { id: 'qodercn:b', channel: 'qodercn' },
      'trae:c': { id: 'trae:c', channel: 'trae' },
      'local/mock-small': { id: 'local/mock-small', channel: '' },
    },
  }))
  const catalog = createCatalog({ file, log: () => {} })
  const removed = catalog.pruneChannels(new Set(['qodercn']))
  assert.deepEqual(removed.sort(), ['qodercn:a', 'qodercn:b'])
  assert.equal(catalog.get('qodercn:a'), null)
  assert.ok(catalog.get('trae:c') !== null, '还有账号的渠道不能被删')
  assert.ok(catalog.get('local/mock-small') !== null, '直连上游的别名/模型不受影响')
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal('qodercn:a' in stored.models, false, '删掉要落盘')
  assert.equal(catalog.pruneChannels(new Set()).length, 0, '空集合什么都不删')
  catalog.close()
  rmSync(dir, { recursive: true, force: true })
})

test('目录：池子里有、目录里没有的模型能补回空白行，已测量过的行原样不动', () => {
  const dir = temp()
  const file = join(dir, 'catalog.json')
  writeFileSync(file, JSON.stringify({
    version: 1,
    models: { 'loomy:old': { id: 'loomy:old', channel: 'loomy', okCount: 7, ttfbMs: 900 } },
  }))
  const catalog = createCatalog({ file, log: () => {} })
  const added = catalog.adopt(['loomy:deepseek-v4.1-flash-1214', 'loomy:old', '', 'combo:\uFFFD'])
  assert.deepEqual(added, ['loomy:deepseek-v4.1-flash-1214'])
  assert.equal(catalog.get('loomy:deepseek-v4.1-flash-1214').channel, 'loomy')
  const kept = catalog.get('loomy:old')
  assert.equal(kept.okCount, 7, '已有行不能被重建成 0')
  assert.equal(kept.ttfbMs, 900)
  assert.deepEqual(catalog.adopt(['loomy:deepseek-v4.1-flash-1214']), [], '重复调用不重复加')
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.ok('loomy:deepseek-v4.1-flash-1214' in stored.models, '补回的行要落盘')
  catalog.close()
  rmSync(dir, { recursive: true, force: true })
})

test('identity sidecar：raw ID 不变；未知路由独立，只有人工确认才共享 canonical group', () => {
  const dir = temp()
  const file = join(dir, 'catalog.json')
  const catalog = createCatalog({ file, log: () => {} })
  const ids = ['provider-a:same-model', 'provider-b:same-model']
  catalog.adopt(ids)
  const before = catalog.list()
  assert.deepEqual(before.map((row) => row.id).sort(), ids)
  assert.equal(before[0].canonicalId, null)
  assert.notEqual(before[0].routeGroupId, before[1].routeGroupId, '同名 raw ID 跨 provider 不自动合并')
  catalog.setIdentity(ids[0], 'vendor/model-v1')
  catalog.setIdentity(ids[1], 'vendor/model-v1')
  const linked = catalog.list()
  assert.equal(linked[0].routeGroupId, linked[1].routeGroupId)
  assert.equal(linked[0].canonicalEvidence.level, 'manual_confirmation')
  assert.deepEqual(linked.map((row) => row.id).sort(), ids, '公开旧模型 ID 仍保持原样')
  catalog.close()
  const reloaded = createCatalog({ file, log: () => {} })
  assert.deepEqual(reloaded.list().map((row) => row.id).sort(), ids)
  assert.equal(reloaded.get(ids[0]).canonicalId, 'vendor/model-v1')
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(stored.version, 2)
  assert.deepEqual(Object.keys(stored.models).sort(), ids, 'identity metadata 只放在旁路，不改 model keys')
  assert.deepEqual(Object.keys(stored.identities).sort(), ids)
  reloaded.close()
  rmSync(dir, { recursive: true, force: true })
})

test('identity sidecar：无对应 raw model 行的孤立身份加载时丢弃', () => {
  const dir = temp()
  const file = join(dir, 'catalog.json')
  writeFileSync(file, JSON.stringify({ version: 2,
    models: { 'provider-a:known': { id: 'provider-a:known' } },
    identities: {
      'provider-a:known': { canonicalId: 'vendor/known', source: 'user_confirmed', level: 'manual_confirmation', verifiedAt: Date.now() },
      'provider-a:orphan': { canonicalId: 'vendor/possibly-stale', source: 'user_confirmed', level: 'manual_confirmation', verifiedAt: Date.now() },
    },
  }))
  const catalog = createCatalog({ file, log: () => {} })
  assert.equal(catalog.get('provider-a:known').canonicalId, 'vendor/known')
  catalog.close()
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(stored.identities), ['provider-a:known'])
  rmSync(dir, { recursive: true, force: true })
})

test('渠道熔断：setCooling 更新展示副本之外的目录状态并持久化', () => {
  const dir = temp()
  const file = join(dir, 'catalog.json')
  const catalog = createCatalog({ file, log: () => {} })
  catalog.adopt(['dead:one', 'dead:two'])
  const until = Date.now() + 60000
  catalog.setCooling('dead:one', until)
  catalog.setCooling('dead:two', until)
  assert.equal(catalog.get('dead:one').coolingUntil, until)
  catalog.close()
  const reloaded = createCatalog({ file, log: () => {} })
  assert.equal(reloaded.get('dead:two').coolingUntil, until)
  reloaded.close()
  rmSync(dir, { recursive: true, force: true })
})

test('能力证据：保存 value/level/time/protocol/endpoint，跨端点不串用，过期 fail-closed', () => {
  const dir = temp()
  const file = join(dir, 'catalog.json')
  const catalog = createCatalog({ file, log: () => {} })
  catalog.adopt(['provider-a:vision-model'])
  catalog.learn({ model: 'provider-a:vision-model', capabilities: { vision: true, jsonSchema: true },
    protocol: 'openai.chat.completions', endpoint: 'provider-a' })
  const now = Date.now()
  const evidence = catalog.capability('provider-a:vision-model', 'vision', {
    protocol: 'openai.chat.completions', endpoint: 'provider-a', now,
  })
  assert.equal(evidence.value, true)
  assert.equal(evidence.level, 'live_call')
  assert.equal(evidence.protocol, 'openai.chat.completions')
  assert.equal(evidence.endpoint, 'provider-a')
  assert.equal(catalog.capability('provider-a:vision-model', 'vision', { protocol: 'anthropic.messages', endpoint: 'provider-a' }), null)
  assert.equal(catalog.capability('provider-a:vision-model', 'vision', { protocol: 'openai.chat.completions', endpoint: 'other' }), null)
  const expired = catalog.capability('provider-a:vision-model', 'vision', {
    protocol: 'openai.chat.completions', endpoint: 'provider-a', now: now + 31 * 24 * 60 * 60 * 1000,
  })
  assert.equal(expired.status, 'expired')
  assert.equal(expired.value, null)
  catalog.close()
  const reloaded = createCatalog({ file, log: () => {} })
  assert.equal(reloaded.get('provider-a:vision-model').capabilityEvidence.jsonSchema.value, true)
  reloaded.close()
  rmSync(dir, { recursive: true, force: true })
})
