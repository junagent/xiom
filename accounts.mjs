import { existsSync, readFileSync } from 'node:fs'

/*
 * accounts.mjs — who is about to be logged out, and why the model list shrank.
 *
 * The pool's credential store (channel-pack state.json) carries an expiresAt per account and
 * nothing else watches it. The failure mode is silent: a token expires, the pool quietly drops
 * that channel's models from /v1/models, and the only symptom a user sees is "models vanished".
 * This module reads the same file, classifies every account, and turns "expired" into something
 * the UI can show and the gateway can act on.
 *
 * Read-only by design: XIOM never writes to the pool's credential store.
 */

/* Expiry timestamps arrive as epoch milliseconds from the pool index, but fresh credentials
   (CODEARTS, for one) carry an ISO-8601 string. Both mean the same thing; parse both instead
   of letting an ISO date silently classify as "unknown". */
const time = (value) => {
  const direct = Number(value)
  if (Number.isFinite(direct)) return direct
  if (typeof value !== 'string' || value.trim() === '') return 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}
/* Nicknames and providers come from credentials written by other programs. A control
   character or a line break in one of them used to reach the log and the panel verbatim,
   which splits one log line into two and can hide the next one. Flatten, then cut. */
const text = (value, max = 160) => String(value ?? '')
  .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ')
  .trim()
  .slice(0, max)

/** Default: warn a full day ahead, because refreshing usually needs a browser and a human. */
export const SOON_MS = 24 * 60 * 60 * 1000

/**
 * Classify one expiry timestamp.
 * 'unknown' means the record has no expiry at all (some providers never report one) — it is not
 * a problem, it is an absence of information, and it must not be shown as healthy either.
 */
export function classify(expiresAt, now = Date.now(), soonMs = SOON_MS) {
  const at = time(expiresAt)
  if (at <= 0) return { state: 'unknown', expiresInMs: null }
  const left = at - now
  if (left <= 0) return { state: 'expired', expiresInMs: left }
  if (left <= soonMs) return { state: 'expiring', expiresInMs: left }
  return { state: 'ok', expiresInMs: left }
}

export function createAccounts({ stateFile = '', soonMs = SOON_MS, staleMs = 30000, log = () => {} } = {}) {
  let cache = null
  const lastState = new Map()

  function readAccounts(now) {
    if (stateFile === '' || !existsSync(stateFile)) return { accounts: [], error: 'state.json is missing' }
    let raw = ''
    try { raw = readFileSync(stateFile, 'utf8') } catch (e) { return { accounts: [], error: String(e?.message ?? e) } }
    let doc = null
    try { doc = JSON.parse(raw) } catch (e) { return { accounts: [], error: 'state.json is not JSON: ' + String(e?.message ?? e) } }
    /* Cap the read: a corrupted index with a million rows must not turn every /v1/models
       into a multi-second parse. 5000 accounts is far past any real pool. */
    const list = Array.isArray(doc?.accounts) ? doc.accounts.slice(0, 5000) : []
    const accounts = []
    /* Account ids are only unique inside a provider. Keep the same provider/id pair once while
       allowing two providers to legitimately reuse the same local id. */
    const seen = new Set()
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object') continue
      const id = text(entry.id ?? entry.accountId, 80)
      const provider = text(entry.provider, 40)
      const accountKey = provider + '\u0000' + id
      if (id === '' || seen.has(accountKey)) continue
      seen.add(accountKey)
      const mark = classify(entry.expiresAt, now, soonMs)
      accounts.push({
        id,
        provider,
        nickname: text(entry.nickname ?? entry.login ?? '', 80),
        enabled: entry.enabled !== false,
        refreshable: entry.refreshable === true,
        expiresAt: time(entry.expiresAt),
        ...mark,
      })
    }
    return { accounts, error: '' }
  }

  function read(now = Date.now()) {
    const { accounts, error } = readAccounts(now)
    const byProvider = new Map()
    for (const account of accounts) {
      let row = byProvider.get(account.provider)
      if (row === undefined) {
        row = { provider: account.provider, accounts: 0, ok: 0, expiring: 0, expired: 0, unknown: 0, soonestExpiryMs: null }
        byProvider.set(account.provider, row)
      }
      row.accounts += 1
      row[account.state] += 1
      if (account.expiresAt > 0 && (row.soonestExpiryMs === null || account.expiresAt < row.soonestExpiryMs)) row.soonestExpiryMs = account.expiresAt
    }
    /* A provider counts as dead only when it has accounts and every one of them is expired:
       one live token is enough for the pool to keep serving that channel. */
    const providers = [...byProvider.values()]
      .map((row) => ({ ...row, state: row.accounts > 0 && row.expired === row.accounts ? 'dead' : (row.expired > 0 || row.expiring > 0 ? 'warn' : 'ok') }))
      .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0))
    const counts = { total: accounts.length, ok: 0, expiring: 0, expired: 0, unknown: 0 }
    for (const account of accounts) counts[account.state] += 1
    return {
      at: now,
      file: stateFile,
      error,
      soonMs,
      counts,
      providers,
      accounts,
      deadProviders: providers.filter((row) => row.state === 'dead').map((row) => row.provider),
    }
  }

  /** Cached read; also the only place that logs state transitions (once per change).
   *  Pass force=true after the user just re-authorised an account: waiting up to staleMs for a
   *  fresh verdict reads like the login did not work. */
  function snapshot(now = Date.now(), force = false) {
    /* "now - cache.at < staleMs" alone would pin a cache forever if the clock stepped
       backwards (sleep/resume, NTP correction): the difference goes negative and stays small
       in absolute terms. Only a forward-moving window counts as fresh. */
    if (!force && cache !== null && now >= cache.at && now - cache.at < staleMs) return cache
    const fresh = read(now)
    for (const account of fresh.accounts) {
      const accountKey = account.provider + '\u0000' + account.id
      const was = lastState.get(accountKey)
      if (was !== undefined && was !== account.state) {
        log('accounts: ' + (account.provider || '?') + '/' + account.id + ' ' + was + ' -> ' + account.state +
          (account.expiresInMs === null ? '' : ' (' + Math.round(account.expiresInMs / 3600000) + 'h left)'))
      } else if (was === undefined && account.state !== 'ok') {
        log('accounts: ' + (account.provider || '?') + '/' + account.id + ' is ' + account.state +
          (account.expiresInMs === null ? '' : ' (' + Math.round(account.expiresInMs / 3600000) + 'h left)'))
      }
      lastState.set(accountKey, account.state)
    }
    cache = fresh
    return fresh
  }

  /** Human lines for a tray dialog / boot log. Kept short: a wall of text gets ignored. */
  function lines(now = Date.now()) {
    const snap = snapshot(now)
    const out = []
    const hours = (ms) => Math.round(Math.abs(ms) / 3600000)
    for (const account of snap.accounts) {
      if (account.state === 'expired') out.push((account.provider || '?') + ' · ' + (account.nickname || account.id) + '：已过期 ' + hours(account.expiresInMs) + ' 小时')
      else if (account.state === 'expiring') out.push((account.provider || '?') + ' · ' + (account.nickname || account.id) + '：' + hours(account.expiresInMs) + ' 小时后过期')
    }
    if (out.length === 0) out.push(snap.counts.total === 0 ? '没有读到账号记录（' + (snap.error || stateFile) + '）' : '全部 ' + snap.counts.total + ' 个账号的凭据都还新鲜。')
    return out
  }

  /** The gateway asks this on every /v1/models: which channel prefixes have no live credential. */
  const deadProviders = () => {
    try { return new Set(snapshot().deadProviders) } catch { return new Set() }
  }

  /** Single-account lookup, used to prove whether a refresh actually moved the expiry. */
  const accountOf = (...args) => {
    const qualified = args.length >= 2 && typeof args[1] === 'string'
    const provider = qualified ? text(args[0], 40) : null
    const id = String(qualified ? args[1] : args[0] ?? '')
    const now = Number(qualified ? (args[2] ?? Date.now()) : (args[1] ?? Date.now()))
    const matches = read(Number.isFinite(now) ? now : Date.now()).accounts.filter((account) => account.id === id
      && (provider === null || account.provider === provider))
    /* Legacy one-argument lookup remains safe only when the id is unambiguous. */
    return provider === null ? (matches.length === 1 ? matches[0] : null) : (matches[0] ?? null)
  }

  /** Providers that still have an account row: the pool can serve these channels today.
   *  A channel that was never logged in — or was logged out — is absent, which is what the
   *  gateway needs to stop advertising its models. */
  const liveProviders = () => {
    try {
      const snap = snapshot()
      if (snap.error !== '') return null
      return new Set(snap.accounts.filter((account) => account.enabled === true
        && (account.state === 'ok' || account.state === 'expiring'))
        .map((account) => account.provider).filter((provider) => provider !== ''))
    } catch { return null }
  }

  /** Stable fingerprint of the account set (who, and whether the credential still works).
   *  Compared across ticks it tells "the user logged a channel in or out" apart from a quiet
   *  minute, which is when the pool's cached model list has to be re-read. */
  const signature = () => {
    try {
      return snapshot().accounts
        .map((account) => account.provider + '/' + account.id + '/' + account.state + '/' + (account.enabled ? '1' : '0'))
        .sort()
        .join('|')
    } catch { return '' }
  }

  function watch({ everyMs = 10 * 60 * 1000 } = {}) {
    const timer = setInterval(() => { try { snapshot() } catch { /* a broken file must not kill the tick */ } }, Math.max(60000, everyMs))
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }

  return { stateFile, soonMs, read, snapshot, lines, deadProviders, liveProviders, signature, accountOf, watch }
}

/**
 * Read an account back until its expiry moves, or the tries run out.
 *
 * The pack's refresh RPC answers before the pool has necessarily written the new
 * expiresAt to state.json. Reading once, immediately, therefore reports "上游说成功了，
 * 但 expiresAt 一个毫秒都没动" for a refresh that did work. Poll instead — bounded, and
 * it never throws: a missing row is a valid answer. */
export async function waitForExpiry(accountOf, accountId, before, options = {}) {
  const tries = Math.max(1, Math.min(20, Number(options.tries ?? 5)))
  const everyMs = Math.max(0, Math.min(5000, Number(options.everyMs ?? 400)))
  const beforeAt = Number(before?.expiresAt ?? 0)
  let last = accountOf(accountId)
  for (let i = 0; i < tries; i++) {
    if (before === null || before === undefined) return last
    if (last !== null && last !== undefined && Number(last.expiresAt) > beforeAt) return last
    if (i + 1 >= tries) break
    await new Promise((resolve) => setTimeout(resolve, everyMs))
    last = accountOf(accountId)
  }
  return last
}

/**
 * Interpret what an account.refresh round trip actually proved.
 *
 * The pack's RPC answers {ok:true, success:true} whether or not the expiry moved, and a
 * timeout/HTTP failure reaches us as null. Only a moved expiresAt is evidence of success;
 * a null RPC is "unknown", not the same thing as the fake-success case.
 */
export function refreshOutcome(before, after, rpc) {
  const moved = before === null || before === undefined || after === null || after === undefined
    ? null
    : after.expiresAt > before.expiresAt
  if (moved === true) return { refreshed: true, note: '上游确实把有效期往后推了。' }
  if (moved === null) return { refreshed: false, note: '没能读到刷新前后的有效期（账号记录可能不存在）。' }
  if (rpc === null || rpc === undefined) {
    return { refreshed: false, note: '刷新请求失败或超时，上游没有返回结果 —— 这不代表凭据没问题；请稍后重试，或到「登录通道」重新授权。' }
  }
  if (rpc.success !== true) {
    return { refreshed: false, note: '上游没有确认刷新成功；请查看上面的上游返回，或到「登录通道」重新授权。' }
  }
  return { refreshed: false, note: '上游说成功了，但 expiresAt 一个毫秒都没动 —— 这是假成功：请到「登录通道」重新授权这个账号。' }
}
