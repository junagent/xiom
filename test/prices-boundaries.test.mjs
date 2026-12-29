import test from 'node:test'
import assert from 'node:assert/strict'
import { actualCost, createPriceTable, estimateCost, PRICE_STALE_DAYS } from '../prices.mjs'

const NOW = Date.parse('2026-12-29T00:00:00Z')
const price = (checkedAt, extra = {}) => ({
  channel: 'test', model: 'model', inputPer1M: 1, outputPer1M: 2,
  currency: 'USD', checkedAt, ...extra,
})

test('超过 90 天的价格默认是 unknown，不参与成本/预算决策且保留 stale 原因', () => {
  const table = createPriceTable({ userPrices: [price('2026-09-29T00:00:00Z')] })
  const found = table.lookup('test', 'model', NOW)
  assert.equal(found.stale, true)
  assert.equal(found.staleReason, 'aged')
  assert.equal(found.ageDays, 91)

  const estimate = estimateCost({ price: found, inputTokens: 1_000_000, now: NOW })
  assert.equal(estimate.estimatedCost, null)
  assert.equal(estimate.costUnknown, true)
  assert.equal(estimate.stale, true)
  assert.equal(estimate.staleReason, 'aged')

  const actual = actualCost({ price: found, usage: { inputTokens: 1_000_000, outputTokens: 0 }, now: NOW })
  assert.equal(actual.actualCost, null)
  assert.equal(actual.costUnknown, true)
  assert.equal(actual.staleReason, 'aged')
})

test('恰好 90 天仍是有效价格，不回归当前价格行为', () => {
  const checkedAt = new Date(NOW - PRICE_STALE_DAYS * 86400000).toISOString()
  const found = createPriceTable({ userPrices: [price(checkedAt)] }).lookup('test', 'model', NOW)
  assert.equal(found.stale, false)
  assert.equal(found.staleReason, '')
  assert.equal(found.ageDays, 90)

  const estimate = estimateCost({ price: found, inputTokens: 1_000_000, now: NOW })
  assert.equal(estimate.estimatedCost, 1.008192)
  assert.equal(estimate.costUnknown, false)
  assert.equal(estimate.stale, false)
})

test('未过期价格仍可正常估算，显式 allowStale 仅作为兼容开关', () => {
  const found = createPriceTable({ userPrices: [price('2026-12-28T00:00:00Z')] }).lookup('test', 'model', NOW)
  const estimate = estimateCost({ price: found, inputTokens: 1_000_000, now: NOW })
  assert.equal(estimate.estimatedCost, 1.008192)
  assert.equal(estimate.costUnknown, false)

  const stale = createPriceTable({ userPrices: [price('2026-09-29T00:00:00Z')] }).lookup('test', 'model', NOW)
  const allowed = estimateCost({ price: stale, inputTokens: 1_000_000, now: NOW, allowStale: true })
  assert.equal(allowed.estimatedCost, 1.008192)
  assert.equal(allowed.costUnknown, false)
})
