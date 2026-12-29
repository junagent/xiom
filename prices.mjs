/*
 * prices.mjs — XIOM-P0-008 手工官方价格表与成本估算 (D1, 2026-12-22).
 *
 * P0 只覆盖主流渠道, 每条带核查日期与来源; 长尾靠用户自填
 * (routing.json prices 覆盖, priceSource=user); 未知价 fail-closed,
 * 不进 cheap/预算护栏。过期价格标 stale, 不静默当现价用。
 * 价格为每 1M tokens 的 input/output 单价, 币种随条目标注,
 * 不做汇率换算冒充: 币种与护栏不一致时成本视为未知 (见 007)。
 */

export const PRICE_STALE_DAYS = 90
export const PRICES_CHECKED_AT = '2026-12-22'

const DAY = 86400000

/* 主流官方价, 2026-12-22 多源交叉核实 (官方定价页口径):
 * OpenAI/Anthropic/DeepSeek 为 USD, 阿里云百炼为 CNY。
 * DeepSeek 峰谷价取峰值 (保守估算, 不低估成本);
 * Haiku 5.5 超 100K 输入整单涨价, 取高档保守估算并在 note 标注。 */
export const BUILTIN_PRICES = [
  { channel: 'openai', model: 'gpt-5.5', inputPer1M: 5, outputPer1M: 30, currency: 'USD', checkedAt: PRICES_CHECKED_AT, source: 'OpenAI API pricing (2026-12 核实)' },
  { channel: 'openai', model: 'gpt-5.4', inputPer1M: 2.5, outputPer1M: 15, currency: 'USD', checkedAt: PRICES_CHECKED_AT, source: 'OpenAI API pricing (2026-12 核实)' },
  { channel: 'openai', model: 'gpt-5.4-mini', inputPer1M: 0.75, outputPer1M: 4.5, currency: 'USD', checkedAt: PRICES_CHECKED_AT, source: 'OpenAI API pricing (2026-12 核实)' },
  { channel: 'anthropic', model: 'claude-opus-5-5', inputPer1M: 4, outputPer1M: 20, currency: 'USD', checkedAt: PRICES_CHECKED_AT, source: 'Anthropic list prices 2026-11-09 (2026-12 核实)' },
  { channel: 'anthropic', model: 'claude-sonnet-5-5', inputPer1M: 2, outputPer1M: 10, currency: 'USD', checkedAt: PRICES_CHECKED_AT, source: 'Anthropic list prices 2026-11-09 (2026-12 核实)' },
  { channel: 'anthropic', model: 'claude-haiku-5-5', inputPer1M: 0.5, outputPer1M: 2.5, currency: 'USD', checkedAt: PRICES_CHECKED_AT, source: 'Anthropic list prices 2026-11-09 (2026-12 核实)', note: '>100K 输入档; ≤100K 为 0.10/0.50, 取高档保守估算' },
  { channel: 'deepseek', model: 'deepseek-flash', inputPer1M: 0.3, outputPer1M: 1.2, currency: 'USD', checkedAt: PRICES_CHECKED_AT, source: 'DeepSeek API pricing docs (2026-12 核实)', note: '峰值价; 谷值减半, 取峰值保守估算' },
  { channel: 'deepseek', model: 'deepseek-v4-pro', inputPer1M: 1.32, outputPer1M: 3.96, currency: 'USD', checkedAt: PRICES_CHECKED_AT, source: 'DeepSeek API pricing docs (2026-12 核实)', note: '峰值价; 谷值减半, 取峰值保守估算' },
  { channel: 'bailian', model: 'qwen-max', inputPer1M: 2.4, outputPer1M: 9.6, currency: 'CNY', checkedAt: PRICES_CHECKED_AT, source: '阿里云百炼模型定价文档 (2026-12 核实)' },
  { channel: 'bailian', model: 'qwen3.8-max', inputPer1M: 12, outputPer1M: 36, currency: 'CNY', checkedAt: PRICES_CHECKED_AT, source: '阿里云百炼模型定价文档 (2026-12 核实)' },
  { channel: 'bailian', model: 'qwen3.8-plus', inputPer1M: 3.2, outputPer1M: 9.6, currency: 'CNY', checkedAt: PRICES_CHECKED_AT, source: '阿里云百炼定价 (2026-12 核实)' },
  { channel: 'bailian', model: 'qwen3.8-flash', inputPer1M: 0.8, outputPer1M: 2.4, currency: 'CNY', checkedAt: PRICES_CHECKED_AT, source: '阿里云百炼定价 (2026-12 核实)' },
]

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 && v !== null && v !== '' ? Number(v) : null)

export function normalizePrice(raw, source = 'builtin') {
  if (!isObj(raw)) return null
  const inputPer1M = num(raw.inputPer1M)
  const outputPer1M = num(raw.outputPer1M)
  if (inputPer1M === null || outputPer1M === null) return null
  return {
    channel: String(raw.channel ?? ''),
    model: String(raw.model ?? ''),
    inputPer1M,
    outputPer1M,
    currency: typeof raw.currency === 'string' && raw.currency !== '' ? raw.currency.slice(0, 8) : 'CNY',
    checkedAt: typeof raw.checkedAt === 'string' ? raw.checkedAt : null,
    source: typeof raw.source === 'string' && raw.source !== '' ? raw.source : source,
    priceSource: source,
    ...(typeof raw.note === 'string' && raw.note !== '' ? { note: raw.note } : {}),
  }
}

/** Why a price is stale: no verification date at all, or a date older than the window.
 *  The two cases get different wording in the UI — "never verified" is not "verified long ago". */
export function priceStaleness(price, now = Date.now(), staleDays = PRICE_STALE_DAYS) {
  const at = Date.parse(String(price?.checkedAt ?? ''))
  if (!Number.isFinite(at)) return { stale: true, reason: 'no-date', ageDays: null }
  const ageDays = (now - at) / DAY
  return ageDays > staleDays
    ? { stale: true, reason: 'aged', ageDays }
    : { stale: false, reason: '', ageDays }
}

export function isStalePrice(price, now = Date.now(), staleDays = PRICE_STALE_DAYS) {
  return priceStaleness(price, now, staleDays).stale
}

const keyOf = (channel, model) => String(channel ?? '') + '\n' + String(model ?? '')

/**
 * 价格查询: 用户自填 (routing.json prices 数组) 优先于内置表。
 * 查不到返回 null — 调用方按 fail-closed 处理, 不得当 0 价。
 */
export function createPriceTable({ userPrices = [], builtin = BUILTIN_PRICES } = {}) {
  const map = new Map()
  for (const p of builtin) {
    const n = normalizePrice(p, 'builtin')
    if (n && n.model !== '') map.set(keyOf(n.channel, n.model), n)
  }
  for (const p of Array.isArray(userPrices) ? userPrices : []) {
    const n = normalizePrice(p, 'user')
    if (n && n.model !== '') map.set(keyOf(n.channel, n.model), n)
  }
  return {
    lookup(channel, model, now = Date.now()) {
      const hit = map.get(keyOf(channel, model)) ?? map.get(keyOf('', model)) ?? null
      if (hit === null) return null
      const staleness = priceStaleness(hit, now)
      return { ...hit, stale: staleness.stale, staleReason: staleness.reason, ageDays: staleness.ageDays === null ? null : Math.round(staleness.ageDays) }
    },
    list: () => [...map.values()],
    get size() { return map.size },
  }
}

function costOf(price, inputTokens, outputTokens) {
  return (Number(inputTokens || 0) * price.inputPer1M + Number(outputTokens || 0) * price.outputPer1M) / 1e6
}

/**
 * 请求前预估: 输入估算 + max_tokens 上限 (无上限时用 defaultOutputTokens)。
 * 订阅/免费口径: countSubscriptionAsCost=false 时记 0 并标 costBasis;
 * 为 true 时按等价 API 价估算并标 estimated, 不与真实账单混同。
 * 价格未知或币种与护栏不一致 -> estimatedCost=null, costUnknown=true。
 */
export function estimateCost({
  price = null, inputTokens = 0, maxOutputTokens = null, defaultOutputTokens = 4096,
  costBasis = 'paid', countSubscriptionAsCost = false, guardrailCurrency = null, now = Date.now(), allowStale = false,
} = {}) {
  const basis = ['paid', 'subscription', 'free'].includes(costBasis) ? costBasis : 'paid'
  if (basis !== 'paid' && countSubscriptionAsCost !== true) {
    return { estimatedCost: 0, currency: guardrailCurrency, costBasis: basis, priceSource: null, costUnknown: false, stale: false }
  }
  if (price === null || normalizePrice(price, price.priceSource ?? 'builtin') === null) {
    return { estimatedCost: null, currency: guardrailCurrency, costBasis: basis, priceSource: null, costUnknown: true, stale: false }
  }
  const p = normalizePrice(price, price.priceSource ?? 'builtin')
  const staleness = priceStaleness(p, now)
  if (staleness.stale && allowStale !== true) {
    return { estimatedCost: null, currency: p.currency, costBasis: basis, priceSource: p.priceSource, costUnknown: true, stale: true, staleReason: staleness.reason, ageDays: staleness.ageDays === null ? null : Math.round(staleness.ageDays) }
  }
  if (guardrailCurrency && p.currency !== guardrailCurrency) {
    return { estimatedCost: null, currency: p.currency, costBasis: basis, priceSource: p.priceSource, costUnknown: true, stale: staleness.stale, staleReason: staleness.reason, currencyMismatch: true }
  }
  const out = maxOutputTokens !== null && Number.isFinite(Number(maxOutputTokens))
    ? Number(maxOutputTokens) : Number(defaultOutputTokens || 0)
  return {
    estimatedCost: costOf(p, inputTokens, out),
    currency: p.currency,
    costBasis: basis,
    priceSource: p.priceSource,
    costUnknown: false,
    stale: staleness.stale,
    staleReason: staleness.reason,
    ...(basis !== 'paid' ? { estimated: true } : {}),
  }
}

/**
 * 响应后实际成本: 按上游 usage 算; 无 usage 标 costUnknown,
 * 不用预估冒充实际。偏差 >50% 且金额非零标 overEstimate (规格 §6)。
 */
export function actualCost({ price = null, usage = null, estimatedCost = null, costBasis = 'paid', countSubscriptionAsCost = false, now = Date.now(), allowStale = false } = {}) {
  const basis = ['paid', 'subscription', 'free'].includes(costBasis) ? costBasis : 'paid'
  if (basis !== 'paid' && countSubscriptionAsCost !== true) {
    return { actualCost: 0, currency: price?.currency ?? null, costBasis: basis, priceSource: null, costUnknown: false, overEstimate: false }
  }
  const input = num(usage?.inputTokens ?? usage?.promptTokens ?? usage?.prompt_tokens)
  const output = num(usage?.outputTokens ?? usage?.completionTokens ?? usage?.completion_tokens)
  const p = price === null ? null : normalizePrice(price, price.priceSource ?? 'builtin')
  if (p === null || input === null || output === null) {
    return { actualCost: null, currency: p?.currency ?? null, costBasis: basis, priceSource: p?.priceSource ?? null, costUnknown: true, overEstimate: false }
  }
  const staleness = priceStaleness(p, now)
  if (staleness.stale && allowStale !== true) {
    return { actualCost: null, currency: p.currency, costBasis: basis, priceSource: p.priceSource, costUnknown: true, overEstimate: false, stale: true, staleReason: staleness.reason, ageDays: staleness.ageDays === null ? null : Math.round(staleness.ageDays) }
  }
  const actual = costOf(p, input, output)
  const over = Number.isFinite(Number(estimatedCost)) && estimatedCost !== null
    && actual > 0 && actual > Number(estimatedCost) * 1.5
  return {
    actualCost: actual, currency: p.currency, costBasis: basis, priceSource: p.priceSource,
    costUnknown: false, overEstimate: over, stale: staleness.stale, staleReason: staleness.reason,
    ...(basis !== 'paid' ? { estimated: true } : {}),
  }
}
