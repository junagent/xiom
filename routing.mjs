import { createHash } from 'node:crypto'
import { AUTO_SAFE_TAGS, INTENT_ALIASES } from './routing-config.mjs'
import { verificationFreshness } from './channel-health.mjs'

/*
 * routing.mjs — pure intent-routing logic: alias recognition, candidate cache
 * and hard filtering (spec §5/§7). No I/O, no gateway wiring: the attempt
 * loop that consumes this lands in M2 (XIOM-P0-011). Explicit model names
 * never pass through here, so the legacy proxy path is untouched.
 */

/** 'xiom/auto' -> 'auto'; anything else -> null. Case-sensitive, exact match. */
export function resolveIntentAlias(model) {
  const id = String(model ?? '')
  if (!id.startsWith('xiom/')) return null
  const name = id.slice(5)
  return INTENT_ALIASES.includes(name) ? name : null
}

export function isIntentAlias(model) {
  return resolveIntentAlias(model) !== null
}

/**
 * The xiom/ namespace is reserved for intent aliases. A direct upstream
 * registered as alias "xiom" would shadow xiom/auto in alias/model
 * resolution, so registration must reject it (checked again in M2 wiring).
 */
export function validateUpstreamAlias(alias) {
  const name = String(alias ?? '').trim()
  if (name === '') return { ok: false, reason: 'empty_alias' }
  if (name.toLowerCase() === 'xiom') return { ok: false, reason: 'reserved_alias' }
  if (/[\s/:]/u.test(name)) return { ok: false, reason: 'invalid_alias' }
  return { ok: true, reason: null }
}

/**
 * TTL cache for candidate enumeration. Fetching /v1/models per alias request
 * is too costly; callers invalidate on config/catalog changes.
 */
export function createCandidateCache({ ttlMs = 30000, now = Date.now } = {}) {
  const entries = new Map()
  return {
    peek(key = 'default') {
      const hit = entries.get(key)
      if (hit === undefined) return null
      if (now() - hit.at >= ttlMs) { entries.delete(key); return null }
      return hit.value
    },
    async get(key, loader) {
      const cached = this.peek(key)
      if (cached !== null) return cached
      const value = await loader()
      entries.set(key, { at: now(), value })
      return value
    },
    set(key, value) { entries.set(key, { at: now(), value }) },
    invalidate(key) {
      if (key === undefined) entries.clear()
      else entries.delete(key)
    },
    get size() { return entries.size },
  }
}

export const SKIP = Object.freeze({
  hidden: 'hidden',
  cooling: 'cooling',
  unhealthy: 'unhealthy',
  risk: 'risk_tag',
  pool: 'alias_pool',
  paid: 'paid_fallback_disabled',
  priceUnknown: 'price_unknown',
  overBudget: 'over_budget',
  context: 'context_too_small',
  tools: 'tools_unverified',
  vision: 'vision_unverified',
  jsonSchema: 'json_schema_unverified',
  verifyExpired: 'verification_expired',
  downgradeDisabled: 'downgrade_disabled',
  belowDowngradeFloor: 'below_downgrade_floor',
})

const IMAGE_PART_TYPES = new Set(['image', 'image_url', 'input_image'])

function containsImagePart(value) {
  if (Array.isArray(value)) return value.some(containsImagePart)
  if (value === null || typeof value !== 'object') return false
  if (IMAGE_PART_TYPES.has(String(value.type ?? '').toLowerCase())) return true
  return ['messages', 'input', 'content'].some((key) => containsImagePart(value[key]))
}

/** Build explicit constraints from request structure, never from model-name guesses. */
export function requestProfileOf(body, { alias = '' } = {}) {
  const input = body !== null && typeof body === 'object' ? body : {}
  const responseFormat = input.response_format ?? input.text?.format ?? null
  const hasImageInput = containsImagePart(input.messages) || containsImagePart(input.input)
  return {
    alias: String(alias ?? ''),
    hasImageInput,
    needsVision: alias === 'vision' || hasImageInput,
    needsTools: Array.isArray(input.tools) && input.tools.length > 0,
    needsJsonSchema: responseFormat?.type === 'json_schema',
    streaming: input.stream === true,
  }
}

/**
 * Hard-filter candidates for one alias request. Every skip carries a reason
 * so the M3 decision trace can explain itself. Candidate fields (all
 * optional except id): channel, hidden, coolingUntil, healthState, riskTag,
 * allowAutoOverride, contextWindow, supportsTools (true/false/null),
 * costBasis ('paid'|'subscription'|'free'|'unknown'), priceKnown,
 * estimatedCost (same currency as guardrails).
 */
export function filterCandidates(candidates, opts = {}) {
  const {
    alias = 'auto',
    guardrails = {},
    needsTools = false,
    needsVision = false,
    needsJsonSchema = false,
    requestProfile = null,
    estimatedInputTokens = null,
    now = Date.now(),
  } = opts
  const profile = requestProfile !== null && typeof requestProfile === 'object' ? requestProfile : {}
  const toolsRequired = profile.needsTools === true || needsTools
  const visionRequired = profile.needsVision === true || needsVision || alias === 'vision'
  const jsonSchemaRequired = profile.needsJsonSchema === true || needsJsonSchema
  const kept = []
  const skipped = []
  const skip = (c, reason) => skipped.push({ id: c.id, channel: c.channel ?? '', reason })

  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (c === null || typeof c !== 'object' || !c.id) continue
    if (c.hidden === true) { skip(c, SKIP.hidden); continue }
    /* XIOM-P0-006: 模型级 + 渠道级两层冷却任一生效即排除. */
    if (Number(c.coolingUntil) > now || Number(c.channelCoolingUntil) > now || c.healthState === 'cooling') { skip(c, SKIP.cooling); continue }
    if (c.healthState === 'dead') { skip(c, SKIP.unhealthy); continue }

    const tag = c.riskTag ?? 'terms_unverified'
    if (tag === 'manual_only') { skip(c, SKIP.risk); continue }
    if (!AUTO_SAFE_TAGS.includes(tag) && c.allowAutoOverride !== true) { skip(c, SKIP.risk); continue }

    if (alias === 'subscription' && tag !== 'subscription_login') { skip(c, SKIP.pool); continue }
    if (alias === 'free' && tag !== 'free_tier') { skip(c, SKIP.pool); continue }

    const basis = c.costBasis ?? (tag === 'subscription_login' ? 'subscription' : tag === 'free_tier' ? 'free' : 'paid')
    const isPaid = basis === 'paid'
    if (isPaid && guardrails.allowPaidFallback !== true) { skip(c, SKIP.paid); continue }

    const priceKnown = c.priceKnown === true || Number.isFinite(Number(c.estimatedCost)) && c.estimatedCost !== null
    const capSet = (guardrails.maxCostPerRequest !== null && guardrails.maxCostPerRequest !== undefined)
      || (guardrails.maxCostPerDay !== null && guardrails.maxCostPerDay !== undefined)
    /* D1 fail-closed: unknown-price paid channels stay out of cheap and out
       of any request carrying a money cap, unless explicitly allowed. */
    if (isPaid && !priceKnown && (alias === 'cheap' || capSet) && guardrails.unknownPricePolicy !== 'allow') {
      skip(c, SKIP.priceUnknown); continue
    }
    /* Only a per-request cap may reject a candidate here. When the user sets just a daily cap,
       maxCostPerRequest is null — Number(null) is 0, which used to skip every priced candidate
       with "over_budget" even though nothing per-request was configured. */
    const perRequestCap = guardrails.maxCostPerRequest
    if (perRequestCap !== null && perRequestCap !== undefined && priceKnown
      && Number(c.estimatedCost) > Number(perRequestCap)) {
      skip(c, SKIP.overBudget); continue
    }

    if (estimatedInputTokens !== null && Number.isFinite(Number(c.contextWindow)) && Number(c.contextWindow) > 0
      && Number(c.contextWindow) < Number(estimatedInputTokens)) {
      skip(c, SKIP.context); continue
    }
    /* Unknown tool support is not support: tools requests need verified true. */
    if (toolsRequired && c.supportsTools !== true) { skip(c, SKIP.tools); continue }
    /* Image requests and the vision alias require a positive route-specific observation. */
    if (visionRequired && c.supportsVision !== true) { skip(c, SKIP.vision); continue }
    if (jsonSchemaRequired && c.supportsJsonSchema !== true) { skip(c, SKIP.jsonSchema); continue }
    /* 039: 验证超 30 天不进 coding 工具候选 (仍可显式指定, 不走别名计划).
       只对带 lastVerifiedAt 证据的候选生效; 无日期由 supportsTools 未验证门槛兜底. */
    if (alias === 'coding' && needsTools && Number(c.lastVerifiedAt) > 0
      && verificationFreshness(c.lastVerifiedAt, now).stale) { skip(c, SKIP.verifyExpired); continue }

    kept.push(c)
  }
  return { kept, skipped }
}

/**
 * XIOM-P0-006 冷却/熔断接入 (模型/渠道两层, 按现有 gateway 粒度):
 * 把 gateway modelHealth/channelHealth 快照标注到候选上, 供硬过滤消费;
 * 账号只做 accountTag 归因记录, 不做账号级/连接级冷却 (跨仓库, 不在估时内).
 * health 形状: { models: {id:{until,fails}}, channels: {ch:{until,fails}} }
 * 或 Map 同形; until 为 epoch ms.
 */
export function annotateCooling(candidates, health = {}, now = Date.now()) {
  const get = (bag, key) => (bag instanceof Map ? bag.get(key) : bag?.[key])
  return (Array.isArray(candidates) ? candidates : []).map((c) => {
    if (c === null || typeof c !== 'object') return c
    const m = get(health.models, c.id)
    const ch = get(health.channels, c.channel)
    const modelUntil = Number(m?.until ?? c.coolingUntil ?? 0) || 0
    const channelUntil = Number(ch?.until ?? c.channelCoolingUntil ?? 0) || 0
    return {
      ...c,
      coolingUntil: modelUntil,
      channelCoolingUntil: channelUntil,
      cooling: modelUntil > now || channelUntil > now,
      coolingScope: channelUntil > now && channelUntil >= modelUntil ? 'channel'
        : modelUntil > now ? 'model' : null,
    }
  })
}

/** 全部冷却时给 all_cooling_down 文案用的最早恢复时间 (006). */
export function coolingSummary(candidates, now = Date.now()) {
  const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && typeof c === 'object' && c.id)
  const untilOf = (c) => Math.max(Number(c.coolingUntil) || 0, Number(c.channelCoolingUntil) || 0)
  const cooling = list.filter((c) => untilOf(c) > now || c.healthState === 'cooling')
  const recoveries = cooling.map(untilOf).filter((u) => u > now)
  return {
    total: list.length,
    cooling: cooling.length,
    allCooling: list.length > 0 && cooling.length === list.length,
    earliestRecoveryAt: recoveries.length > 0 ? Math.min(...recoveries) : null,
  }
}

/** 账号归因记录 (006): 只记 accountTag 供轨迹, 不触发账号级冷却. */
export function accountAttribution({ channel = '', model = '', accountTag = '', reason = '', at = Date.now() } = {}) {
  return {
    channel: String(channel ?? ''), model: String(model ?? ''),
    accountTag: String(accountTag ?? ''), reason: String(reason ?? ''), at,
    scope: 'attribution_only',
  }
}

/** XIOM-P0-009: 标签是否可进自动路由 (默认安全, manual_only 永不可). */
export function riskTagAutoEligible(riskTag, allowAutoOverride = false) {
  const tag = riskTag ?? 'terms_unverified'
  if (tag === 'manual_only') return false
  if (AUTO_SAFE_TAGS.includes(tag)) return true
  return allowAutoOverride === true
}

/* ---- XIOM-P0-015/016 软评分 -------------------------------------------------
 * 六因素 quality/health/latency/cost/quota/affinity, 归一 100, breakdown
 * 可解释。D3: 质量=静态分档+工具验证; D2: 额度未知=中性 50+quotaUnknown,
 * 不把未知当充足。subscription/free 复用 auto 权重 (清单 015). */
export const ALIAS_WEIGHTS = {
  auto: { quality: 30, health: 25, latency: 15, cost: 15, quota: 10, affinity: 5 },
  coding: { quality: 40, health: 20, latency: 10, cost: 10, quota: 10, affinity: 10 },
  fast: { quality: 15, health: 25, latency: 35, cost: 10, quota: 10, affinity: 5 },
  cheap: { quality: 15, health: 20, latency: 10, cost: 40, quota: 10, affinity: 5 },
  subscription: { quality: 30, health: 25, latency: 15, cost: 15, quota: 10, affinity: 5 },
  free: { quality: 30, health: 25, latency: 15, cost: 15, quota: 10, affinity: 5 },
}

const clamp100 = (v) => Math.max(0, Math.min(100, Number(v) || 0))

/** 静态质量分档 0-5 (D3): 显式 qualityTier 优先, 否则按模型名启发, 未知=2. */
export function qualityTierOf(candidate) {
  const explicit = Number(candidate?.qualityTier)
  if (Number.isFinite(explicit) && candidate?.qualityTier !== null && candidate?.qualityTier !== undefined) {
    return Math.max(0, Math.min(5, Math.round(explicit)))
  }
  const id = String(candidate?.id ?? '').toLowerCase()
  if (/(opus|gpt-5\.5|o3|o4|ultra|max(?![a-z])|pro(?![a-z]))/.test(id) && !/mini|flash|lite|nano|small/.test(id)) return 5
  if (/(sonnet|gpt-5|qwen3|deepseek-v4|large)/.test(id) && !/mini|flash|lite/.test(id)) return 4
  if (/(haiku|mini|flash|plus|turbo)/.test(id)) return 3
  if (/(lite|nano|small|7b|8b|9b)/.test(id)) return 1
  return 2
}

function factorScores(c, peers, now = Date.now()) {
  const tier = qualityTierOf(c)
  let quality = tier * 20
  if (c.supportsTools === true) quality = clamp100(quality + 8)
  else if (c.supportsTools === false) quality = clamp100(quality - 15)
  /* unknown tool support: no bonus, no penalty — unknown is not failure (016). */

  let health
  if (c.healthState === 'ok') health = 95
  else if (c.healthState === 'failing') health = 35
  else if (c.healthState === 'cooling' || c.healthState === 'dead') health = 0
  else health = 60
  const samples = Number(c.okCount || 0) + Number(c.failCount || 0)
  if (samples >= 5 && Number.isFinite(Number(c.successRate))) health = clamp100(Number(c.successRate) * 100)
  else if (samples >= 5) health = clamp100((Number(c.okCount || 0) / samples) * 100)
  /* 039: 验证超 7 天降权 (健康因子打八五折) 并在结果上标 verificationExpired. */
  const freshness = Number(c.lastVerifiedAt) > 0 ? verificationFreshness(c.lastVerifiedAt, now) : null
  const verificationExpired = freshness?.expired === true
  if (verificationExpired) health = clamp100(health * 0.85)

  const ttfb = Number(c.ttfbMs)
  /* 无样本: 中位先验 50 并标 sampleInsufficient (016), 不伪造快慢. */
  const latencyKnown = Number.isFinite(ttfb) && ttfb > 0
  const latency = latencyKnown ? clamp100(100 - 28 * Math.log10(Math.max(1, ttfb / 100))) : 50

  const costs = peers.map((p) => Number(p.estimatedCost)).filter((v) => Number.isFinite(v) && v >= 0)
  let cost
  if (c.costBasis === 'subscription' || c.costBasis === 'free') cost = 90
  else if (Number.isFinite(Number(c.estimatedCost)) && c.estimatedCost !== null && costs.length > 0) {
    const min = Math.min(...costs); const max = Math.max(...costs)
    cost = max === min ? 80 : clamp100(100 - ((Number(c.estimatedCost) - min) / (max - min)) * 90)
  } else cost = 40 /* 价格未知: 低于已知价, 高于最贵 — 不奖励未知. */

  const quotaRatio = Number(c.quotaRemainingRatio)
  const quotaKnown = Number.isFinite(quotaRatio) && c.quotaRemainingRatio !== null && c.quotaRemainingRatio !== undefined
  const quota = quotaKnown ? clamp100(quotaRatio * 100) : 50

  let affinity = 50
  if (c.preferred === true) affinity = 100
  else if (Number.isFinite(Number(c.chainOrder))) affinity = clamp100(90 - Number(c.chainOrder) * 15)
  if (c.favorite === true) affinity = clamp100(affinity + 20)

  return {
    tier,
    factors: { quality, health, latency, cost, quota, affinity },
    quotaUnknown: !quotaKnown,
    sampleInsufficient: !latencyKnown,
    verificationExpired,
  }
}

/** 软评分排序: 同分依次健康→TTFT→链顺序→id (017 的可复现部分提前固化). */
export function scoreCandidates(candidates, { alias = 'auto', weights = null, now = Date.now() } = {}) {
  const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && typeof c === 'object' && c.id)
  const w = weights ?? ALIAS_WEIGHTS[alias] ?? ALIAS_WEIGHTS.auto
  const totalW = Object.values(w).reduce((a, b) => a + b, 0) || 100
  const scored = list.map((c) => {
    const { tier, factors, quotaUnknown, sampleInsufficient, verificationExpired } = factorScores(c, list, now)
    const breakdown = {}
    let score = 0
    for (const [k, weight] of Object.entries(w)) {
      breakdown[k] = Math.round(factors[k] * 10) / 10
      score += (factors[k] * weight) / totalW
    }
    return { ...c, qualityTier: tier, score: Math.round(score * 100) / 100, breakdown, quotaUnknown, sampleInsufficient, verificationExpired }
  })
  scored.sort((a, b) =>
    b.score - a.score
    || b.breakdown.health - a.breakdown.health
    || (Number(a.ttfbMs) || Infinity) - (Number(b.ttfbMs) || Infinity)
    || (Number(a.chainOrder) || 0) - (Number(b.chainOrder) || 0)
    || String(a.id).localeCompare(String(b.id)))
  return scored
}

/** 017 粘性键: keyId+alias+user/previous_response_id 哈希; 无会话标识返回 null (不粘性), 永不用 prompt 内容. */
export function stickyKeyOf({ keyId = '', alias = '', user = '', previousResponseId = '' } = {}) {
  const session = String(user ?? '').trim() || String(previousResponseId ?? '').trim()
  if (session === '') return null
  return createHash('sha256').update([String(keyId ?? ''), String(alias ?? ''), session].join('\n')).digest('hex')
}

/**
 * 别名计划: 硬过滤 → 降级门槛 (D4) → 软评分。
 * allowDowngrade=false 只留最高档; 否则低于 downgradeMinTier 的先排除,
 * 全低于门槛时保留并标 degraded (不静默假装同档).
 */
export function planAliasCandidates(candidates, opts = {}) {
  const { alias = 'auto', guardrails = {}, aliasConfig = {}, needsTools = false, needsVision = false, needsJsonSchema = false, requestProfile = null,
    estimatedInputTokens = null, now = Date.now(), stickyCandidateId = '' } = opts
  const { kept, skipped } = filterCandidates(candidates, { alias, guardrails, needsTools, needsVision, needsJsonSchema, requestProfile, estimatedInputTokens, now })
  const tiered = kept.map((c) => ({ ...c, qualityTier: qualityTierOf(c) }))
  let pool = tiered
  const extraSkipped = []
  if (tiered.length > 0) {
    const maxTier = Math.max(...tiered.map((c) => c.qualityTier))
    if (aliasConfig.allowDowngrade === false) {
      pool = tiered.filter((c) => c.qualityTier === maxTier)
      for (const c of tiered) if (c.qualityTier !== maxTier) extraSkipped.push({ id: c.id, channel: c.channel ?? '', reason: SKIP.downgradeDisabled })
    } else {
      const minTier = Number.isFinite(Number(aliasConfig.downgradeMinTier)) ? Number(aliasConfig.downgradeMinTier) : 1
      const above = tiered.filter((c) => c.qualityTier >= minTier)
      if (above.length > 0) {
        pool = above
        for (const c of tiered) if (c.qualityTier < minTier) extraSkipped.push({ id: c.id, channel: c.channel ?? '', reason: SKIP.belowDowngradeFloor })
      }
    }
  }
  const maxTier = pool.length > 0 ? Math.max(...pool.map((c) => c.qualityTier)) : 0
  let ranked = scoreCandidates(pool, { alias, now }).map((c) => ({ ...c, degraded: c.qualityTier < maxTier }))
  /* 017 粘性: 上次成功候选仍在硬过滤/降级门槛内才提前, 不绕过滤护栏; 已失效则自然解除. */
  if (stickyCandidateId) {
    const at = ranked.findIndex((c) => c.id === stickyCandidateId)
    if (at > 0) ranked = [{ ...ranked[at], sticky: true }, ...ranked.filter((_, i) => i !== at)]
    else if (at === 0) ranked = [{ ...ranked[0], sticky: true }, ...ranked.slice(1)]
  }
  return { ranked, skipped: [...skipped, ...extraSkipped], candidateCount: (candidates ?? []).length }
}
