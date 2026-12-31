import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

/*
 * usage.mjs — the call ledger.
 *
 * The pool keeps a rolling window of the last 2000 calls in memory, which is fine for "what
 * happened just now" and useless for "who burned the free quota on Tuesday". This module
 * appends one JSON line per finished request to a per-day file and answers the aggregate
 * questions the panels ask.
 *
 * Deliberately metadata only: no prompt, no completion, no message bodies. A ledger that
 * carries conversation text is a liability on a shared machine.
 */

const pad = (n) => String(n).padStart(2, '0')
export const dayKey = (at = Date.now()) => {
  const d = new Date(at)
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
}

const int = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.round(Number(value))) : 0)
const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)
const text = (value, max = 200) => String(value ?? '').slice(0, max)


/* 027 脱敏: 账本 error 只留可读分类, 密钥形状/凭据参数/长令牌一律抹掉.
   上游错误原文可能带 prompt 片段或 key, 原样落盘就是把秘密写进账本. */
export function scrubLedgerText(value, max = 200, { keepEmail = false } = {}) {
  let out = String(value ?? '')
  out = out.replace(/\b(?:sk|rk|pk|api|key|token|secret)[-_][A-Za-z0-9_\-]{8,}\b/gi, '[redacted]')
  out = out.replace(/\bBearer\s+[A-Za-z0-9._\-]{8,}/gi, 'Bearer [redacted]')
  out = out.replace(/\b(api[_-]?key|access[_-]?token|authorization|password|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
  /* Only dash-less runs are treated as keys. Including '-' used to eat long model ids
     ("deepseek-v4.1-flash-1214-something") and write "模型 [redacted]" into the ledger. */
  out = out.replace(/[A-Za-z0-9_+/=]{32,}/g, '[redacted]')
  if (!keepEmail) out = out.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[account]')
  /* Upstream errors can carry line breaks (an HTML error page, a multi-line message). The ledger
     is JSONL so the file survives, but the panel and the CSV do not need the break. */
  out = out.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ').trim()
  return out.slice(0, max)
}
export const keyIdHash = (keyId) => {
  const raw = String(keyId ?? '')
  if (raw === '') return ''
  if (/^kh_[0-9a-f]{12}$/.test(raw)) return raw
  return 'kh_' + createHash('sha256').update(raw).digest('hex').slice(0, 12)
}
const boolOrNull = (v) => (v === true ? true : v === false ? false : null)
const numOrNull = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v))
const intOrNull = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.max(0, Math.round(Number(v))))
/* 026 routeTrace 白名单塑形: 只收规格§8字段, 大小有上限 (skipped 明细≤20, attempts≤5),
   未知字段 (prompt/messages/headers 等) 一律丢弃, 这是隐私边界的执行点. */
export function shapeRouteTrace(rt) {
  if (rt === null || rt === undefined || typeof rt !== 'object') return null
  const skippedIn = Array.isArray(rt.skipped) ? rt.skipped : []
  const skipped = skippedIn.slice(0, 20).map((x) => ({
    id: text(x?.id, 120), channel: text(x?.channel, 40), reason: text(x?.reason, 40),
  }))
  const reasons = {}
  const agg = rt.skippedReasons && typeof rt.skippedReasons === 'object' && !Array.isArray(rt.skippedReasons)
    ? rt.skippedReasons : null
  if (agg) {
    for (const [k, v] of Object.entries(agg).slice(0, 20)) reasons[text(k, 40)] = int(v)
  } else {
    for (const x of skippedIn) { const r = text(x?.reason, 40) || 'unknown'; reasons[r] = (reasons[r] ?? 0) + 1 }
  }
  const attempts = (Array.isArray(rt.attempts) ? rt.attempts : []).slice(0, 5).map((a) => ({
    model: text(a?.model, 120), channel: text(a?.channel, 40),
    status: int(a?.status), ok: a?.ok === true, ms: int(a?.ms),
    errorClass: text(a?.errorClass ?? (a?.ok === true ? '' : (int(a?.status) > 0 ? 'http_' + int(a?.status) : 'network')), 40),
    retryable: a?.retryable === true,
    outcomeUnknown: a?.outcomeUnknown === true,
    retryAfterMs: intOrNull(a?.retryAfterMs),
  }))
  const g = rt.guardrail && typeof rt.guardrail === 'object' ? rt.guardrail : {}
  const bd = rt.scoreBreakdown && typeof rt.scoreBreakdown === 'object' ? rt.scoreBreakdown : null
  return {
    requestId: text(rt.requestId, 80),
    timestamp: intOrNull(rt.timestamp),
    alias: rt.alias === null || rt.alias === undefined || rt.alias === '' ? null : text(rt.alias, 40),
    selectedChannel: text(rt.selectedChannel, 40),
    selectedModel: text(rt.selectedModel, 120),
    candidateCount: int(rt.candidateCount),
    candidateSnapshotAt: intOrNull(rt.candidateSnapshotAt),
    skippedReasons: reasons,
    skipped,
    skippedTruncated: skippedIn.length > skipped.length,
    routeSummary: text(rt.routeSummary, 400),
    attempts,
    fallbackReason: rt.fallbackReason ? text(rt.fallbackReason, 60) : null,
    errorCode: rt.errorCode ? text(rt.errorCode, 60) : null,
    errorClass: rt.errorClass ? text(rt.errorClass, 40) : null,
    outcomeUnknown: rt.outcomeUnknown === true,
    estimatedCost: numOrNull(rt.estimatedCost),
    actualCost: numOrNull(rt.actualCost),
    currency: text(rt.currency, 8),
    priceSource: rt.priceSource ? text(rt.priceSource, 20) : null,
    costBasis: text(rt.costBasis, 20),
    costUnknown: rt.costUnknown === true,
    overEstimate: rt.overEstimate === true,
    latencyMs: intOrNull(rt.latencyMs),
    ttftMs: intOrNull(rt.ttftMs),
    inputTokens: intOrNull(rt.inputTokens),
    outputTokens: intOrNull(rt.outputTokens),
    degraded: rt.degraded === true,
    degradeReason: rt.degradeReason ? text(rt.degradeReason, 60) : null,
    streamInterrupted: rt.streamInterrupted === true,
    quotaUnknown: boolOrNull(rt.quotaUnknown),
    score: numOrNull(rt.score),
    scoreBreakdown: bd === null ? null : Object.fromEntries(
      ['quality', 'health', 'latency', 'cost', 'quota', 'affinity'].map((k) => [k, numOrNull(bd[k])])),
    guardrail: {
      allowPaidFallback: g.allowPaidFallback === true,
      maxCostPerRequest: numOrNull(g.maxCostPerRequest),
      maxCostPerDay: numOrNull(g.maxCostPerDay),
      currency: text(g.currency, 8),
      currencyMismatch: g.currencyMismatch === true,
      unknownPricePolicy: text(g.unknownPricePolicy, 20),
      blocked: g.blocked === true,
      blockReason: g.blockReason ? text(g.blockReason, 60) : null,
    },
  }
}

export function channelOf(model) {
  const id = String(model ?? '')
  const cut = id.indexOf(':')
  return cut > 0 ? id.slice(0, cut) : ''
}

export function createUsage({ dir, keepDays = 30 } = {}) {
  const root = String(dir ?? '')
  let ready = false
  try { mkdirSync(root, { recursive: true }); ready = true } catch { ready = false }
  /* 保留窗口是可变的：免费版 30 天，Pro 可以把它拉长。写成常量的话，「账本保留超过 30 天」
     就成了一句做不到的承诺 —— prune() 会照旧把老文件删掉，用户付了钱还是只剩 30 天。
     这里不设上限，但 MAX_KEEP 兜住「传进来一个天文数字」的荒谬输入。 */
  const MAX_KEEP = 3650
  let keep = Math.max(1, Math.min(MAX_KEEP, Math.round(Number(keepDays) || 30)))
  const setKeepDays = (days) => {
    const next = Math.round(Number(days))
    keep = Number.isFinite(next) ? Math.max(1, Math.min(MAX_KEEP, next)) : 30
    return keep
  }
  const cache = new Map()
  let written = 0

  const fileOf = (day) => join(root, 'usage-' + day + '.jsonl')

  function shape(entry) {
    const at = Number.isFinite(Number(entry?.t)) ? Number(entry.t) : Date.now()
    return {
      t: at,
      path: text(entry?.path, 64),
      model: text(entry?.model, 120),
      channel: text(entry?.channel ?? channelOf(entry?.model), 40),
      keyId: keyIdHash(entry?.keyId),
      keyLabel: text(entry?.keyLabel, 60),
      /* Which account inside the channel answered (only failures learn this, from the tag the
         pool puts in its error text). Empty means "the upstream never named one". */
      account: scrubLedgerText(entry?.account, 80, { keepEmail: true }),
      status: int(entry?.status),
      ms: int(entry?.ms),
      ttfbMs: entry?.ttfbMs == null ? null : int(entry.ttfbMs),
      inputTokens: int(entry?.inputTokens),
      outputTokens: int(entry?.outputTokens),
      reasoningTokens: int(entry?.reasoningTokens),
      cachedTokens: int(entry?.cachedTokens),
      stream: entry?.stream === true,
      aborted: entry?.aborted === true,
      error: scrubLedgerText(entry?.error),
      /* 022/023: 别名成本与 requestId 入账 (M3 routeTrace 的前置字段, 旧行缺省兼容). */
      requestId: text(entry?.requestId, 80),
      alias: text(entry?.alias, 40),
      selectedModel: text(entry?.selectedModel, 120),
      estimatedCost: entry?.estimatedCost == null || !Number.isFinite(Number(entry.estimatedCost)) ? null : Number(entry.estimatedCost),
      actualCost: entry?.actualCost == null || !Number.isFinite(Number(entry.actualCost)) ? null : Number(entry.actualCost),
      currency: text(entry?.currency, 8),
      costBasis: text(entry?.costBasis, 20),
      priceSource: text(entry?.priceSource, 20),
      degraded: entry?.degraded === true,
      /* 040: 验证请求记账标 verify 用途, 与真实请求分开统计, 成本可见不偷耗. */
      purpose: entry?.purpose === 'verify' ? 'verify' : '',
      routeTrace: shapeRouteTrace(entry?.routeTrace),
    }
  }

  function record(entry) {
    const row = shape(entry)
    if (!ready) return row
    const day = dayKey(row.t)
    try {
      appendFileSync(fileOf(day), JSON.stringify(row) + '\n')
      cache.delete(day)
      written += 1
    } catch { /* a full disk must not break a model call */ }
    return row
  }

  function readDay(day) {
    const cached = cache.get(day)
    if (cached !== undefined) return cached
    const path = fileOf(day)
    const rows = []
    if (existsSync(path)) {
      let raw = ''
      try { raw = readFileSync(path, 'utf8') } catch { raw = '' }
      for (const line of raw.split('\n')) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        try { rows.push(shape(JSON.parse(trimmed))) } catch { /* half-written tail line */ }
      }
    }
    cache.set(day, rows)
    return rows
  }

  function daysAvailable() {
    if (!ready) return []
    try {
      return readdirSync(root)
        .map((name) => /^usage-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)?.[1] ?? '')
        .filter((day) => day !== '')
        .sort()
    } catch { return [] }
  }

  function windowDays(days = 7, now = Date.now()) {
    /* MAX_KEEP, not 90: Pro can keep years and report/CSV accept up to 365 days. Capping
       the window here silently truncated a 365-day report to its last 90 days. */
    const want = Math.max(1, Math.min(MAX_KEEP, Math.round(Number(days) || 7)))
    const out = []
    for (let i = want - 1; i >= 0; i -= 1) out.push(dayKey(now - i * 86400000))
    return out
  }

  function rowsIn(days = 7, now = Date.now()) {
    const rows = []
    for (const day of windowDays(days, now)) rows.push(...readDay(day))
    return rows
  }

  const empty = () => ({ calls: 0, failed: 0, aborted: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedTokens: 0,
    ttfbSum: 0, ttfbCount: 0, msSum: 0, decodeMs: 0, decodeTokens: 0, models: new Set(), accounts: new Map() })
  function add(bucket, row) {
    bucket.calls += 1
    if (row.status >= 400) bucket.failed += 1
    if (row.aborted) bucket.aborted += 1
    bucket.inputTokens += row.inputTokens
    bucket.outputTokens += row.outputTokens
    bucket.reasoningTokens += row.reasoningTokens
    bucket.cachedTokens += row.cachedTokens
    /* A decode rate only means something when the answer actually decoded after the first
       byte: a 40 ms call that emitted 12 tokens is a measurement artefact, not a fast model. */
    if (row.ttfbMs !== null && row.outputTokens > 0 && row.ms - row.ttfbMs >= 200) {
      bucket.decodeMs += row.ms - row.ttfbMs
      bucket.decodeTokens += row.outputTokens
    }
    bucket.msSum += row.ms
    if (row.ttfbMs !== null) { bucket.ttfbSum += row.ttfbMs; bucket.ttfbCount += 1 }
    if (row.model !== '') bucket.models.add(row.model)
    if (row.account !== '') {
      const seen = bucket.accounts.get(row.account) ?? { calls: 0, failed: 0 }
      seen.calls += 1
      if (row.status >= 400) seen.failed += 1
      bucket.accounts.set(row.account, seen)
    }
    return bucket
  }
  function finish(bucket) {
    return {
      calls: bucket.calls,
      failed: bucket.failed,
      aborted: bucket.aborted,
      okRate: bucket.calls === 0 ? null : Math.round(((bucket.calls - bucket.failed) / bucket.calls) * 1000) / 10,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      reasoningTokens: bucket.reasoningTokens,
      cachedTokens: bucket.cachedTokens,
      tokens: bucket.inputTokens + bucket.outputTokens,
      avgTps: bucket.decodeMs >= 200 ? Math.round((bucket.decodeTokens / bucket.decodeMs) * 10000) / 10 : null,
      avgTtfbMs: bucket.ttfbCount === 0 ? null : Math.round(bucket.ttfbSum / bucket.ttfbCount),
      avgMs: bucket.calls === 0 ? null : Math.round(bucket.msSum / bucket.calls),
      models: bucket.models.size,
      /* Busiest accounts first: a channel with four logins is only readable if the noisy one
         is on top. Capped, because this ends up in a chip row, not a spreadsheet. */
      accounts: [...bucket.accounts.entries()]
        .sort((a, b) => b[1].calls - a[1].calls)
        .slice(0, 6)
        .map(([name, stat]) => ({ name, calls: stat.calls, failed: stat.failed })),
    }
  }

  function perDay(days = 7, now = Date.now()) {
    return windowDays(days, now).map((day) => {
      const bucket = empty()
      for (const row of readDay(day)) add(bucket, row)
      return { day, ...finish(bucket) }
    })
  }

  function breakdown(days = 7, by = 'model', now = Date.now()) {
    /* 'account' groups by the pool's masked account tag — the only per-login attribution we get. */
    const field = by === 'key' ? 'keyLabel' : by === 'channel' ? 'channel' : by === 'path' ? 'path' : by === 'account' ? 'account' : 'model'
    const buckets = new Map()
    for (const row of rowsIn(days, now)) {
      const name = row[field] === '' ? (field === 'keyLabel' ? '(unknown key)' : '(unknown)') : row[field]
      let bucket = buckets.get(name)
      if (bucket === undefined) { bucket = { ...empty(), lastAt: 0, errors: new Map() }; buckets.set(name, bucket) }
      add(bucket, row)
      bucket.lastAt = Math.max(bucket.lastAt, row.t)
      if (row.status >= 400) {
        const reason = row.error === '' ? 'HTTP ' + row.status : row.error
        bucket.errors.set(reason, (bucket.errors.get(reason) ?? 0) + 1)
      }
    }
    const rows = [...buckets.entries()].map(([name, bucket]) => {
      const top = [...bucket.errors.entries()].sort((a, b) => b[1] - a[1])[0]
      return { name, key: name, ...finish(bucket), lastAt: bucket.lastAt, topError: top === undefined ? '' : top[0] }
    })
    rows.sort((a, b) => b.calls - a.calls)
    return rows
  }

  function totals(days = 7, now = Date.now()) {
    const bucket = empty()
    for (const row of rowsIn(days, now)) add(bucket, row)
    return finish(bucket)
  }

  /* 030 筛选: alias/channel/degraded/blocked, 无筛选时行为与旧版一致. */
  function rowMatches(row, f = {}) {
    if (f.alias && row.alias !== f.alias && row.routeTrace?.alias !== f.alias) return false
    if (f.channel && row.channel !== f.channel && row.routeTrace?.selectedChannel !== f.channel) return false
    if (f.degraded === true && !(row.degraded || row.routeTrace?.degraded)) return false
    if (f.blocked === true && !(row.routeTrace?.guardrail?.blocked || ['budget_exceeded', 'price_unknown', 'risk_excluded', 'quota_unavailable'].includes(row.routeTrace?.errorCode))) return false
    return true
  }
  function recent(limit = 40, now = Date.now(), filters = {}) {
    const want = Math.max(0, Math.trunc(Number(limit) || 0))
    if (want === 0) return []
    const out = []
    const today = dayKey(now)
    for (const day of daysAvailable().slice().reverse()) {
      if (day > today) continue
      const rows = readDay(day)
      for (let j = rows.length - 1; j >= 0 && out.length < want; j -= 1) {
        if (rowMatches(rows[j], filters)) out.push(rows[j])
      }
      if (out.length >= want) break
    }
    return out.sort((a, b) => b.t - a.t).slice(0, want)
  }

  /* 033 本地指标: 只读账本聚合, 不上报. 轨迹查看次数单独存 metrics.json, 可一键清除. */
  const metricsFile = () => join(root, 'metrics.json')
  function readMetrics() {
    try { const m = JSON.parse(readFileSync(metricsFile(), 'utf8')); return { traceViews: int(m?.traceViews) } }
    catch { return { traceViews: 0 } }
  }
  function noteTraceView() {
    const m = readMetrics(); m.traceViews += 1
    try {
      writeFileSync(metricsFile() + '.tmp', JSON.stringify(m))
      /* A reader holding metrics.json makes rename throw EPERM on Windows for a moment. */
      for (let attempt = 0; ; attempt++) {
        try { renameSync(metricsFile() + '.tmp', metricsFile()); break } catch (e) {
          if (attempt >= 4) throw e
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
        }
      }
    } catch { /* metrics must not break UI */ }
    return m.traceViews
  }
  function clearLocalMetrics() {
    let removed = 0
    for (const f of [metricsFile(), metricsFile() + '.tmp']) {
      try { unlinkSync(f); removed += 1 } catch { /* absent */ }
    }
    return removed
  }
  function metrics(days = 30, now = Date.now()) {
    const rows = rowsIn(days, now)
    const aliasRows = rows.filter((r) => r.alias !== '' || r.routeTrace?.alias)
    const withTrace = rows.filter((r) => r.routeTrace !== null)
    const fallback = aliasRows.filter((r) => (r.routeTrace?.attempts?.length ?? 0) > 1)
    const fallbackOk = fallback.filter((r) => r.status < 400)
    const rate = (a, b) => (b === 0 ? null : Math.round((a / b) * 1000) / 10)
    const views = readMetrics().traceViews
    return {
      days, totalCalls: rows.length, aliasCalls: aliasRows.length,
      aliasRate: rate(aliasRows.length, rows.length),
      fallbackCalls: fallback.length, fallbackSuccessRate: rate(fallbackOk.length, fallback.length),
      noCandidate: aliasRows.filter((r) => ['no_candidate', 'all_cooling_down'].includes(r.routeTrace?.errorCode)).length,
      noCandidateRate: rate(aliasRows.filter((r) => ['no_candidate', 'all_cooling_down'].includes(r.routeTrace?.errorCode)).length, aliasRows.length),
      budgetBlocked: rows.filter((r) => r.routeTrace?.guardrail?.blocked || r.routeTrace?.errorCode === 'budget_exceeded').length,
      degraded: aliasRows.filter((r) => r.degraded || r.routeTrace?.degraded).length,
      degradedRate: rate(aliasRows.filter((r) => r.degraded || r.routeTrace?.degraded).length, aliasRows.length),
      traceRows: withTrace.length, traceViews: views,
      traceViewRate: rate(Math.min(views, withTrace.length), withTrace.length),
      note: '仅本地统计，不上报；口径：别名采用率=别名调用/总调用，fallback=attempts>1，查看率=详情打开次数/有轨迹行数（封顶100%）',
    }
  }

  /* 031 轨迹导出: 逐行 CSV, 字段与规格§8一致, 不含 prompt/密钥/完整 keyId. */
  function traceCsv(days = 30, now = Date.now()) {
    const header = ['timestamp', 'request_id', 'alias', 'selected_channel', 'selected_model', 'status',
      'candidate_count', 'skipped_reasons', 'attempts', 'fallback_reason', 'error_code',
      'estimated_cost', 'actual_cost', 'currency', 'price_source', 'cost_basis', 'cost_unknown',
      'latency_ms', 'ttft_ms', 'input_tokens', 'output_tokens', 'degraded', 'guardrail_blocked']
    const lines = [header.join(',')]
    const cell = (v) => { const t = String(v ?? ''); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t }
    for (const row of rowsIn(days, now)) {
      const rt = row.routeTrace
      lines.push([
        new Date(row.t).toISOString(), row.requestId, rt?.alias ?? row.alias ?? '',
        rt?.selectedChannel ?? row.channel, rt?.selectedModel ?? row.selectedModel ?? row.model,
        row.status, rt?.candidateCount ?? '',
        rt ? Object.entries(rt.skippedReasons).map(([k, v]) => k + ':' + v).join(';') : '',
        rt ? rt.attempts.map((a) => a.model + '@' + a.status).join(';') : '',
        rt?.fallbackReason ?? '', rt?.errorCode ?? '',
        rt?.estimatedCost ?? row.estimatedCost ?? '', rt?.actualCost ?? row.actualCost ?? '',
        rt?.currency ?? row.currency, rt?.priceSource ?? row.priceSource ?? '', rt?.costBasis ?? row.costBasis,
        rt?.costUnknown === true ? 'true' : '', rt?.latencyMs ?? row.ms, rt?.ttftMs ?? row.ttfbMs ?? '',
        rt?.inputTokens ?? row.inputTokens, rt?.outputTokens ?? row.outputTokens,
        (rt?.degraded ?? row.degraded) ? 'true' : 'false', rt?.guardrail?.blocked ? 'true' : 'false',
      ].map(cell).join(','))
    }
    return lines.join('\n') + '\n'
  }

  function csv(days = 30, now = Date.now()) {
    const header = ['day', 'model', 'channel', 'accounts', 'calls', 'failed', 'input_tokens', 'output_tokens', 'reasoning_tokens', 'cached_tokens', 'avg_tps', 'avg_ttfb_ms', 'avg_ms']
    const lines = [header.join(',')]
    for (const day of windowDays(days, now)) {
      const buckets = new Map()
      for (const row of readDay(day)) {
        const model = row.model === '' ? '(none)' : row.model
        const channel = row.channel === '' ? channelOf(model) : row.channel
        const key = model + '\u0000' + channel
        let item = buckets.get(key)
        if (item === undefined) { item = { model, channel, bucket: empty() }; buckets.set(key, item) }
        add(item.bucket, row)
      }
      for (const { model, channel, bucket } of buckets.values()) {
        const stat = finish(bucket)
        const row = [day, model, channel, stat.accounts.map((a) => a.name + ':' + a.calls).join('; '), stat.calls, stat.failed, stat.inputTokens, stat.outputTokens,
          stat.reasoningTokens, stat.cachedTokens, stat.avgTps ?? '', stat.avgTtfbMs ?? '', stat.avgMs ?? '']
        lines.push(row.map((cell) => {
          const value = String(cell)
          return /[",\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value
        }).join(','))
      }
    }
    return lines.join('\n') + '\n'
  }

  /* 自动报表：把人要反复点的几个问题一次答完 —— 谁在用、用了多少、哪条路在坏。
     输出 Markdown，因为它的读者一半是人（粘进周报）一半是脚本（grep 数字）。
     只读，不写盘；落盘由调用方决定（main.mjs 每天写一份到 reports/）。 */
  function report(days = 7, now = Date.now()) {
    const win = Math.max(1, Math.min(MAX_KEEP, Math.round(Number(days) || 7)))
    const total = totals(win, now)
    const byModel = breakdown(win, 'model', now)
    const byChannel = breakdown(win, 'channel', now)
    const days_ = perDay(win, now)
    const money = (n) => String(Math.round(Number(n) || 0))
    const pct = (n) => (n === null || n === undefined ? '—' : String(n) + '%')
    const out = []
    out.push('# XIOM 用量报表 · 最近 ' + win + ' 天')
    out.push('')
    out.push('- 生成时间：' + new Date(now).toISOString())
    out.push('- 统计窗口：' + dayKey(now - (win - 1) * 86400000) + ' ~ ' + dayKey(now))
    out.push('- 账本文件：' + root)
    out.push('')
    out.push('## 总览')
    out.push('')
    out.push('| 指标 | 数值 |')
    out.push('| --- | --- |')
    out.push('| 调用次数 | ' + money(total.calls) + ' |')
    out.push('| 失败次数 | ' + money(total.failed) + ' |')
    out.push('| 成功率 | ' + pct(total.okRate) + ' |')
    out.push('| 输入 tokens | ' + money(total.inputTokens) + ' |')
    out.push('| 输出 tokens | ' + money(total.outputTokens) + ' |')
    out.push('| 缓存命中 tokens | ' + money(total.cachedTokens) + ' |')
    out.push('| 平均首字延迟 | ' + (total.avgTtfbMs === null ? '—' : total.avgTtfbMs + ' ms') + ' |')
    out.push('| 平均解码速度 | ' + (total.avgTps === null ? '—' : total.avgTps + ' tok/s') + ' |')
    out.push('| 用到的模型数 | ' + money(total.models) + ' |')
    out.push('')
    if (byModel.length > 0) {
      out.push('## 按模型')
      out.push('')
      out.push('| 模型 | 调用 | 失败 | 成功 | 输出 tokens | tok/s | 首字 ms |')
      out.push('| --- | --- | --- | --- | --- | --- | --- |')
      for (const row of byModel.slice(0, 15)) {
        out.push('| ' + row.name + ' | ' + money(row.calls) + ' | ' + money(row.failed) + ' | ' + pct(row.okRate) + ' | ' +
          money(row.outputTokens) + ' | ' + (row.avgTps === null ? '—' : row.avgTps) + ' | ' + (row.avgTtfbMs === null ? '—' : row.avgTtfbMs) + ' |')
      }
      out.push('')
    }
    if (byChannel.length > 0) {
      out.push('## 按渠道')
      out.push('')
      out.push('| 渠道 | 调用 | 失败 | 成功 | 主要错误 |')
      out.push('| --- | --- | --- | --- | --- |')
      for (const row of byChannel.slice(0, 15)) {
        out.push('| ' + (row.name === '' ? '(未标渠道)' : row.name) + ' | ' + money(row.calls) + ' | ' + money(row.failed) + ' | ' +
          pct(row.okRate) + ' | ' + String(row.topError ?? '').replace(/\|/g, '/') + ' |')
      }
      out.push('')
    }
    if (days_.length > 0) {
      out.push('## 按天')
      out.push('')
      out.push('| 日期 | 调用 | 失败 | 输出 tokens |')
      out.push('| --- | --- | --- | --- |')
      for (const d of days_) {
        out.push('| ' + d.day + ' | ' + money(d.calls) + ' | ' + money(d.failed) + ' | ' + money(d.outputTokens) + ' |')
      }
      out.push('')
    }
    const m = metrics(win, now)
    out.push('## 路由轨迹（本地指标，不上报）')
    out.push('')
    out.push('| 指标 | 数值 |')
    out.push('| --- | --- |')
    out.push('| 别名调用 / 总调用 | ' + m.aliasCalls + ' / ' + m.totalCalls + '（' + pct(m.aliasRate) + '） |')
    out.push('| fallback 次数 / 成功率 | ' + m.fallbackCalls + ' / ' + pct(m.fallbackSuccessRate) + ' |')
    out.push('| 无候选率 | ' + pct(m.noCandidateRate) + ' |')
    out.push('| 预算拦截次数 | ' + m.budgetBlocked + ' |')
    out.push('| 降级率 | ' + pct(m.degradedRate) + ' |')
    out.push('')
    out.push('> 导出含渠道与成本，不含 prompt 与密钥。')
    out.push('')
    /* 空窗口也要给出结论，否则读者会以为报表坏了。 */
    if (total.calls === 0) out.push('> 这个窗口里没有调用记录。')
    return out.join('\n') + '\n'
  }

  function prune(now = Date.now()) {
    if (!ready) return 0
    /* 用可变窗口，不是初始常量：Pro 把 keep 拉长之后，prune 必须照着新窗口删，
       否则「保留更久」只是面板上的一句话。 */
    /* Keep exactly N calendar days including today, matching windowDays(N)/report(N). */
    const cutoff = dayKey(now - (Math.max(1, keep) - 1) * 86400000)
    let removed = 0
    for (const day of daysAvailable()) {
      if (day >= cutoff) continue
      try { unlinkSync(fileOf(day)); cache.delete(day); removed += 1 } catch { /* already gone */ }
    }
    return removed
  }

  /** 022 单日累计实际成本: 只数同币种 actualCost, 可按 key/alias 收窄; 旧行无成本不冒充. */
  function costToday({ currency = '', keyId = '', alias = '', now = Date.now() } = {}) {
    let total = 0
    let calls = 0
    for (const row of readDay(dayKey(now))) {
      if (row.actualCost === null) continue
      if (currency !== '' && row.currency !== currency) continue
      if (keyId !== '' && row.keyId !== keyIdHash(keyId)) continue
      if (alias !== '' && row.alias !== alias) continue
      total += row.actualCost
      calls += 1
    }
    return { total, calls, day: dayKey(now), currency }
  }

  return {
    dir: root,
    costToday,
    /* keepDays 是取值器而不是快照：Pro 激活后 setKeepDays(3650) 立刻生效，读的人不需要重取对象。 */
    get keepDays() { return keep },
    setKeepDays,
    record,
    /* 038: 近 N 天原始行 (已塑形脱敏), 供渠道健康聚合; verify 行带 purpose 标记. */
    rowsInWindow: (days = 7, now = Date.now()) => rowsIn(days, now),
    perDay,
    breakdown,
    totals,
    recent,
    metrics,
    noteTraceView,
    clearLocalMetrics,
    traceCsv,
    csv,
    report,
    prune,
    daysAvailable,
    get written() { return written },
    stats() {
      const days = daysAvailable()
      let bytes = 0
      for (const day of days) { try { bytes += readFileSync(fileOf(day)).length } catch { /* ignore */ } }
      return { dir: root, keepDays: keep, days: days.length, oldest: days[0] ?? '', newest: days[days.length - 1] ?? '', bytes }
    },
  }
}
