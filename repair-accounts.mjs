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
import { readFileSync, writeFileSync, existsSync, renameSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import YAML from 'yaml'

const PREFIX_TO_PROVIDER = [
  ['CODEARTS', 'codearts'], ['BUDDY', 'buddy'], ['WORKBUDDY', 'workbuddy'],
  ['LOBSTERAI', 'lobsterai'], ['QODERCN', 'qodercn'], ['QODER', 'qoder'],
  ['TRAE', 'trae'], ['CLINE', 'cline'], ['LOOMY', 'loomy'], ['RACCOON', 'raccoon'],
  ['MINIMAX', 'minimax'], ['ZCODE', 'zcode'], ['OPENCODE', 'opencode'], ['GEMINI', 'gemini'],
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
    if (!Number.isFinite(n) || n <= 0) continue
    if (n < 1e12) n *= 1000
    return n
  }
  return 0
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

  const refs = YAML.parse(readFileSync(credFile, 'utf8'))?.refs ?? {}
  const state = JSON.parse(readFileSync(stateFile, 'utf8'))
  const accounts = Array.isArray(state.accounts) ? state.accounts : []
  const known = new Set(accounts.map(a => a.credentialRef).filter(Boolean))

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
      refreshable: true,
      nickname: payload.nickname || payload.email || payload.phone || (provider + ' account'),
      createdAt: 0,
      expiresAt: expiryOf(payload),
    })
    known.add(ref)
  }

  if (added.length === 0 || dryRun) return { added, total: accounts.length, dryRun }
  const next = { ...state, accounts: [...accounts, ...added] }
  copyFileSync(stateFile, stateFile + '.before-repair.bak')
  const tmp = stateFile + '.repair.tmp'
  writeFileSync(tmp, JSON.stringify(next, null, 2))
  renameSync(tmp, stateFile)
  return { added, total: next.accounts.length }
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
