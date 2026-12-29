/**
 * P0 M1 第一批：routing.json sidecar、快照纳入、候选缓存与硬过滤纯逻辑。
 * D1-D8 已拍板口径：付费 fallback 默认关、价格未知 fail-closed、
 * subscription/free 永不落付费、高风险渠道默认不进自动路由。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createRoutingConfig, defaultRoutingConfig, effectiveGuardrails, normalizeRoutingConfig,
} from '../routing-config.mjs'
import { createCandidateCache, filterCandidates, isIntentAlias, resolveIntentAlias, requestProfileOf, validateUpstreamAlias } from '../routing.mjs'
import { createSnapshots, defaultFiles } from '../snapshot.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'xiom-routing-'))

test('routing.json：默认值七别名齐全，subscription/free 付费 fallback 硬关', () => {
  const cfg = defaultRoutingConfig()
  assert.deepEqual(Object.keys(cfg.aliases).sort(),
    ['xiom/auto', 'xiom/cheap', 'xiom/coding', 'xiom/fast', 'xiom/free', 'xiom/subscription', 'xiom/vision'])
  assert.equal(cfg.guardrails.global.allowPaidFallback, false)
  assert.equal(cfg.guardrails.global.unknownPricePolicy, 'fail_closed')
  const forced = normalizeRoutingConfig({ aliases: { 'xiom/free': { allowPaidFallback: true }, 'xiom/subscription': { allowPaidFallback: true } } })
  assert.equal(forced.aliases['xiom/free'].allowPaidFallback, false)
  assert.equal(forced.aliases['xiom/subscription'].allowPaidFallback, false)
  assert.ok(forced.aliases['xiom/coding'].downgradeMinTier > forced.aliases['xiom/auto'].downgradeMinTier)
})

test('RequestProfile 只从明确结构识别图片、工具与 JSON Schema，不看模型名猜能力', () => {
  const image = requestProfileOf({ messages: [{ role: 'user', content: [
    { type: 'text', text: '看这个' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
  ] }] }, { alias: 'auto' })
  assert.equal(image.hasImageInput, true)
  assert.equal(image.needsVision, true)
  assert.equal(requestProfileOf({ model: 'some-vision-model', messages: [{ role: 'user', content: 'text only' }] }).needsVision, false)
  assert.equal(requestProfileOf({ tools: [{ type: 'function' }] }).needsTools, true)
  assert.equal(requestProfileOf({ response_format: { type: 'json_schema', json_schema: { name: 'shape' } } }).needsJsonSchema, true)
  assert.equal(requestProfileOf({ response_format: { type: 'json_object' } }).needsJsonSchema, false)
  assert.equal(requestProfileOf({ messages: [], stream: true }).streaming, true)
})

test('routing.json：原子写、未知字段保留、损坏文件留 .broken 并回默认', () => {
  const dir = tmp()
  try {
    const file = join(dir, 'routing.json')
    writeFileSync(file, JSON.stringify({ futureField: 42, aliases: { 'xiom/auto': { enabled: false } } }), 'utf8')
    const rc = createRoutingConfig({ file })
    assert.equal(rc.get().futureField, 42)
    assert.equal(rc.aliasConfig('auto').enabled, false)
    rc.update({ channelMeta: { ch1: { riskTag: 'official_api', riskBasis: '官方 API 文档核实', lastVerifiedAt: 123 } } })
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.channelMeta.ch1.riskTag, 'official_api')
    assert.equal(existsSync(file + '.tmp'), false)

    writeFileSync(file, '{broken', 'utf8')
    const rc2 = createRoutingConfig({ file })
    assert.equal(readFileSync(file + '.broken', 'utf8'), '{broken')
    assert.equal(rc2.aliasConfig('coding').enabled, true)
    assert.equal(rc2.channelMetaOf('unknown-ch').riskTag, 'terms_unverified')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('护栏三层合并取最严格：任一层关付费即关，金额取最小', () => {
  const cfg = normalizeRoutingConfig({
    guardrails: {
      global: { allowPaidFallback: true, maxCostPerRequest: 5 },
      perKey: { k1: { allowPaidFallback: true, maxCostPerRequest: 2 } },
      perAlias: { 'xiom/cheap': { maxCostPerRequest: 3 } },
    },
    aliases: { 'xiom/cheap': { allowPaidFallback: true } },
  })
  const eff = effectiveGuardrails(cfg, { alias: 'cheap', keyId: 'k1' })
  assert.equal(eff.allowPaidFallback, true)
  assert.equal(eff.maxCostPerRequest, 2)
  const cfg2 = normalizeRoutingConfig({ guardrails: { global: { allowPaidFallback: true }, perKey: { k1: { allowPaidFallback: false } } }, aliases: { 'xiom/auto': { allowPaidFallback: true } } })
  assert.equal(effectiveGuardrails(cfg2, { alias: 'auto', keyId: 'k1' }).allowPaidFallback, false)
  assert.equal(effectiveGuardrails(cfg, { alias: 'free', keyId: 'k1' }).allowPaidFallback, false)
})

test('快照纳入 routing.json 与 catalog.json，旧快照集兼容', () => {
  const dir = tmp()
  try {
    const dataDir = join(dir, 'data')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, 'routing.json'), '{"version":1,"mark":"v1"}', 'utf8')
    writeFileSync(join(dataDir, 'catalog.json'), '{"version":1,"models":{}}', 'utf8')
    const files = defaultFiles(join(dir, 'pool'), dataDir)
    assert.ok(files.some((f) => f.id === 'routing'))
    assert.ok(files.some((f) => f.id === 'catalog'))
    const snaps = createSnapshots({ files, dir: join(dir, 'snapshots') })
    const created = snaps.create('manual')
    assert.ok(created.some((s) => s.fileId === 'routing'))
    writeFileSync(join(dataDir, 'routing.json'), '{"version":1,"mark":"v2"}', 'utf8')
    const routingSnap = snaps.list().find((s) => s.fileId === 'routing')
    snaps.restore(routingSnap.id)
    assert.match(readFileSync(join(dataDir, 'routing.json'), 'utf8'), /v1/u)

    /* 旧版快照集（无 routing 目标）读同一目录不报错、原目标照常恢复 */
    const legacy = createSnapshots({ files: defaultFiles(join(dir, 'pool')), dir: join(dir, 'snapshots') })
    assert.ok(Array.isArray(legacy.list()))
    assert.ok(legacy.status().every((s) => s.id !== 'routing'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('别名识别与 xiom 上游别名保留校验', () => {
  assert.equal(resolveIntentAlias('xiom/coding'), 'coding')
  assert.equal(resolveIntentAlias('xiom/nope'), null)
  assert.equal(resolveIntentAlias('deepseek:deepseek-chat'), null)
  assert.equal(isIntentAlias('xiom/free'), true)
  assert.equal(validateUpstreamAlias('xiom').ok, false)
  assert.equal(validateUpstreamAlias('XIOM').reason, 'reserved_alias')
  assert.equal(validateUpstreamAlias('openrouter').ok, true)
})

test('候选缓存：TTL 内复用、过期重取、invalidate 立即失效', async () => {
  let now = 1000
  let calls = 0
  const cache = createCandidateCache({ ttlMs: 5000, now: () => now })
  const load = async () => { calls += 1; return ['m' + calls] }
  assert.deepEqual(await cache.get('k', load), ['m1'])
  assert.deepEqual(await cache.get('k', load), ['m1'])
  now += 5000
  assert.deepEqual(await cache.get('k', load), ['m2'])
  cache.invalidate('k')
  assert.deepEqual(await cache.get('k', load), ['m3'])
})

test('硬过滤：高风险默认排除，手动 override 放行 terms_unverified 但不放 manual_only', () => {
  const pool = [
    { id: 'a:m1', channel: 'a', riskTag: 'official_api', costBasis: 'subscription' },
    { id: 'b:m2', channel: 'b', riskTag: 'avoid_auto', costBasis: 'subscription' },
    { id: 'c:m3', channel: 'c', riskTag: 'terms_unverified', costBasis: 'subscription', allowAutoOverride: true },
    { id: 'd:m4', channel: 'd', riskTag: 'manual_only', costBasis: 'subscription', allowAutoOverride: true },
    { id: 'e:m5', channel: 'e', costBasis: 'subscription' },
  ]
  const { kept, skipped } = filterCandidates(pool, { alias: 'auto', guardrails: { allowPaidFallback: false } })
  assert.deepEqual(kept.map((c) => c.id), ['a:m1', 'c:m3'])
  assert.deepEqual(skipped.map((s) => s.reason), ['risk_tag', 'risk_tag', 'risk_tag'])
})

test('硬过滤：价格未知 fail-closed（cheap/带上限），超上限与付费被禁分别记因', () => {
  const pool = [
    { id: 'p:unknown', channel: 'p', riskTag: 'official_api', costBasis: 'paid', priceKnown: false },
    { id: 'p:pricey', channel: 'p', riskTag: 'official_api', costBasis: 'paid', estimatedCost: 9 },
    { id: 'p:ok', channel: 'p', riskTag: 'official_api', costBasis: 'paid', estimatedCost: 1 },
    { id: 's:sub', channel: 's', riskTag: 'subscription_login' },
  ]
  const cheap = filterCandidates(pool, { alias: 'cheap', guardrails: { allowPaidFallback: true, maxCostPerRequest: 5, unknownPricePolicy: 'fail_closed' } })
  assert.deepEqual(cheap.kept.map((c) => c.id), ['p:ok', 's:sub'])
  assert.deepEqual(cheap.skipped.map((s) => s.reason), ['price_unknown', 'over_budget'])

  const noPaid = filterCandidates(pool, { alias: 'auto', guardrails: { allowPaidFallback: false } })
  assert.deepEqual(noPaid.kept.map((c) => c.id), ['s:sub'])
  assert.ok(noPaid.skipped.every((s) => s.reason === 'paid_fallback_disabled'))

  const subOnly = filterCandidates(pool, { alias: 'subscription', guardrails: { allowPaidFallback: true } })
  assert.deepEqual(subOnly.kept.map((c) => c.id), ['s:sub'])
})

test('硬过滤：冷却/hidden/上下文不足/工具未验证', () => {
  const now = 100000
  const pool = [
    { id: 'a:cool', channel: 'a', riskTag: 'subscription_login', coolingUntil: now + 1000 },
    { id: 'a:hidden', channel: 'a', riskTag: 'subscription_login', hidden: true },
    { id: 'a:small', channel: 'a', riskTag: 'subscription_login', contextWindow: 8000, supportsTools: true },
    { id: 'a:notools', channel: 'a', riskTag: 'subscription_login', contextWindow: 200000, supportsTools: null },
    { id: 'a:good', channel: 'a', riskTag: 'subscription_login', contextWindow: 200000, supportsTools: true },
  ]
  const { kept, skipped } = filterCandidates(pool, {
    alias: 'coding', guardrails: {}, needsTools: true, estimatedInputTokens: 50000, now,
  })
  assert.deepEqual(kept.map((c) => c.id), ['a:good'])
  assert.deepEqual(skipped.map((s) => s.reason), ['cooling', 'hidden', 'context_too_small', 'tools_unverified'])
})

test('硬过滤：图片与 JSON Schema 只进入有正向 route evidence 的候选', () => {
  const pool = [
    { id: 'text:only', channel: 'text', riskTag: 'subscription_login' },
    { id: 'vision:ready', channel: 'vision', riskTag: 'subscription_login', supportsVision: true },
    { id: 'schema:ready', channel: 'schema', riskTag: 'subscription_login', supportsJsonSchema: true },
    { id: 'both:ready', channel: 'both', riskTag: 'subscription_login', supportsVision: true, supportsJsonSchema: true },
  ]
  const image = filterCandidates(pool, { alias: 'auto', guardrails: {}, requestProfile: { needsVision: true } })
  assert.deepEqual(image.kept.map((c) => c.id), ['vision:ready', 'both:ready'])
  assert.deepEqual(image.skipped.map((s) => s.reason), ['vision_unverified', 'vision_unverified'])
  const schema = filterCandidates(pool, { alias: 'auto', guardrails: {}, requestProfile: { needsJsonSchema: true } })
  assert.deepEqual(schema.kept.map((c) => c.id), ['schema:ready', 'both:ready'])
  assert.deepEqual(schema.skipped.map((s) => s.reason), ['json_schema_unverified', 'json_schema_unverified'])
  assert.deepEqual(filterCandidates(pool, { alias: 'vision', guardrails: {} }).kept.map((c) => c.id),
    ['vision:ready', 'both:ready'], 'vision alias 本身也要求视觉 evidence')
})

test('护栏：只设日上限时不会把每个有价候选都判成 over_budget', () => {
  const pool = [{ id: 'paid:m', channel: 'paid', riskTag: 'official_api', priceKnown: true, estimatedCost: 0.002 }]
  const dayOnly = { allowPaidFallback: true, maxCostPerRequest: null, maxCostPerDay: 5 }
  const kept = filterCandidates(pool, { guardrails: dayOnly })
  assert.equal(kept.kept.length, 1, '没设单次上限就不该按单次上限拒绝')
  const perRequest = { allowPaidFallback: true, maxCostPerRequest: 0.001, maxCostPerDay: 5 }
  assert.equal(filterCandidates(pool, { guardrails: perRequest }).skipped[0].reason, 'over_budget')
})

test('价格陈旧分两种原因：没有核实日期 / 日期太旧', async () => {
  const { priceStaleness, isStalePrice } = await import('../prices.mjs')
  const now = Date.parse('2026-12-24T00:00:00Z')
  const fresh = priceStaleness({ checkedAt: '2026-12-20' }, now)
  assert.deepEqual([fresh.stale, fresh.reason], [false, ''])
  const aged = priceStaleness({ checkedAt: '2026-06-01' }, now)
  assert.equal(aged.stale, true)
  assert.equal(aged.reason, 'aged')
  assert.ok(aged.ageDays > 90)
  const undated = priceStaleness({}, now)
  assert.equal(undated.stale, true)
  assert.equal(undated.reason, 'no-date', '没有日期的自填价不等于「很久以前核过」')
  assert.equal(isStalePrice({ checkedAt: '2026-06-01' }, now), true)
})

test('已规范化的文档走热路径护栏：结果与整份规范化一致', async () => {
  const { normalizeRoutingConfig, effectiveGuardrails, effectiveGuardrailsOf } = await import('../routing-config.mjs')
  const raw = { guardrails: { global: { allowPaidFallback: true, maxCostPerRequest: 4 } }, aliases: { 'xiom/cheap': { maxCostPerRequest: 2 } } }
  const cfg = normalizeRoutingConfig(raw)
  assert.deepEqual(effectiveGuardrailsOf(cfg, { alias: 'cheap', keyId: 'k' }), effectiveGuardrails(raw, { alias: 'cheap', keyId: 'k' }))
})
