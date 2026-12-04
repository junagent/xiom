import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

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

export function channelOf(model) {
  const id = String(model ?? '')
  const cut = id.indexOf(':')
  return cut > 0 ? id.slice(0, cut) : ''
}

export function createUsage({ dir, keepDays = 30 } = {}) {
  const root = String(dir ?? '')
  let ready = false
  try { mkdirSync(root, { recursive: true }); ready = true } catch { ready = false }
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
      keyId: text(entry?.keyId, 40),
      keyLabel: text(entry?.keyLabel, 60),
      /* Which account inside the channel answered (only failures learn this, from the tag the
         pool puts in its error text). Empty means "the upstream never named one". */
      account: text(entry?.account, 80),
      status: int(entry?.status),
      ms: int(entry?.ms),
      ttfbMs: entry?.ttfbMs == null ? null : int(entry.ttfbMs),
      inputTokens: int(entry?.inputTokens),
      outputTokens: int(entry?.outputTokens),
      reasoningTokens: int(entry?.reasoningTokens),
      cachedTokens: int(entry?.cachedTokens),
      stream: entry?.stream === true,
      aborted: entry?.aborted === true,
      error: text(entry?.error),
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
    const want = Math.max(1, Math.min(90, Math.round(Number(days) || 7)))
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

  function recent(limit = 40, now = Date.now()) {
    const out = []
    const days = windowDays(3, now)
    for (let i = days.length - 1; i >= 0; i -= 1) {
      const rows = readDay(days[i])
      for (let j = rows.length - 1; j >= 0 && out.length < limit; j -= 1) out.push(rows[j])
      if (out.length >= limit) break
    }
    return out
  }

  function csv(days = 30, now = Date.now()) {
    const header = ['day', 'model', 'channel', 'accounts', 'calls', 'failed', 'input_tokens', 'output_tokens', 'reasoning_tokens', 'cached_tokens', 'avg_tps', 'avg_ttfb_ms', 'avg_ms']
    const lines = [header.join(',')]
    for (const day of windowDays(days, now)) {
      const buckets = new Map()
      for (const row of readDay(day)) {
        const name = row.model === '' ? '(none)' : row.model
        let bucket = buckets.get(name)
        if (bucket === undefined) { bucket = empty(); buckets.set(name, bucket) }
        add(bucket, row)
      }
      for (const [model, bucket] of buckets) {
        const stat = finish(bucket)
        const row = [day, model, channelOf(model), stat.accounts.map((a) => a.name + ':' + a.calls).join('; '), stat.calls, stat.failed, stat.inputTokens, stat.outputTokens,
          stat.reasoningTokens, stat.cachedTokens, stat.avgTps ?? '', stat.avgTtfbMs ?? '', stat.avgMs ?? '']
        lines.push(row.map((cell) => {
          const value = String(cell)
          return /[",\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value
        }).join(','))
      }
    }
    return lines.join('\n') + '\n'
  }

  function prune(now = Date.now()) {
    if (!ready) return 0
    const cutoff = dayKey(now - Math.max(1, keepDays) * 86400000)
    let removed = 0
    for (const day of daysAvailable()) {
      if (day >= cutoff) continue
      try { unlinkSync(fileOf(day)); cache.delete(day); removed += 1 } catch { /* already gone */ }
    }
    return removed
  }

  return {
    dir: root,
    keepDays,
    record,
    perDay,
    breakdown,
    totals,
    recent,
    csv,
    prune,
    daysAvailable,
    get written() { return written },
    stats() {
      const days = daysAvailable()
      let bytes = 0
      for (const day of days) { try { bytes += readFileSync(fileOf(day)).length } catch { /* ignore */ } }
      return { dir: root, keepDays, days: days.length, oldest: days[0] ?? '', newest: days[days.length - 1] ?? '', bytes }
    },
  }
}
