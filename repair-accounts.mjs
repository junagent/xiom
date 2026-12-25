/**
 * Restore the login-channel account rows from the credential document.
 *
 * The pack keeps its account index in <dshHome>/channel-pack/state.json and treats the
 * credential store as the secret half. When that index ends up empty the pack's own
 * orphan recovery cannot help: it only adopts credentials for providers that already
 * have a row (the provider set is built from the current rows), so an empty index stays
 * empty and every signed-in channel reads as logged out and unrefreshable.
 *
 * This rebuilds the missing rows from <dshHome>/.credentials.yaml refs, which is where a
 * scan login actually writes (<PREFIX>_ACCOUNT_<hash>). Rows are only ever ADDED;
 * nothing that already exists is touched or removed.
 */
import { readFileSync, writeFileSync, existsSync, renameSync, copyFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import YAML from 'yaml'

/* Prefixes must cover every login channel the pack knows. A channel missing here can still log
   in, but its row is never rebuilt from the credential document — the boot check then reports it
   as "credential without an account row" and the channel reads as logged out until the pool
   rescans. Sorted longest-first below so *_INTL_ACCOUNT_ wins over its shorter neighbour. */
const PREFIX_TO_PROVIDER = [
  ['CODEARTS', 'codearts'], ['BUDDY', 'buddy'], ['WORKBUDDY', 'workbuddy'],
  ['LOBSTERAI', 'lobsterai'], ['QODERCN', 'qodercn'], ['QODER', 'qoder'],
  ['TRAE', 'trae'], ['CLINE', 'cline'], ['LOOMY', 'loomy'], ['RACCOON', 'raccoon'],
  ['MINIMAX', 'minimax'], ['ZCODE', 'zcode'], ['OPENCODE', 'opencode'], ['GEMINI', 'gemini'],
  ['DOUBAO', 'doubao'], ['BAIZHI', 'baizhi'], ['ACCIO', 'accio'], ['ASTUDIO', 'astudio'],
  ['MARVIS', 'marvis'], ['MAGICREW_INTL', 'magicrew-intl'], ['MAGICREW', 'magicrew'],
  ['MONKEYCODE_INTL', 'monkeycode-intl'], ['MONKEYCODE', 'monkeycode'],
  ['AUTOCLAW_CN', 'autoclaw-cn'], ['AUTOCLAW', 'autoclaw'],
].sort((a, b) => b[0].length - a[0].length)

const REF_SHAPE = /^[A-Z][A-Z0-9_]*_ACCOUNT_[0-9A-Fa-f]{6,}$/

function providerOf(ref) {
  for (const [prefix, provider] of PREFIX_TO_PROVIDER) {
    if (ref.startsWith(prefix + '_ACCOUNT_')) return provider
  }
  return undefined
}

function expiryOf(payload) {
  for (const key of ['expires_at', 'expire_time', 'expiresAt', 'expiration', 'expires']) {
    const raw = payload?.[key]
    if (raw === undefined || raw === null || raw === '') continue
    let n = Number(raw)
    if (!Number.isFinite(n) || n <= 0) {
      /* CODEARTS stores expires_at as an ISO-8601 string while the other providers use epoch
         milliseconds. Without this branch a rebuilt CODEARTS row gets expiresAt=0 and the
         credential sentinel calls an expired token "unknown" instead of expired. */
      const parsed = typeof raw === 'string' ? Date.parse(raw) : NaN
      if (!Number.isFinite(parsed) || parsed <= 0) continue
      n = parsed
    }
    if (n < 1e12) n *= 1000
    return Math.trunc(n)
  }
  return 0
}

function refreshableOf(payload) {
  if (payload?.refreshable === true) return true
  const token = payload?.refresh_token ?? payload?.refreshToken
    ?? payload?.refresh?.refresh_token ?? payload?.refresh?.refreshToken
  return typeof token === 'string' && token.trim() !== ''
}

function parseCredential(value) {
  if (typeof value !== 'string') return value ?? {}
  const text = value.trim()
  if (!text.startsWith('{')) return {}
  try { return JSON.parse(text) } catch { return {} }
}

export function repairChannelAccounts(dshHome, options) {
  const home = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const dryRun = options?.dryRun === true
  const credFile = join(home, '.credentials.yaml')
  const stateFile = join(home, 'channel-pack', 'state.json')
  if (!existsSync(credFile) || !existsSync(stateFile)) return { added: [], reason: 'missing file' }

  let refs = {}
  let state = null
  try { refs = YAML.parse(readFileSync(credFile, 'utf8'))?.refs ?? {} } catch (e) {
    return { added: [], reason: 'credentials unreadable: ' + String(e?.message ?? e) }
  }
  try { state = JSON.parse(readFileSync(stateFile, 'utf8')) } catch (e) {
    return { added: [], reason: 'index unreadable: ' + String(e?.message ?? e) }
  }
  if (refs === null || typeof refs !== 'object' || Array.isArray(refs)) refs = {}
  /* A valid JSON array is still not an index: spreading it would write numeric keys into
     state.json and lose the shape the pool expects. Refuse instead of half-writing. */
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    return { added: [], reason: 'index is not an object' }
  }
  const accounts = Array.isArray(state.accounts) ? state.accounts : []
  const known = new Set(accounts.map((a) => a?.credentialRef).filter(Boolean))

  const added = []
  for (const [ref, value] of Object.entries(refs)) {
    if (!REF_SHAPE.test(ref) || known.has(ref)) continue
    const provider = providerOf(ref)
    if (provider === undefined) continue
    const payload = parseCredential(value)
    const hash = ref.slice(ref.lastIndexOf('_') + 1).toLowerCase()
    added.push({
      id: 'cred-' + hash,
      provider,
      credentialRef: ref,
      enabled: true,
      /* LOOMY and other non-refreshing providers have no refresh_token. Hard-coding true made
         a rebuilt row claim a refresh was possible when the only way forward is re-login. */
      refreshable: refreshableOf(payload),
      nickname: payload.nickname || payload.email || payload.phone || (provider + ' account'),
      createdAt: 0,
      expiresAt: expiryOf(payload),
    })
    known.add(ref)
  }

  if (added.length === 0 || dryRun) return { added, total: accounts.length, dryRun }
  const next = { ...state, accounts: [...accounts, ...added] }
  /* Keep the FIRST backup. Overwriting it on every repair would replace the state from before
     the index broke with a half-fixed one, which is the copy someone actually needs. */
  if (!existsSync(stateFile + '.before-repair.bak')) copyFileSync(stateFile, stateFile + '.before-repair.bak')
  const tmp = stateFile + '.repair.tmp'
  const written = writeAtomic(stateFile, tmp, JSON.stringify(next, null, 2))
  if (written.ok !== true) return { added: [], reason: 'index is locked: ' + written.code }
  return { added, total: next.accounts.length }
}

/* Windows: the pool, an indexer or an antivirus can hold state.json for a moment, and
   renameSync then throws EPERM/EBUSY. Retry briefly, then report instead of throwing — a
   failed self-heal must not stop XIOM from booting. */
function writeAtomic(target, tmp, text) {
  try { writeFileSync(tmp, text) } catch (e) { return { ok: false, code: String(e?.code ?? e?.message ?? e) } }
  const pause = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* main thread only */ } }
  let code = ''
  for (let attempt = 0; attempt < 6; attempt++) {
    try { renameSync(tmp, target); return { ok: true } } catch (e) {
      code = String(e?.code ?? e?.message ?? e)
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break
      pause(100)
    }
  }
  try { rmSync(tmp, { force: true }) } catch { /* leave it if even that fails */ }
  return { ok: false, code }
}

/**
 * Read-only health check of the login-channel index.
 *
 * The value of repairChannelAccounts above is that it silently fixes an index that lost its
 * rows; the risk is that a silent fixed-up index looks healthy while the credential document
 * and the index disagree. This reports the disagreement so the UI can say so out loud:
 *   - credentialRefs  credentials that look like account logins
 *   - missing         refs in the credentials with no matching account row
 *   - extra           account rows whose credential is gone
 */
export function inspectChannelAccounts(dshHome) {
  const home = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const credFile = join(home, '.credentials.yaml')
  const stateFile = join(home, 'channel-pack', 'state.json')
  const empty = { accounts: 0, credentialRefs: 0, missing: [], extra: [], reason: 'missing file' }
  if (!existsSync(credFile) || !existsSync(stateFile)) return empty
  let refs = {}
  let state = {}
  try { refs = YAML.parse(readFileSync(credFile, 'utf8'))?.refs ?? {} } catch (e) { return { ...empty, reason: 'credentials unreadable: ' + (e?.message ?? e) } }
  try { state = JSON.parse(readFileSync(stateFile, 'utf8')) } catch (e) { return { ...empty, reason: 'index unreadable: ' + (e?.message ?? e) } }
  if (refs === null || typeof refs !== 'object' || Array.isArray(refs)) refs = {}
  if (state === null || typeof state !== 'object' || Array.isArray(state)) return { ...empty, reason: 'index is not an object' }
  const wanted = Object.keys(refs).filter((ref) => REF_SHAPE.test(ref) && providerOf(ref) !== undefined)
  const accounts = Array.isArray(state.accounts) ? state.accounts : []
  const known = new Set(accounts.map((a) => a?.credentialRef).filter((r) => typeof r === 'string' && r !== ''))
  const present = new Set(wanted)
  return {
    accounts: accounts.length,
    credentialRefs: wanted.length,
    missing: wanted.filter((ref) => !known.has(ref)),
    extra: [...known].filter((ref) => !present.has(ref)),
  }
}
