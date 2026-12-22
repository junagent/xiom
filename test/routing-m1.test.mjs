/**
 * P0 M1 第二批 (XIOM-P0-004/006/007/008/009/010):
 * 渠道元数据与审计、两层冷却接入、护栏合并币种、价格表与成本估算、
 * 风险标签默认安全。010 为 M1 退出条件测试套件。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RISK_TAGS, createRoutingConfig, effectiveGuardrails, guardrailSummary,
  normalizeChannelMeta, normalizeRoutingConfig,
} from '../routing-config.mjs'
import { accountAttribution, annotateCooling, coolingSummary, filterCandidates, riskTagAutoEligible } from '../routing.mjs'
import { BUILTIN_PRICES, actualCost, createPriceTable, estimateCost, isStalePrice } from '../prices.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'xiom-routing-m1-'))

test('004 渠道元数据：无依据不得标 official_api，未知渠道默认 terms_unverified', () => {
  assert.equal(normalizeChannelMeta(null).riskTag, 'terms_unverified')
  assert.equal(normalizeChannelMeta({ riskTag: 'official_api' }).riskTag, 'terms_unverified')
  assert.equal(normalizeChannelMeta({ riskTag: 'official_api', riskBasis: '官方 API 文档 2026-12-22 核实' }).riskTag, 'official_api')
  assert.equal(normalizeChannelMeta({ riskTag: 'bogus' }).riskTag, 'terms_unverified')
  const meta = normalizeChannelMeta({ capabilities: { toolCall: true, streaming: { status: 'failed', verifiedAt: 5 } } })
  assert.equal(meta.capabilities.toolCall.status, 'verified')
  assert.equal(meta.capabilities.streaming.status, 'failed')
  assert.equal(meta.capabilities.image.status, 'unknown')
  assert.deepEqual(meta.healthStats, { success: 0, failure: 0, lastOkAt: null, lastFailAt: null })
})

test('004 标签变更写审计并落盘，manual_only 不可开启自动路由', () => {
  const dir = tmp()
  try {
    const file = join(dir, 'routing.json')
    const rc = createRoutingConfig({ file })
    rc.setChannelMeta('ch1', { riskTag: 'avoid_auto' }, { actor: 'user', now: 1000 })
    rc.setChannelMeta('ch1', { allowAutoOverride: true }, { actor: 'user', now: 2000 })
    rc.setChannelMeta('ch2', { riskTag: 'manual_only', allowAutoOverride: true }, { now: 3000 })
    assert.equal(rc.channelMetaOf('ch2').allowAutoOverride, false)
    const audit = rc.auditLog()
    assert.equal(audit.length, 3)
    assert.deepEqual(audit[0], { at: 1000, channel: 'ch1', field: 'riskTag', from: 'terms_unverified', to: 'avoid_auto', actor: 'user' })
    assert.equal(audit[1].field, 'allowAutoOverride')
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.audit.length, 3)
    assert.equal(onDisk.channelMeta.ch1.riskTag, 'avoid_auto')
    /* 无变更不写审计 */
    rc.setChannelMeta('ch1', { riskTag: 'avoid_auto' }, { now: 4000 })
    assert.equal(rc.auditLog().length, 3)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('006 两层冷却标注与最早恢复，账号仅归因', () => {
  const now = 100000
  const pool = [
    { id: 'a:m1', channel: 'a', riskTag: 'subscription_login' },
    { id: 'b:m2', channel: 'b', riskTag: 'subscription_login' },
    { id: 'c:m3', channel: 'c', riskTag: 'subscription_login' },
  ]
  const annotated = annotateCooling(pool, {
    models: { 'a:m1': { until: now + 60000, fails: 2 } },
    channels: { b: { until: now + 30000, fails: 3 } },
  }, now)
  assert.equal(annotated[0].coolingScope, 'model')
  assert.equal(annotated[1].coolingScope, 'channel')
  assert.equal(annotated[2].cooling, false)
  const { kept, skipped } = filterCandidates(annotated, { alias: 'auto', guardrails: {}, now })
  assert.deepEqual(kept.map((c) => c.id), ['c:m3'])
  assert.deepEqual(skipped.map((s) => s.reason), ['cooling', 'cooling'])

  const all = coolingSummary(annotated.slice(0, 2), now)
  assert.equal(all.allCooling, true)
  assert.equal(all.earliestRecoveryAt, now + 30000)
  assert.equal(coolingSummary(annotated, now).allCooling, false)
  assert.equal(coolingSummary([], now).earliestRecoveryAt, null)

  const attr = accountAttribution({ channel: 'a', model: 'a:m1', accountTag: 'acct-1', reason: '429', at: now })
  assert.equal(attr.scope, 'attribution_only')
  assert.equal(attr.accountTag, 'acct-1')
})

test('007 护栏合并：币种不一致强制 fail_closed，摘要供轨迹', () => {
  const cfg = normalizeRoutingConfig({
    guardrails: {
      global: { allowPaidFallback: true, maxCostPerRequest: 5, currency: 'CNY', unknownPricePolicy: 'allow' },
      perKey: { k1: { maxCostPerRequest: 2, currency: 'USD' } },
    },
    aliases: { 'xiom/auto': { allowPaidFallback: true } },
  })
  const eff = effectiveGuardrails(cfg, { alias: 'auto', keyId: 'k1' })
  assert.equal(eff.currencyMismatch, true)
  assert.equal(eff.unknownPricePolicy, 'fail_closed')
  assert.equal(eff.maxCostPerRequest, 2)
  const summary = guardrailSummary(eff)
  assert.equal(summary.currency, 'CNY')
  assert.equal(summary.currencyMismatch, true)

  const same = effectiveGuardrails(normalizeRoutingConfig({
    guardrails: { global: { currency: 'USD' }, perKey: { k1: { currency: 'USD' } } },
  }), { alias: 'auto', keyId: 'k1' })
  assert.equal(same.currencyMismatch, false)
})

test('008 价格表：内置主流价带日期来源，用户自填覆盖，未知查不到', () => {
  assert.ok(BUILTIN_PRICES.length >= 10)
  for (const p of BUILTIN_PRICES) {
    assert.equal(p.checkedAt, '2026-12-22')
    assert.ok(p.source.length > 0)
    assert.ok(p.inputPer1M >= 0 && p.outputPer1M > 0)
  }
  const table = createPriceTable({
    userPrices: [{ channel: 'deepseek', model: 'deepseek-flash', inputPer1M: 1, outputPer1M: 2, currency: 'CNY', checkedAt: '2026-12-22' },
      { channel: 'longtail', model: 'x-model', inputPer1M: 3, outputPer1M: 9, currency: 'CNY' }],
  })
  const overridden = table.lookup('deepseek', 'deepseek-flash')
  assert.equal(overridden.priceSource, 'user')
  assert.equal(overridden.inputPer1M, 1)
  assert.equal(table.lookup('openai', 'gpt-5.5').priceSource, 'builtin')
  assert.equal(table.lookup('longtail', 'x-model').priceSource, 'user')
  assert.equal(table.lookup('nope', 'no-model'), null)
  assert.equal(isStalePrice({ checkedAt: '2026-12-22' }, Date.parse('2026-12-22')), false)
  assert.equal(isStalePrice({ checkedAt: '2026-01-01' }, Date.parse('2026-12-22')), true)
  assert.equal(isStalePrice({ checkedAt: null }), true)
})

test('008 成本估算：预估/实际/未知/订阅口径/偏差标记', () => {
  const table = createPriceTable()
  const price = table.lookup('bailian', 'qwen-max')
  const est = estimateCost({ price, inputTokens: 100000, maxOutputTokens: 10000, guardrailCurrency: 'CNY' })
  assert.ok(Math.abs(est.estimatedCost - (0.24 + 0.096)) < 1e-9)
  assert.equal(est.costUnknown, false)

  const unknown = estimateCost({ price: null, inputTokens: 1000, guardrailCurrency: 'CNY' })
  assert.equal(unknown.estimatedCost, null)
  assert.equal(unknown.costUnknown, true)

  const mismatch = estimateCost({ price: table.lookup('openai', 'gpt-5.5'), inputTokens: 1000, guardrailCurrency: 'CNY' })
  assert.equal(mismatch.costUnknown, true)
  assert.equal(mismatch.currencyMismatch, true)

  const sub = estimateCost({ price, inputTokens: 100000, costBasis: 'subscription', guardrailCurrency: 'CNY' })
  assert.equal(sub.estimatedCost, 0)
  assert.equal(sub.costBasis, 'subscription')
  const subCounted = estimateCost({ price, inputTokens: 100000, maxOutputTokens: 0, costBasis: 'subscription', countSubscriptionAsCost: true, guardrailCurrency: 'CNY' })
  assert.ok(subCounted.estimatedCost > 0)
  assert.equal(subCounted.estimated, true)

  const actual = actualCost({ price, usage: { prompt_tokens: 100000, completion_tokens: 10000 }, estimatedCost: 0.1 })
  assert.ok(Math.abs(actual.actualCost - 0.336) < 1e-9)
  assert.equal(actual.overEstimate, true)
  const noUsage = actualCost({ price, usage: null, estimatedCost: 0.336 })
  assert.equal(noUsage.actualCost, null)
  assert.equal(noUsage.costUnknown, true)
})

test('009 风险标签枚举与默认安全：后三者默认不进 auto，manual_only 永不', () => {
  assert.deepEqual(RISK_TAGS, ['official_api', 'subscription_login', 'free_tier', 'terms_unverified', 'avoid_auto', 'manual_only'])
  for (const tag of ['official_api', 'subscription_login', 'free_tier']) assert.equal(riskTagAutoEligible(tag), true)
  for (const tag of ['terms_unverified', 'avoid_auto']) {
    assert.equal(riskTagAutoEligible(tag), false)
    assert.equal(riskTagAutoEligible(tag, true), true)
  }
  assert.equal(riskTagAutoEligible('manual_only', true), false)
  assert.equal(riskTagAutoEligible(undefined), false)
  /* AC-13 单元侧: avoid_auto 多次请求选中次数=0 */
  const pool = [
    { id: 'x:m', channel: 'x', riskTag: 'avoid_auto', costBasis: 'subscription' },
    { id: 'y:m', channel: 'y', riskTag: 'subscription_login' },
  ]
  for (let i = 0; i < 20; i += 1) {
    const { kept } = filterCandidates(pool, { alias: 'auto', guardrails: {} })
    assert.ok(!kept.some((c) => c.id === 'x:m'))
  }
})

test('010 M1 退出：过滤+护栏+价格联动，未知价 cheap 被过滤记 price_unknown', () => {
  const table = createPriceTable()
  const mk = (channel, model) => {
    const price = table.lookup(channel, model)
    const est = estimateCost({ price, inputTokens: 50000, maxOutputTokens: 4000, guardrailCurrency: 'CNY' })
    return {
      id: channel + ':' + model, channel, riskTag: 'official_api', costBasis: 'paid',
      priceKnown: !est.costUnknown, estimatedCost: est.estimatedCost,
    }
  }
  const pool = [mk('bailian', 'qwen3.8-flash'), mk('openai', 'gpt-5.5'), mk('longtail', 'x-model')]
  const cfg = normalizeRoutingConfig({
    guardrails: { global: { allowPaidFallback: true, maxCostPerRequest: 1, currency: 'CNY' } },
    aliases: { 'xiom/cheap': { allowPaidFallback: true } },
  })
  const eff = effectiveGuardrails(cfg, { alias: 'cheap' })
  const { kept, skipped } = filterCandidates(pool, { alias: 'cheap', guardrails: eff })
  assert.deepEqual(kept.map((c) => c.id), ['bailian:qwen3.8-flash'])
  assert.deepEqual(skipped.map((s) => s.reason), ['price_unknown', 'price_unknown'])
})
