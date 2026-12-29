/*
 * channel-health.mjs — XIOM P0 M4 (034-043) pure logic: risk-tag presentation,
 * graded verification, channel health, verification expiry, verify cost
 * control, audit export and the security posture summary.
 *
 * Honesty rules that run through this file (spec §9/§10, D2/D8):
 *  - Unknown is written as unknown. Subscription quota and its reset time
 *    have no data source, so they are always { known:false } here — never
 *    estimated from the ledger and dressed up as a vendor figure.
 *  - "Not verified" and "verification failed" are different states.
 *  - Risk/health are never conveyed by colour alone: every view carries a
 *    Chinese text label (accessibility, 034).
 */
import { AUTO_SAFE_TAGS, normalizeChannelMeta } from './routing-config.mjs'

export const DAY_MS = 86400000
export const VERIFY_EXPIRE_DAYS = 7
export const VERIFY_STALE_DAYS = 30
export const MIN_SUCCESS_SAMPLES = 5

/* ---- 034 risk tags ------------------------------------------------------ */
export const RISK_TAG_INFO = {
  official_api: { label: '官方 API', note: '用户自带 Key，条款明确，默认可进自动路由' },
  subscription_login: { label: '订阅登录', note: '用户自有订阅账号登录，默认可进自动路由' },
  free_tier: { label: '免费层', note: '条款明确允许的免费额度，默认可进自动路由（受护栏约束）' },
  terms_unverified: { label: '条款未确认', note: '未核实条款前默认不进自动路由' },
  avoid_auto: { label: '不建议自动路由', note: '已知条款或封号风险较高，默认不进自动路由' },
  manual_only: { label: '仅手动指定', note: '只能显式选模型/渠道时使用，不提供自动开启' },
}

const dateLabel = (at) => {
  const n = Number(at)
  if (!Number.isFinite(n) || n <= 0) return null
  const d = new Date(n)
  const p = (v) => String(v).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

/** 034: one channel's risk presentation — text label + checked date, not colour. */
export function riskTagView(rawMeta, now = Date.now()) {
  const meta = normalizeChannelMeta(rawMeta)
  const info = RISK_TAG_INFO[meta.riskTag] ?? RISK_TAG_INFO.terms_unverified
  const autoEligible = meta.riskTag !== 'manual_only'
    && (AUTO_SAFE_TAGS.includes(meta.riskTag) || meta.allowAutoOverride === true)
  const checkedAt = Number(meta.riskCheckedAt) > 0 ? Number(meta.riskCheckedAt) : null
  return {
    riskTag: meta.riskTag,
    label: info.label,
    note: info.note,
    autoEligible,
    allowAutoOverride: meta.allowAutoOverride === true,
    /* 035: manual_only never offers the switch; safe tags need no override. */
    canEnableAuto: meta.riskTag === 'terms_unverified' || meta.riskTag === 'avoid_auto',
    defaultNote: autoEligible
      ? (AUTO_SAFE_TAGS.includes(meta.riskTag) ? '默认可进 xiom/auto' : '已手动开启自动路由（有审计记录）')
      : '默认不进 xiom/auto',
    riskCheckedAt: checkedAt,
    riskCheckedLabel: checkedAt === null ? '核实日期未知' : '核实于 ' + dateLabel(checkedAt),
    hasBasis: typeof meta.riskBasis === 'string' && meta.riskBasis.trim() !== '',
    now,
  }
}

/** 035: the confirmation copy shown before enabling a risky channel. */
export function autoEnableConfirmText(channel, riskTag) {
  const label = RISK_TAG_INFO[riskTag]?.label ?? '条款未确认'
  return '渠道「' + String(channel ?? '') + '」的风险标签是「' + label + '」。'
    + '该渠道条款未经确认，自动路由可能导致账号受限。开启后它可能被 xiom/auto 选中，'
    + '这次开启会写入本地审计记录。是否继续？'
}

/* ---- 037 graded verification -------------------------------------------- */
export const VERIFY_LEVELS = ['model_list', 'minimal_request', 'tool_call', 'streaming']
export const VERIFY_LEVEL_INFO = {
  model_list: { label: '模型列表可达', proves: '只证明连通，不证明能推理' },
  minimal_request: { label: '最小请求', proves: '证明可推理' },
  tool_call: { label: '工具调用', proves: '证明工具调用可用' },
  streaming: { label: '流式输出', proves: '证明流式可用' },
}
const LEVEL_TO_CAPABILITY = {
  model_list: 'modelList', minimal_request: 'minimalRequest', tool_call: 'toolCall', streaming: 'streaming',
}
export const capabilityKeyOfLevel = (level) => LEVEL_TO_CAPABILITY[level] ?? null

/** Capability view: verified / failed / unknown stay distinct, each with its date. */
export function capabilitiesView(rawMeta) {
  const meta = normalizeChannelMeta(rawMeta)
  const out = {}
  for (const level of VERIFY_LEVELS) {
    const cap = meta.capabilities?.[LEVEL_TO_CAPABILITY[level]] ?? { status: 'unknown', verifiedAt: null }
    out[level] = {
      level,
      label: VERIFY_LEVEL_INFO[level].label,
      proves: VERIFY_LEVEL_INFO[level].proves,
      status: cap.status,
      statusLabel: cap.status === 'verified' ? '已验证' : cap.status === 'failed' ? '验证失败' : '未验证',
      verifiedAt: cap.verifiedAt ?? null,
      verifiedLabel: cap.verifiedAt ? dateLabel(cap.verifiedAt) : null,
    }
  }
  return out
}

/** verifyMethod = the levels that actually passed, in spec order. */
export function verifyMethodOf(rawMeta) {
  const meta = normalizeChannelMeta(rawMeta)
  const passed = VERIFY_LEVELS.filter(
    (level) => meta.capabilities?.[LEVEL_TO_CAPABILITY[level]]?.status === 'verified')
  return passed.length > 0 ? passed : (Array.isArray(meta.verifyMethod) ? meta.verifyMethod.filter((l) => VERIFY_LEVELS.includes(l)) : [])
}

/* ---- 039 verification expiry -------------------------------------------- */
/**
 * Freshness of lastVerifiedAt. Never verified is its own state, not "expired
 * 999 days ago". Boundaries are strict-greater: exactly 7d is still fresh,
 * exactly 30d is expired-but-not-stale (039 unit boundaries).
 */
export function verificationFreshness(lastVerifiedAt, now = Date.now()) {
  const at = Number(lastVerifiedAt)
  if (!Number.isFinite(at) || at <= 0) {
    return { state: 'never', label: '未验证', ageDays: null, expired: false, stale: false, codingToolsEligible: false }
  }
  const ageMs = Math.max(0, now - at)
  const ageDays = Math.floor(ageMs / DAY_MS)
  if (ageMs > VERIFY_STALE_DAYS * DAY_MS) {
    return { state: 'stale', label: '验证已过期（超过 30 天）', ageDays, expired: true, stale: true, codingToolsEligible: false }
  }
  if (ageMs > VERIFY_EXPIRE_DAYS * DAY_MS) {
    return { state: 'expired', label: '验证已过期', ageDays, expired: true, stale: false, codingToolsEligible: true }
  }
  return { state: 'fresh', label: '验证有效', ageDays, expired: false, stale: false, codingToolsEligible: true }
}

/* ---- 038 health statistics ---------------------------------------------- */
export function median(values) {
  const list = (Array.isArray(values) ? values : [])
    .map(Number).filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b)
  if (list.length === 0) return null
  const mid = Math.floor(list.length / 2)
  return list.length % 2 === 1 ? list[mid] : Math.round((list[mid - 1] + list[mid]) / 2)
}

export const HEALTH_LEVEL_INFO = {
  healthy: '健康',
  degraded: '降级',
  cooldown: '冷却中',
  circuit_open: '熔断中',
  unknown: '未知',
}

/**
 * 038: health from real-traffic rows (verify-purpose rows excluded by the
 * caller or here) plus live breaker state. Sample-starved success rates are
 * null with the sample count shown — no fabricated percentage. Quota and
 * its reset are always unknown (D2): there is no data source.
 */
export function computeChannelHealth({ rows = [], meta = null, coolingUntil = 0, circuitOpen = false, now = Date.now() } = {}) {
  const windowStart = now - 7 * DAY_MS
  const real = (Array.isArray(rows) ? rows : []).filter(
    (r) => r && r.purpose !== 'verify' && Number(r.t) >= windowStart && Number(r.t) <= now)
  const verifyCalls = (Array.isArray(rows) ? rows : []).filter(
    (r) => r && r.purpose === 'verify' && Number(r.t) >= windowStart && Number(r.t) <= now).length
  const samples = real.length
  const successes = real.filter((r) => Number(r.status) > 0 && Number(r.status) < 400).length
  const sampleInsufficient = samples < MIN_SUCCESS_SAMPLES
  const successRate7d = sampleInsufficient ? null : Math.round((successes / samples) * 1000) / 1000
  const ttftP50Ms = median(real.map((r) => r.ttfbMs))
  const m = normalizeChannelMeta(meta)
  const freshness = verificationFreshness(m.lastVerifiedAt, now)
  let healthLevel = 'unknown'
  if (circuitOpen === true) healthLevel = 'circuit_open'
  else if (Number(coolingUntil) > now) healthLevel = 'cooldown'
  else if (!sampleInsufficient) healthLevel = successRate7d >= 0.9 ? 'healthy' : 'degraded'
  else if (samples > 0 || m.lastVerifiedAt !== null) healthLevel = successes === samples && samples > 0 ? 'healthy' : 'degraded'
  return {
    successRate7d,
    successRateLabel: sampleInsufficient
      ? '样本不足（近 7 天 ' + samples + ' 次真实请求）'
      : Math.round(successRate7d * 1000) / 10 + '%（近 7 天 ' + samples + ' 次）',
    sampleCount7d: samples,
    sampleInsufficient,
    ttftP50Ms,
    ttftLabel: ttftP50Ms === null ? '未知' : ttftP50Ms + ' ms',
    healthLevel,
    healthLabel: HEALTH_LEVEL_INFO[healthLevel],
    lastVerifiedAt: m.lastVerifiedAt,
    lastVerifiedLabel: m.lastVerifiedAt === null ? '未验证' : dateLabel(m.lastVerifiedAt),
    verifyMethod: verifyMethodOf(m),
    freshness,
    verifyCalls7d: verifyCalls,
    /* D2: no source exists — say so, never estimate from the ledger. */
    quota: { known: false, remainingLabel: '未知', resetAt: null, resetLabel: '未知（厂商未提供额度与重置时间）' },
  }
}

/** 034+037+038 combined channel card view for the settings UI / endpoints. */
export function channelView({ channel, meta = null, rows = [], models = [], coolingUntil = 0, circuitOpen = false, now = Date.now() } = {}) {
  return {
    channel: String(channel ?? ''),
    models: (Array.isArray(models) ? models : []).slice(0, 50),
    modelCount: Array.isArray(models) ? models.length : 0,
    risk: riskTagView(meta, now),
    capabilities: capabilitiesView(meta),
    health: computeChannelHealth({ rows, meta, coolingUntil, circuitOpen, now }),
  }
}

/* ---- 040 verify cost control -------------------------------------------- */
/**
 * Manual verification is always the user's explicit click. Automatic
 * verification is off by default, at most once per day when enabled, and
 * closable — verification must never silently burn quota.
 */
export function verifyDecision({ trigger = 'manual', autoDaily = false, lastAutoVerifyAt = null, now = Date.now() } = {}) {
  if (trigger !== 'auto') return { allowed: true, reason: 'manual' }
  if (autoDaily !== true) return { allowed: false, reason: 'auto_verify_disabled' }
  const last = Number(lastAutoVerifyAt)
  if (Number.isFinite(last) && last > 0 && now - last < DAY_MS) {
    return { allowed: false, reason: 'auto_verify_daily_limit', nextAllowedAt: last + DAY_MS }
  }
  return { allowed: true, reason: 'auto_daily_due' }
}

/* ---- 036 audit export ---------------------------------------------------- */
const auditRow = (e) => ({
  at: Number.isFinite(Number(e?.at)) ? Number(e.at) : null,
  channel: String(e?.channel ?? ''),
  field: String(e?.field ?? ''),
  from: e?.from ?? null,
  to: e?.to ?? null,
  actor: String(e?.actor ?? 'user'),
})
const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v)
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}
export function auditToCsv(entries) {
  const lines = ['at_iso,channel,field,from,to,actor']
  for (const raw of Array.isArray(entries) ? entries : []) {
    const e = auditRow(raw)
    lines.push([e.at === null ? '' : new Date(e.at).toISOString(), e.channel, e.field, e.from, e.to, e.actor].map(csvCell).join(','))
  }
  return lines.join('\n') + '\n'
}
export function auditToMarkdown(entries) {
  const lines = ['# XIOM 渠道风险审计记录', '', '| 时间 | 渠道 | 字段 | 原值 | 新值 | 操作者 |', '| --- | --- | --- | --- | --- | --- |']
  for (const raw of Array.isArray(entries) ? entries : []) {
    const e = auditRow(raw)
    const cell = (v) => String(v ?? '').replace(/\|/g, '\\|')
    lines.push('| ' + [e.at === null ? '' : new Date(e.at).toISOString(), e.channel, e.field, e.from, e.to, e.actor].map(cell).join(' | ') + ' |')
  }
  lines.push('', '只含标签与自动路由开关变更，不含密钥与 prompt。')
  return lines.join('\n') + '\n'
}

/* ---- 041 alias cards ------------------------------------------------------ */
export const ALIAS_CARDS = [
  { id: 'xiom/auto', label: '自动', desc: '质量、健康、延迟、成本综合评分；默认排除高风险渠道' },
  { id: 'xiom/coding', label: '编程', desc: '优先工具调用已验证的强模型；验证过期超过 30 天不进工具候选' },
  { id: 'xiom/fast', label: '快速', desc: '以近期首 Token 延迟与健康为主排序；无样本标样本不足' },
  { id: 'xiom/cheap', label: '省钱', desc: '以预估成本排序；价格未知默认不进候选（fail-closed）' },
  { id: 'xiom/subscription', label: '只用订阅', desc: '只走订阅登录渠道；额度用完直接报错，绝不落到付费 API' },
  { id: 'xiom/free', label: '只用免费', desc: '只走免费层渠道；绝不落到付费 API' },
  { id: 'xiom/vision', label: '看图', desc: '只选在具体路由上真实成功处理过图片的模型；未知视觉能力不会自动猜测' },
]

/* ---- 042 /health aggregate ------------------------------------------------ */
/**
 * Aggregate-only routing summary for the unauthenticated /health: counts and
 * guardrail shape, never channel names, account ids or key material (the
 * LAN information surface stays as small as the old fields allow).
 */
export function healthRoutingSummary({ doc = null, channels = [], now = Date.now() } = {}) {
  const aliases = doc?.aliases ?? {}
  const enabled = Object.entries(aliases).filter(([k, v]) => k.startsWith('xiom/') && v?.enabled !== false)
  const list = Array.isArray(channels) ? channels : []
  const metas = list.map((c) => normalizeChannelMeta(doc?.channelMeta?.[c]))
  const verifiedAts = metas.map((m) => m.lastVerifiedAt).filter((v) => v !== null)
  const g = doc?.guardrails?.global ?? {}
  return {
    intentAliasesEnabled: doc?.features?.intentAliases !== false,
    aliasesAvailable: doc?.features?.intentAliases === false ? 0 : enabled.length,
    /* Basis stated so the number is not read as "models ready to serve". */
    defaultSafeCandidates: list.length === 0 ? null
      : metas.filter((m) => riskTagView(m, now).autoEligible).length,
    defaultSafeBasis: 'channelMeta',
    guardrails: {
      allowPaidFallback: g.allowPaidFallback === true,
      maxCostPerRequest: g.maxCostPerRequest ?? null,
      maxCostPerDay: g.maxCostPerDay ?? null,
      currency: g.currency ?? 'CNY',
      unknownPricePolicy: g.unknownPricePolicy ?? 'fail_closed',
    },
    lastVerifiedAt: verifiedAts.length > 0 ? Math.max(...verifiedAts) : null,
    quota: 'unknown',
  }
}

/* ---- 043 security posture -------------------------------------------------- */
/**
 * The three key protections stated separately and accurately (D8: no
 * blanket "everything is DPAPI-encrypted" claim), plus the loopback/LAN
 * boundary and the unauthenticated /health + CORS-reflection surface.
 */
export function securityPosture({ host = '127.0.0.1', port = 8326, sealAvailable = null } = {}) {
  const lan = host === '0.0.0.0'
  return {
    listen: { host, port, loopbackOnly: !lan },
    lines: [
      lan
        ? '网关当前监听 0.0.0.0:' + port + '（Pro 局域网共享）：同一局域网的设备可达网关，仍需网关密钥；/health 无需鉴权，只返回聚合计数，不含渠道明细、账号与密钥标识。'
        : '网关默认只监听 127.0.0.1:' + port + '（本机回环），局域网设备不可达；开启 Pro 局域网共享后监听 0.0.0.0，暴露面随之扩大。',
      '/health 无需鉴权，返回聚合计数与护栏摘要，不暴露密钥与账号标识；CORS 反射请求 Origin，浏览器跨源调用仍需网关密钥。',
      '网关主密钥：用系统 safeStorage（Windows 上为 DPAPI，绑定当前用户）加密保存'
        + (sealAvailable === false ? '；当前系统 safeStorage 不可用，主密钥回退为明文保存并已在日志中警告。' : '；safeStorage 不可用时回退明文并警告，不假装已加密。'),
      '直连上游密钥：只能以 safeStorage/DPAPI 密文（dpapi:v1:）保存，无法加密时拒绝保存，不降级明文。',
      '附加密钥：磁盘上只存 sha256 摘要，明文只在新建时显示一次。',
      '轨迹、审计与诊断包不含 prompt 全文与密钥原文；诊断包导出前脱敏。',
      '安装包未签名为已知项，代码签名单独推进；不夸大安全宣称（D8）。',
    ],
  }
}

/* ---- 048 宣称口径 ----------------------------------------------------------
 * 对外数字只有三种合法说法, 混用即夸大:
 * 1. 「最近 7 天验证通过 N 个渠道（截至 YYYY-MM-DD）」——只数
 *    lastVerifiedAt 在窗口内的渠道, 日期必注;
 * 2. 目录/登录入口/聚合厂商数一律称「收录 N 家」, 不称可用/已验证;
 * 3. 中文覆盖单列, 不并入验证通过数, 也不用它暗示全部渠道可用。
 * 标签变更从 audit 原样列出, 供更新说明引用。未验证渠道不进任何
 * 「可用」表述; 本函数不产生「免费 Token」类标题文案。 */
export function channelClaimSummary({ doc = null, catalogued = null, chineseCoverage = null, now = Date.now() } = {}) {
  const metas = Object.entries(doc?.channelMeta ?? {})
    .map(([channel, raw]) => ({ channel, ...normalizeChannelMeta(raw) }))
  const verified = metas.filter((m) => m.lastVerifiedAt !== null && now - m.lastVerifiedAt <= VERIFY_EXPIRE_DAYS * DAY_MS && m.lastVerifiedAt <= now)
  const asOf = dateLabel(now)
  const labelChanges = (Array.isArray(doc?.audit) ? doc.audit : [])
    .filter((e) => e && (e.field === 'riskTag' || e.field === 'allowAutoOverride'))
    .map((e) => ({ at: e.at ?? null, channel: String(e.channel ?? ''), field: e.field, from: e.from ?? null, to: e.to ?? null }))
  return {
    asOf,
    verifiedWithin7d: verified.length,
    verifiedChannels: verified.map((m) => m.channel).sort(),
    verifiedClaim: '最近 7 天验证通过 ' + verified.length + ' 个渠道（截至 ' + asOf + '）',
    catalogued: Number.isFinite(Number(catalogued)) && catalogued !== null ? Number(catalogued) : null,
    cataloguedClaim: Number.isFinite(Number(catalogued)) && catalogued !== null
      ? '目录收录 ' + Number(catalogued) + ' 家（收录不等于已验证可用）' : null,
    chineseCoverage: Number.isFinite(Number(chineseCoverage)) && chineseCoverage !== null ? Number(chineseCoverage) : null,
    chineseClaim: Number.isFinite(Number(chineseCoverage)) && chineseCoverage !== null
      ? '中文覆盖单列：' + Number(chineseCoverage) + ' 家（与验证通过数分开计）' : null,
    labelChanges,
    unsignedInstaller: true,
    unsignedClaim: '安装包未签名，Windows SmartScreen 会提示未知发布者；请比对 SHA256SUMS.txt 或从源码构建。',
  }
}
