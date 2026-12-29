import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/*
 * routing-config.mjs — XIOM-owned routing configuration sidecar (routing.json).
 *
 * settings.json belongs to the pool and is rewritten wholesale, so intent-alias
 * guardrails, channel risk metadata and per-key budgets live here instead,
 * next to catalog.json / upstreams.json in the XIOM data directory.
 * Decisions D1-D8 (2026-12-22): paid fallback off by default, unknown price
 * fails closed, subscription/free aliases never fall back to paid channels.
 */

export const INTENT_ALIASES = ['auto', 'coding', 'fast', 'cheap', 'subscription', 'free', 'vision']
export const RISK_TAGS = ['official_api', 'subscription_login', 'free_tier', 'terms_unverified', 'avoid_auto', 'manual_only']
/* Tags that may enter automatic routing without a manual override (spec §9). */
export const AUTO_SAFE_TAGS = ['official_api', 'subscription_login', 'free_tier']

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const bool = (v, dflt) => (typeof v === 'boolean' ? v : dflt)
const money = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 && v !== null && v !== '' ? Number(v) : null)

export function defaultGuardrails() {
  return {
    allowPaidFallback: false,
    maxCostPerRequest: null,
    maxCostPerDay: null,
    currency: 'CNY',
    unknownPricePolicy: 'fail_closed',
    countSubscriptionAsCost: false,
  }
}

function normalizeGuardrails(raw, base = defaultGuardrails()) {
  const src = isObj(raw) ? raw : {}
  const policy = ['fail_closed', 'allow', 'ask'].includes(src.unknownPricePolicy) ? src.unknownPricePolicy : base.unknownPricePolicy
  return {
    ...src,
    allowPaidFallback: bool(src.allowPaidFallback, base.allowPaidFallback),
    maxCostPerRequest: src.maxCostPerRequest === undefined ? base.maxCostPerRequest : money(src.maxCostPerRequest),
    maxCostPerDay: src.maxCostPerDay === undefined ? base.maxCostPerDay : money(src.maxCostPerDay),
    currency: typeof src.currency === 'string' && src.currency !== '' ? src.currency.slice(0, 8) : base.currency,
    unknownPricePolicy: policy,
    countSubscriptionAsCost: bool(src.countSubscriptionAsCost, base.countSubscriptionAsCost),
  }
}

function defaultAlias(name) {
  return {
    enabled: true,
    /* Hard rule (spec §5): subscription/free never land on a paid channel. */
    allowPaidFallback: false,
    maxCostPerRequest: null,
    maxCostPerDay: null,
    allowDowngrade: true,
    /* D4: coding downgrades need a higher quality floor than the rest. */
    downgradeMinTier: name === 'coding' ? 3 : 1,
  }
}

function normalizeAlias(name, raw) {
  const base = defaultAlias(name)
  const src = isObj(raw) ? raw : {}
  const out = {
    ...src,
    enabled: bool(src.enabled, base.enabled),
    allowPaidFallback: bool(src.allowPaidFallback, base.allowPaidFallback),
    maxCostPerRequest: src.maxCostPerRequest === undefined ? base.maxCostPerRequest : money(src.maxCostPerRequest),
    maxCostPerDay: src.maxCostPerDay === undefined ? base.maxCostPerDay : money(src.maxCostPerDay),
    allowDowngrade: bool(src.allowDowngrade, base.allowDowngrade),
    downgradeMinTier: Number.isFinite(Number(src.downgradeMinTier)) && src.downgradeMinTier !== undefined
      ? Math.max(0, Math.round(Number(src.downgradeMinTier))) : base.downgradeMinTier,
  }
  if (name === 'subscription' || name === 'free') out.allowPaidFallback = false
  return out
}

/* Capability verification levels (XIOM-P0-004/037): unknown is not support. */
export const CAPABILITY_KEYS = ['modelList', 'minimalRequest', 'toolCall', 'streaming', 'image']

function normalizeCapabilities(raw) {
  const src = isObj(raw) ? raw : {}
  const out = { ...src }
  for (const key of CAPABILITY_KEYS) {
    const v = src[key]
    out[key] = isObj(v)
      ? { status: ['verified', 'failed', 'unknown'].includes(v.status) ? v.status : 'unknown',
          verifiedAt: Number.isFinite(Number(v.verifiedAt)) && Number(v.verifiedAt) > 0 ? Number(v.verifiedAt) : null }
      : { status: v === true ? 'verified' : v === false ? 'failed' : 'unknown', verifiedAt: null }
  }
  return out
}

export function normalizeChannelMeta(raw) {
  const src = isObj(raw) ? raw : {}
  const riskBasis = typeof src.riskBasis === 'string' ? src.riskBasis : ''
  let riskTag = RISK_TAGS.includes(src.riskTag) ? src.riskTag : 'terms_unverified'
  /* XIOM-P0-004: 无依据不得标 official_api — downgrade, never upgrade. */
  if (riskTag === 'official_api' && riskBasis.trim() === '') riskTag = 'terms_unverified'
  return {
    ...src,
    /* No evidence, no official_api claim: unknown channels start unverified
       and therefore stay out of automatic routing (spec §9). */
    riskTag,
    riskBasis,
    /* 034: 最近核实日期与依据分开存; 无日期写 null, UI 明示未知不编造. */
    riskCheckedAt: Number.isFinite(Number(src.riskCheckedAt)) && Number(src.riskCheckedAt) > 0 ? Number(src.riskCheckedAt) : null,
    /* 037: 通过的验证级别组合 (model_list/minimal_request/tool_call/streaming). */
    verifyMethod: Array.isArray(src.verifyMethod)
      ? src.verifyMethod.filter((l) => ['model_list', 'minimal_request', 'tool_call', 'streaming'].includes(l)) : [],
    allowAutoOverride: riskTag === 'manual_only' ? false : bool(src.allowAutoOverride, false),
    lastVerifiedAt: Number.isFinite(Number(src.lastVerifiedAt)) && Number(src.lastVerifiedAt) > 0 ? Number(src.lastVerifiedAt) : null,
    /* 分开存储: 能力验证 / 健康统计 / 风险标签互不冒充 (004). */
    capabilities: normalizeCapabilities(src.capabilities),
    healthStats: isObj(src.healthStats)
      ? { success: Math.max(0, Math.round(Number(src.healthStats.success) || 0)),
          failure: Math.max(0, Math.round(Number(src.healthStats.failure) || 0)),
          lastOkAt: Number.isFinite(Number(src.healthStats.lastOkAt)) && Number(src.healthStats.lastOkAt) > 0 ? Number(src.healthStats.lastOkAt) : null,
          lastFailAt: Number.isFinite(Number(src.healthStats.lastFailAt)) && Number(src.healthStats.lastFailAt) > 0 ? Number(src.healthStats.lastFailAt) : null }
      : { success: 0, failure: 0, lastOkAt: null, lastFailAt: null },
  }
}

export function normalizeAudit(raw) {
  return (Array.isArray(raw) ? raw : []).filter(isObj).map((e) => ({
    at: Number.isFinite(Number(e.at)) ? Number(e.at) : null,
    channel: String(e.channel ?? ''),
    field: String(e.field ?? 'riskTag'),
    from: e.from ?? null,
    to: e.to ?? null,
    actor: String(e.actor ?? 'user'),
  })).filter((e) => e.channel !== '')
}

export function defaultRoutingConfig() {
  const aliases = {}
  for (const name of INTENT_ALIASES) aliases['xiom/' + name] = defaultAlias(name)
  return {
    version: 1,
    aliases,
    guardrails: { global: defaultGuardrails(), perKey: {}, perAlias: {} },
    channelMeta: {},
    /* 标签变更审计 (004): 时间/渠道/原标签/新标签/操作者. */
    audit: [],
    /* 用户自填价格 (008, D1 长尾): prices.mjs createPriceTable 消费. */
    prices: [],
    /* XIOM-P0-025 功能开关: 异常时关回显式模型/旧路由链, 不静默改道. */
    features: { intentAliases: true, responseHeaders: true },
    /* 040: 自动验证默认关; 开启后每日至多一次, 可关闭. 手动验证不受此限. */
    verify: { autoDaily: false, lastAutoVerifyAt: null, lastManualVerifyAt: null },
  }
}

/** Merge a parsed document over defaults; unknown fields survive for forward compat. */
export function normalizeRoutingConfig(raw) {
  const src = isObj(raw) ? raw : {}
  const out = { ...src, ...defaultRoutingConfig() }
  out.version = Number.isFinite(Number(src.version)) && Number(src.version) > 0 ? Math.round(Number(src.version)) : 1
  const rawAliases = isObj(src.aliases) ? src.aliases : {}
  for (const name of INTENT_ALIASES) {
    out.aliases['xiom/' + name] = normalizeAlias(name, rawAliases['xiom/' + name] ?? rawAliases[name])
  }
  for (const [key, value] of Object.entries(rawAliases)) {
    if (!(key in out.aliases)) out.aliases[key] = value
  }
  const g = isObj(src.guardrails) ? src.guardrails : {}
  /* keyGuardrails accepted as an input alias for guardrails.perKey. */
  const perKeyRaw = { ...(isObj(src.keyGuardrails) ? src.keyGuardrails : {}), ...(isObj(g.perKey) ? g.perKey : {}) }
  /* perKey/perAlias are partial overrides: absent fields must not drag the
     strictest-wins merge to defaults the user never set. */
  const partial = (v) => {
    const src = isObj(v) ? v : {}
    const out = { ...src }
    if (typeof src.allowPaidFallback !== 'boolean') delete out.allowPaidFallback
    if (src.maxCostPerRequest !== undefined) out.maxCostPerRequest = money(src.maxCostPerRequest)
    if (src.maxCostPerDay !== undefined) out.maxCostPerDay = money(src.maxCostPerDay)
    if (!['fail_closed', 'allow', 'ask'].includes(src.unknownPricePolicy)) delete out.unknownPricePolicy
    if (typeof src.countSubscriptionAsCost !== 'boolean') delete out.countSubscriptionAsCost
    if (typeof src.currency !== 'string' || src.currency === '') delete out.currency
    else out.currency = src.currency.slice(0, 8)
    return out
  }
  out.guardrails = {
    global: normalizeGuardrails(g.global),
    perKey: Object.fromEntries(Object.entries(perKeyRaw).map(([k, v]) => [k, partial(v)])),
    perAlias: Object.fromEntries(Object.entries(isObj(g.perAlias) ? g.perAlias : {}).map(([k, v]) => [k, partial(v)])),
  }
  delete out.keyGuardrails
  out.channelMeta = Object.fromEntries(
    Object.entries(isObj(src.channelMeta) ? src.channelMeta : {}).map(([k, v]) => [k, normalizeChannelMeta(v)]),
  )
  out.audit = normalizeAudit(src.audit)
  out.prices = Array.isArray(src.prices) ? src.prices.filter(isObj) : []
  const f = isObj(src.features) ? src.features : {}
  out.features = {
    intentAliases: bool(f.intentAliases, src.aliases?.enabled !== false),
    responseHeaders: bool(f.responseHeaders, true),
  }
  const vf = isObj(src.verify) ? src.verify : {}
  const tsOrNull = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null)
  out.verify = {
    autoDaily: bool(vf.autoDaily, false),
    lastAutoVerifyAt: tsOrNull(vf.lastAutoVerifyAt),
    lastManualVerifyAt: tsOrNull(vf.lastManualVerifyAt),
  }
  return out
}

/**
 * Strictest-wins merge of global / per-key / per-alias guardrails (spec §6):
 * paid fallback is off if any layer says off; money caps take the minimum set.
 */
export function effectiveGuardrails(config, { alias = '', keyId = '' } = {}) {
  /* 便捷入口：拿未规范化的文档调用（测试、一次性脚本）。每次都会整份规范化。 */
  return effectiveGuardrailsOf(normalizeRoutingConfig(config), { alias, keyId })
}

/** Same merge over a document that is ALREADY normalized.
 *
 *  The gateway asks for guardrails on every alias request; re-normalizing the whole document
 *  (aliases, channel metadata, the 500-entry audit, prices) per request was pure waste. The
 *  stored document is normalized by load()/update(), so the hot path uses this one. */
export function effectiveGuardrailsOf(cfg, { alias = '', keyId = '' } = {}) {
  const layers = [cfg.guardrails.global]
  if (keyId && cfg.guardrails.perKey[keyId]) layers.push(cfg.guardrails.perKey[keyId])
  const aliasKey = alias.startsWith('xiom/') ? alias : 'xiom/' + alias
  if (cfg.guardrails.perAlias[aliasKey]) layers.push(cfg.guardrails.perAlias[aliasKey])
  const aliasCfg = cfg.aliases[aliasKey]
  const cap = (field) => {
    const set = layers.map((l) => l[field]).filter((v) => v !== null && v !== undefined)
    if (aliasCfg && aliasCfg[field] !== null && aliasCfg[field] !== undefined) set.push(aliasCfg[field])
    return set.length === 0 ? null : Math.min(...set)
  }
  const name = aliasKey.slice(5)
  /* XIOM-P0-007 currency: 层间币种不一致时金额不可比 — 不换算冒充,
     标 currencyMismatch 并强制 fail_closed, 上限仍取最小数值供轨迹展示. */
  const currencies = [...new Set(layers.map((l) => l.currency).filter(Boolean))]
  const currencyMismatch = currencies.length > 1
  return {
    allowPaidFallback: name === 'subscription' || name === 'free'
      ? false
      : layers.every((l) => l.allowPaidFallback !== false) && layers[0].allowPaidFallback === true
        && (aliasCfg ? aliasCfg.allowPaidFallback === true : true),
    maxCostPerRequest: cap('maxCostPerRequest'),
    maxCostPerDay: cap('maxCostPerDay'),
    currency: cfg.guardrails.global.currency,
    currencyMismatch,
    unknownPricePolicy: currencyMismatch || layers.some((l) => l.unknownPricePolicy === 'fail_closed')
      ? 'fail_closed' : (layers.map((l) => l.unknownPricePolicy).filter(Boolean).pop() ?? 'fail_closed'),
    countSubscriptionAsCost: layers.some((l) => l.countSubscriptionAsCost === true),
  }
}

/** 生效护栏摘要, 供 M3 轨迹 guardrail 字段直接落账 (007). */
export function guardrailSummary(effective) {
  const e = isObj(effective) ? effective : {}
  return {
    allowPaidFallback: e.allowPaidFallback === true,
    maxCostPerRequest: e.maxCostPerRequest ?? null,
    maxCostPerDay: e.maxCostPerDay ?? null,
    currency: e.currency ?? 'CNY',
    currencyMismatch: e.currencyMismatch === true,
    unknownPricePolicy: e.unknownPricePolicy ?? 'fail_closed',
    countSubscriptionAsCost: e.countSubscriptionAsCost === true,
  }
}

/** 025 诊断摘要: 只带开关/护栏/标签状态, 不带密钥、prompt、perKey 标识与 riskBasis 原文. */
export function routingDiagnosticsSummary(raw) {
  const cfg = normalizeRoutingConfig(raw)
  const aliases = {}
  for (const name of INTENT_ALIASES) aliases['xiom/' + name] = cfg.aliases['xiom/' + name]?.enabled !== false
  const channels = Object.entries(cfg.channelMeta).map(([channel, meta]) => ({
    channel, riskTag: meta.riskTag, allowAutoOverride: meta.allowAutoOverride,
    riskCheckedAt: meta.riskCheckedAt, hasRiskBasis: meta.riskBasis.trim() !== '',
    lastVerifiedAt: meta.lastVerifiedAt, verifyMethod: [...meta.verifyMethod],
    capabilities: Object.fromEntries(Object.entries(meta.capabilities ?? {}).map(([k, v]) => [k, v?.status ?? 'unknown'])),
  }))
  return {
    version: cfg.version,
    features: { ...cfg.features },
    aliases,
    guardrails: {
      global: guardrailSummary({ ...cfg.guardrails.global, currencyMismatch: false }),
      perAlias: Object.fromEntries(Object.entries(cfg.guardrails.perAlias).map(([k, v]) => [k, { ...v }])),
      perKeyCount: Object.keys(cfg.guardrails.perKey).length,
    },
    channels,
    /* 043: 审计记录入诊断包 (只含时间/渠道/字段/原值/新值/操作者, 无密钥/prompt/riskBasis 原文). */
    audit: cfg.audit.map((e) => ({ ...e })),
    auditEntries: cfg.audit.length,
    verify: { ...cfg.verify },
    userPrices: cfg.prices.length,
  }
}

export function createRoutingConfig({ file, dataDir, log = () => {} } = {}) {
  const path = String(file ?? (dataDir ? join(String(dataDir), 'routing.json') : ''))
  let doc = defaultRoutingConfig()

  function load() {
    if (path === '' || !existsSync(path)) return doc
    let raw = ''
    try { raw = readFileSync(path, 'utf8') } catch { return doc }
    try {
      doc = normalizeRoutingConfig(JSON.parse(raw))
    } catch {
      /* Same contract as catalog.json: keep the broken bytes, start from defaults. */
      try { writeFileSync(path + '.broken', raw) } catch { /* ignore */ }
      log('routing config was unreadable, starting from defaults')
      doc = defaultRoutingConfig()
    }
    return doc
  }

  function save() {
    if (path === '') return false
    try {
      mkdirSync(dirname(path), { recursive: true })
      const tmp = path + '.tmp'
      writeFileSync(tmp, JSON.stringify(doc, null, 2))
      renameSync(tmp, path)
      return true
    } catch (error) {
      log('routing config save failed: ' + String(error?.message ?? error))
      return false
    }
  }

  load()

  return {
    file: path,
    get: () => doc,
    reload: load,
    save,
    /** Shallow-merge a patch over the current document, normalize, persist atomically. */
    update(patch = {}) {
      const src = isObj(patch) ? patch : {}
      doc = normalizeRoutingConfig({
        ...doc,
        ...src,
        aliases: { ...doc.aliases, ...(isObj(src.aliases) ? src.aliases : {}) },
        guardrails: {
          global: { ...doc.guardrails.global, ...(isObj(src.guardrails?.global) ? src.guardrails.global : {}) },
          perKey: { ...doc.guardrails.perKey, ...(isObj(src.guardrails?.perKey) ? src.guardrails.perKey : {}) },
          perAlias: { ...doc.guardrails.perAlias, ...(isObj(src.guardrails?.perAlias) ? src.guardrails.perAlias : {}) },
        },
        channelMeta: { ...doc.channelMeta, ...(isObj(src.channelMeta) ? src.channelMeta : {}) },
        audit: Array.isArray(src.audit) ? src.audit : doc.audit,
        prices: Array.isArray(src.prices) ? src.prices : doc.prices,
        features: { ...doc.features, ...(isObj(src.features) ? src.features : {}) },
        verify: { ...doc.verify, ...(isObj(src.verify) ? src.verify : {}) },
      })
      save()
      return doc
    },
    aliasConfig(name) {
      const key = String(name ?? '').startsWith('xiom/') ? String(name) : 'xiom/' + String(name ?? '')
      return doc.aliases[key] ?? null
    },
    channelMetaOf(channelId) {
      return doc.channelMeta[String(channelId ?? '')] ?? normalizeChannelMeta(null)
    },
    /**
     * XIOM-P0-004: 写渠道元数据, riskTag / allowAutoOverride 变更写审计.
     * manual_only 不可开启自动路由 (009), official_api 无依据降级.
     */
    setChannelMeta(channelId, patch = {}, { actor = 'user', now = Date.now() } = {}) {
      const id = String(channelId ?? '')
      if (id === '') return null
      const before = this.channelMetaOf(id)
      const after = normalizeChannelMeta({ ...before, ...(isObj(patch) ? patch : {}) })
      const entries = []
      if (after.riskTag !== before.riskTag) {
        entries.push({ at: now, channel: id, field: 'riskTag', from: before.riskTag, to: after.riskTag, actor })
      }
      if (after.allowAutoOverride !== before.allowAutoOverride) {
        entries.push({ at: now, channel: id, field: 'allowAutoOverride', from: before.allowAutoOverride, to: after.allowAutoOverride, actor })
      }
      doc = normalizeRoutingConfig({
        ...doc,
        channelMeta: { ...doc.channelMeta, [id]: after },
        audit: [...doc.audit, ...entries].slice(-500),
      })
      save()
      return doc.channelMeta[id]
    },
    /**
     * 池子里的渠道就是用户自己登录的账号 —— 它们属于 subscription_login，但默认元数据把它们
     * 当 terms_unverified，于是 /v1/models 顶上那六个 xiom/* 别名一个候选都没有（实测
     * xiom/auto 恒 503 risk_excluded）。渠道第一次被看到时补上标签；用户自己写过标签或自动
     * 开关的渠道原样不动，返回本次新标记的渠道名。
     */
    ensureLoginTags(channels, { actor = 'system', basis = 'XIOM 自动标记：本机登录的池子账号' } = {}) {
      const list = Array.isArray(channels) ? channels : []
      const userTagged = new Set((doc.audit ?? [])
        .filter((e) => e.field === 'riskTag' || e.field === 'allowAutoOverride')
        .map((e) => String(e.channel ?? '')))
      const nextMeta = { ...doc.channelMeta }
      const entries = []
      const tagged = []
      for (const raw of list) {
        const id = String(raw ?? '')
        if (id === '' || userTagged.has(id)) continue
        const before = nextMeta[id] ?? normalizeChannelMeta(null)
        /* 已经有依据或已被标成别的可自动路由标签：不覆盖。 */
        if (before.riskTag !== 'terms_unverified' || String(before.riskBasis ?? '') !== '') continue
        const after = normalizeChannelMeta({ ...before, riskTag: 'subscription_login', riskBasis: basis })
        nextMeta[id] = after
        entries.push({ at: Date.now(), channel: id, field: 'riskTag', from: before.riskTag, to: after.riskTag, actor })
        tagged.push(id)
      }
      if (tagged.length === 0) return []
      doc = normalizeRoutingConfig({ ...doc, channelMeta: nextMeta, audit: [...doc.audit, ...entries].slice(-500) })
      save()
      return tagged
    },
    auditLog: () => [...doc.audit],
    /**
     * 037/038: 记录一次验证/真实成功证据. 只更新能力与 lastVerifiedAt,
     * 不写风险审计 (审计只记标签与自动开关变更, 036).
     */
    noteVerified(channelId, { capabilities = null, verifyMethod = null, at = Date.now(), refresh = true } = {}) {
      const id = String(channelId ?? '')
      if (id === '') return null
      const before = this.channelMetaOf(id)
      const mergedCaps = { ...before.capabilities }
      if (isObj(capabilities)) {
        for (const [k, v] of Object.entries(capabilities)) {
          if (isObj(v) && ['verified', 'failed', 'unknown'].includes(v.status)) {
            mergedCaps[k] = { status: v.status, verifiedAt: v.status === 'unknown' ? (mergedCaps[k]?.verifiedAt ?? null) : at }
          }
        }
      }
      doc = normalizeRoutingConfig({
        ...doc,
        channelMeta: { ...doc.channelMeta, [id]: { ...before, capabilities: mergedCaps,
          lastVerifiedAt: refresh ? at : before.lastVerifiedAt, verifyMethod: Array.isArray(verifyMethod) ? verifyMethod : before.verifyMethod } },
      })
      save()
      return doc.channelMeta[id]
    },
    /* doc 在 load()/update() 里已经规范化，热路径不再重复整份规范一次。 */
    effectiveGuardrails: (opts) => effectiveGuardrailsOf(doc, opts),
  }
}
