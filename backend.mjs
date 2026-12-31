/**
 * XIOM Desktop — backend (Electron-independent).
 * Boots a cordis container with the host services the pool plugin expects
 * (llm / webServer / settings / credentials / connection) and applies the
 * unmodified dsh-xdpool plugin, so every lane (account pool, aggregate,
 * combos, free lane, login channels) behaves exactly as it does under its own host.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomBytes, pbkdf2Sync, createCipheriv, createDecipheriv } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import * as xdpool from 'dsh-xdpool'
import { repairChannelAccounts, inspectChannelAccounts } from './repair-accounts.mjs'
import { ensurePoolHome } from './pool-home.mjs'

const log = (...a) => console.log('[xiom]', ...a)
const warn = (...a) => console.warn('[xiom]', ...a)

// ---- backup sealing (xdpoolBackupSeal) -----------------------------------------------------
// backup.export answers with PLAIN TEXT credentials — refs plus live session tokens — and that
// answer is fetched over loopback HTTP into the renderer, where devtools, an injected script or
// any page in the same origin could read it. The pack has no server-side crypto (the upstream
// card encrypts in the page), so XIOM seals the payload here instead: the renderer sends the
// password with the request, the pack never sees it, and the credentials never leave this
// process unencrypted. Import mirrors it — the renderer forwards the envelope, this process
// decrypts it, and the pack only ever receives plaintext from inside the backend.
// The wire format is byte-compatible with the upstream card's WebCrypto envelope, so backups
// made by either side stay restorable by the other.
const BACKUP_FORMAT = 'dsh-xdpool/backup-encrypted'
const BACKUP_ITERATIONS = 310000
function backupKey(password, salt, iterations) {
  return pbkdf2Sync(Buffer.from(String(password), 'utf8'), salt, iterations, 32, 'sha256')
}
function encryptBackupPayload(plaintext, password) {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', backupKey(password, salt, BACKUP_ITERATIONS), iv)
  const data = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final(), cipher.getAuthTag()])
  return {
    format: BACKUP_FORMAT, version: 1,
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    iterations: BACKUP_ITERATIONS, data: data.toString('base64'),
  }
}
function decryptBackupPayload(envelope, password) {
  const salt = Buffer.from(String(envelope?.salt ?? ''), 'base64')
  const iv = Buffer.from(String(envelope?.iv ?? ''), 'base64')
  const raw = Buffer.from(String(envelope?.data ?? ''), 'base64')
  if (raw.length <= 16) throw new Error('envelope is empty')
  const iterations = Number.isFinite(envelope?.iterations) ? envelope.iterations : BACKUP_ITERATIONS
  const decipher = createDecipheriv('aes-256-gcm', backupKey(password, salt, iterations), iv)
  decipher.setAuthTag(raw.subarray(raw.length - 16))
  return Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString('utf8')
}
function sendJsonResponse(res, code, body) {
  const text = JSON.stringify(body)
  res.statusCode = code
  res.setHeader('content-type', 'application/json')
  res.setHeader('content-length', String(Buffer.byteLength(text)))
  res.end(text)
}

function backupSealFailure(rpcId) {
  return Buffer.from(JSON.stringify({
    type: 'server-response', rpcId,
    result: { ok: false, error: { message: '备份加密失败，请重试。' } },
  }))
}

/** Seal a backup.export answer without ever returning its plaintext on failure. */
export function sealBackupExportResponse(buf, password) {
  let parsed
  try {
    parsed = JSON.parse(buf.toString('utf8'))
    const value = parsed?.result?.value
    if (parsed?.result?.ok === false || !value || typeof value !== 'object' || value.payload === undefined) {
      return { sealed: false, body: backupSealFailure(parsed?.rpcId) }
    }
    parsed.result.value = {
      envelope: encryptBackupPayload(JSON.stringify(value.payload), password),
      warnings: Array.isArray(value.warnings) ? value.warnings : [],
    }
    return { sealed: true, body: Buffer.from(JSON.stringify(parsed)) }
  } catch {
    return { sealed: false, body: backupSealFailure(parsed?.rpcId) }
  }
}

export async function startBackend({ dataDir, host = '127.0.0.1', port = 0, uiPassword, poolHome }) {
  // The plugin reads every path from DSH_HOME, so XIOM points that variable at its own pool
  // folder (<dataDir>/pool) before the plugin loads. pool-home.mjs copies the old files there
  // once; until that ran, the variables below still name the folders the previous install used.
  const POOL_HOME = poolHome ?? ensurePoolHome({ dataDir, log: (line) => log(line) }).home
  // NOTE (store split, deliberate): the aggregate document resolves as
  // `${DSH_HOME ?? homedir()}/.xdpool/aggregate.json` (its store.ts), while the credential
  // document, channel-pack state, channel-usage and sticky-affinity all resolve to DSH_HOME.
  // Setting DSH_HOME to XIOM's own folder keeps both bases inside it. The pack also decides
  // whether buddy/workbuddy come from its own account file by looking for
  // <DSH_HOME>/.xdpool/accounts.json; the migration copies that file when it exists, so the
  // choice stays what the previous install had.
  process.env.DSH_HOME = POOL_HOME
  // The vendored channel pack ships its own OpenAI gateway: on by default, bound to 8326 — the
  // exact port XIOM's public gateway publishes. Left on, a fresh profile lets the pack bind 8326
  // first and XIOM's gateway is pushed to 8327 on first launch. XIOM is the only gateway here;
  // an explicit user choice is still honoured.
  if (process.env.DSH_OPENAI_GATEWAY_ENABLED === undefined) process.env.DSH_OPENAI_GATEWAY_ENABLED = '0'
  const AGGREGATE_FILE = join(POOL_HOME, '.xdpool', 'aggregate.json')
  if (!existsSync(AGGREGATE_FILE)) warn('aggregate store missing: ' + AGGREGATE_FILE + ' — 路由 will start empty')
  else log('aggregate store: ' + AGGREGATE_FILE)
  const root = new Context()
  root.provide('logger', {
    info: log, warn, error: warn, debug: () => {},
    extend: () => ({ info: log, warn, error: warn, debug: () => {} }),
  })

  // ---- settings: file-backed namespace store (the real SettingsForms wants a
  // profile/patch layer that only exists inside DSH; this is the same contract
  // the card uses: update(ns, patch) / installSection(owner, ns, schema, entry, hooks))
  class FileSettings extends Service {
    store = {}
    hooks = {}
    constructor(ctx) {
      super(ctx, 'settings')
      const file = join(dataDir, 'settings.json')
      if (existsSync(file)) { try { this.store = JSON.parse(readFileSync(file, 'utf8')) } catch { this.store = {} } }
      this.file = file
    }
    persist() { try { mkdirSync(dirname(this.file), { recursive: true }); writeFileSync(this.file, JSON.stringify(this.store, null, 2)) } catch (e) { warn('settings persist failed', e.message) } }
    async update(ns, patch) {
      Object.assign(this.store[ns] ||= {}, patch)
      this.persist()
      this.hooks[ns]?.onChange?.()
    }
    installSection(owner, ns, schema, entry, hooks) {
      this.store[ns] = { ...(entry ?? {}), ...(this.store[ns] ?? {}) }
      hooks?.setSource?.(() => this.store[ns])
      this.hooks[ns] = hooks
    }
  }

  // ---- credentials: the pool's own provider, pointed at XIOM's credential document.
  // The login channels (CodeArts/Qoder/TRAE/Loomy/Raccoon/MiniMax/Gemini) keep their
  // secrets in <poolHome>/.credentials.yaml under `refs:`, and the pack resolves them
  // through this service. A private JSON store here would answer "not found" for every
  // existing account — which is exactly what made signed-in channels look logged-out
  // and unrefreshable.
  // ---- connection: minimal stand-in for the DSH client-connection service.
  // The vendored channel pack registers Fetch routes here; each is bridged onto
  // webServer with node:req -> Fetch Request -> Response -> node:res.
  class FetchConnection extends Service {
    routes = new Map()
    constructor(ctx) {
      super(ctx, 'connection')
      this.fetch = {
        register: (route) => {
          if (this.routes.has(route.path)) throw new Error(`connection: exact Fetch route "${route.path}" is already registered`)
          this.routes.set(route.path, route)
          const webServer = root.webServer
          if (!webServer) throw new Error('connection: webServer not available when registering ' + route.path)
          const dispose = webServer.register({
            kind: 'exact', path: route.path,
            handler: (req, res) => this.bridge(route, req, res),
          })
          return () => { this.routes.delete(route.path); dispose() }
        },
      }
      this.rpc = { call: async () => { throw new Error('rpc not available') } }
    }
    async bridge(route, req, res) {
      /* The pack's own routes are loopback-only but not size-limited: a backup import is the one
         big body expected here. Cap it (and check the declaration first) so a runaway upload
         cannot fill memory. */
      const BRIDGE_MAX = 64 * 1024 * 1024
      const refuse = () => {
        res.statusCode = 413
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: 'body is too large (max 64 MiB)' }))
      }
      const declared = Number(req.headers['content-length'] ?? 0)
      if (Number.isFinite(declared) && declared > BRIDGE_MAX) return refuse()
      const chunks = []
      let size = 0
      for await (const c of req) {
        size += c.length
        if (size > BRIDGE_MAX) return refuse()
        chunks.push(c)
      }
      const body = Buffer.concat(chunks)
      // Backup sealing, request side: strip the password before the pack sees it, and turn a
      // sealed import back into the plain payload the pack expects.
      let forwardBody = body
      let sealPassword = ''
      if (route.path === '/api/channel-pack' && body.length > 0) {
        try {
          const doc = JSON.parse(body.toString('utf8'))
          const call = doc?.payload
          if (doc?.method === 'channel-pack' && call && typeof call.method === 'string') {
            if (call.method === 'backup.export' && typeof call.payload?.password === 'string' && call.payload.password.length >= 8) {
              sealPassword = call.payload.password
              call.payload = {}
              forwardBody = Buffer.from(JSON.stringify(doc))
            } else if (call.method === 'backup.import' && (call.payload?.__xiomSealed || call.payload?.payload?.__xiomSealed)) {
              // the card calls callPack("backup.import", { payload }), so the sealed envelope can sit
              // either at payload.sealed (bare call) or at payload.payload.sealed (page shape).
              const sealed = call.payload?.__xiomSealed ?? call.payload?.payload?.__xiomSealed
              const secret = call.payload?.__xiomPassword ?? call.payload?.payload?.__xiomPassword ?? ''
              const rpcId = doc.rpcId
              let plain
              try { plain = decryptBackupPayload(sealed, String(secret)) }
              catch { return sendJsonResponse(res, 200, { type: 'server-response', rpcId, result: { ok: false, error: { message: '密码不对，或文件已损坏。' } } }) }
              let payload
              try { payload = JSON.parse(plain) }
              catch { return sendJsonResponse(res, 200, { type: 'server-response', rpcId, result: { ok: false, error: { message: '这份备份的内容读不出来。' } } }) }
              call.payload = { payload }
              forwardBody = Buffer.from(JSON.stringify(doc))
            }
          }
        } catch { /* not a JSON RPC document: forward untouched */ }
      }
      const url = new URL(req.url, 'http://' + (req.headers.host ?? '127.0.0.1'))
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v); else if (Array.isArray(v)) v.forEach(x => headers.append(k, x))
      if (forwardBody.length) headers.set('content-length', String(forwardBody.length))
      const request = new Request(url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : forwardBody, signal: AbortSignal.timeout(120_000) })
      try {
        const response = await route.fetch(request)
        res.statusCode = response.status
        response.headers.forEach((v, k) => { if (!['content-encoding', 'transfer-encoding', 'content-length', 'connection'].includes(k.toLowerCase())) res.setHeader(k, v) })
        const buf = Buffer.from(await response.arrayBuffer())
        // Backup sealing, response side: swap the plaintext payload for its envelope.
        if (sealPassword !== '') {
          const sealed = sealBackupExportResponse(buf, sealPassword)
          if (!sealed.sealed) warn('backup seal failed; refusing to return the pack answer unsealed')
          res.setHeader('content-type', 'application/json')
          res.setHeader('content-length', String(sealed.body.length))
          res.end(sealed.body)
          return
        }
        res.setHeader('content-length', String(buf.length))
        res.end(buf)
      } catch (e) {
        if (!res.headersSent) res.statusCode = 500
        res.end(String(e?.message ?? e))
      }
    }
  }

  // Self-heal the login-channel index before anything reads it: a scan login writes only
  // the credential, so a lost/emptied index leaves live sessions reading as logged out.
  try {
    const repaired = repairChannelAccounts(POOL_HOME)
    if (repaired.added?.length) log('restored ' + repaired.added.length + ' login-channel account(s) from the credential store')
  } catch (e) { warn('channel account repair skipped:', e?.message ?? e) }

  root.plugin(LlmRuntime)
  root.plugin(WebServer, { host, port })
  root.plugin(FileSettings)
  root.plugin(LocalCredentialProvider, { dshHome: POOL_HOME, watch: true })
  await new Promise(r => setTimeout(r, 200))
  root.plugin(FetchConnection)
  await new Promise(r => setTimeout(r, 100))

  // The pack injects ['credentials','commands','llm']; provide an inert commands service.
  class NoCommands extends Service { constructor(ctx) { super(ctx, 'commands') } }
  root.plugin(NoCommands)
  await new Promise(r => setTimeout(r, 100))

  root.plugin(xdpool, {})
  // Wait for the plugin's own loopback shims to come up (they are what the
  // OpenAI gateway and the adapters talk to).
  const deadline = Date.now() + 20_000
  let status
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 300))
    try {
      const r = await fetch(`http://127.0.0.1:${root.webServer.port}/plugins/dsh-xdpool/status?region=cn`)
      status = await r.json()
      if (status?.shim?.running) break
    } catch {}
  }

  // Warm the plugin's own stores before the window opens: the chains and the aggregate
  // roster are loaded lazily on first read, and a card that asks inside that window shows
  // an empty 路由 page even though the document on disk already holds the user's chains.
  for (const path of ['/plugins/dsh-xdpool/combos', '/plugins/dsh-xdpool/aggregate', '/plugins/dsh-xdpool/channels', '/plugins/dsh-xdpool/usage']) {
    try { await fetch('http://127.0.0.1:' + root.webServer.port + path) } catch {}
  }

  // The chain roster is only complete once every login channel has answered the host's
  // model listing, and a channel that has not been discovered yet answers EMPTY (silently,
  // no error) for the first minute of the process. Left alone, 路由 reports the user's
  // members as 不在册 and the executor rotates over the pool members only, so nudge the
  // catalogue in the background as soon as the window is up.
  void warmModelCatalog(root)

  // Say out loud when the login-channel index and the credential document disagree: the index
  // is repaired silently at boot, and a silent repair hides the fact that something emptied it.
  const warnings = []
  try {
    const health = inspectChannelAccounts(POOL_HOME)
    if (health.credentialRefs > 0 && health.accounts === 0) {
      warnings.push('登录通道索引是空的：凭据里仍有 ' + health.credentialRefs + ' 条登录记录，账号池会全部读成未登录。重启 XIOM 会自动重建。')
    } else if (health.missing.length > 0) {
      warnings.push('有 ' + health.missing.length + ' 条登录凭据没有对应的账号行（' + health.missing.slice(0, 3).join('、') + (health.missing.length > 3 ? ' 等' : '') + '）：重启 XIOM 会自动补齐。')
    }
    if (health.extra.length > 0) {
      warnings.push('账号索引里有 ' + health.extra.length + ' 行指向已不存在的凭据（' + health.extra.slice(0, 3).join('、') + (health.extra.length > 3 ? ' 等' : '') + '），可在账号池里删掉。')
    }
  } catch (e) { warn('account index inspection failed:', e?.message ?? e) }
  for (const w of warnings) warn(w)

  return { root, webServer: root.webServer, status, dataDir, uiPassword, warnings }
}

/**
 * Make the chain roster whole without blocking startup.
 *
 * Reads the combos document and, while it looks incomplete (a chain with members the
 * roster cannot resolve, or fewer candidates than the pool alone provides), asks the
 * plugin to re-discover its channel catalogues and checks again. Gives up after three
 * rounds so a genuinely unauthenticated channel cannot keep this loop alive.
 */
async function warmModelCatalog(root) {
  const base = 'http://127.0.0.1:' + root.webServer.port
  const readCombos = async () => {
    try { return await (await fetch(base + '/plugins/dsh-xdpool/combos')).json() } catch { return undefined }
  }
  const incomplete = (doc) => {
    if (doc === undefined) return true
    const combos = Array.isArray(doc.combos) ? doc.combos : []
    if (combos.some((c) => (Array.isArray(c?.missing) ? c.missing.length : 0) > 0)) return true
    return (Array.isArray(doc.candidates) ? doc.candidates.length : 0) < 40
  }
  if (!incomplete(await readCombos())) return
  log('chain roster incomplete — re-discovering channel models')
  for (let round = 0; round < 3; round++) {
    try {
      /* 走同一个入口，这样「刚刷过就别再刷」对两条启动路径都生效。 */
      await refreshPoolCatalog(root, { force: round > 0 })
    } catch (e) { warn('model discovery failed:', e?.message ?? e) }
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 3000))
      if (!incomplete(await readCombos())) { log('chain roster complete'); return }
    }
  }
  warn('chain roster still incomplete — some 路由 members may read as 不在册')
}

/** Turn the pool relay on with a stable key (desktop default).
 *
 *  The port is a parameter, never a guess: the pool's own default is 8326, the port XIOM's public
 *  gateway publishes, so a relay that picks its own number evicts the gateway. And the answer is
 *  read, not assumed — the pool returns 200 even when its listener refused the port, and trusting
 *  the status code made XIOM print "pool relay on …" for a relay that was not there. */
/** The pool's relay document, as the plugin reports it right now.
 *
 *  Read on its own so the guard (relay-guard.mjs) can ask "is this the relay XIOM wants" without
 *  also asking the pool to change something — a repair that always writes would oscillate against
 *  a user who deliberately switched the relay off. */
export async function readRelay(root) {
  const base = `http://127.0.0.1:${root.webServer.port}/plugins/dsh-xdpool/relay`
  const answer = await fetch(base)
  if (answer.ok !== true) throw new Error('中继文档回了 HTTP ' + answer.status)
  return await answer.json()
}

export async function enableRelay(root, { port = 8331, host = '127.0.0.1', lan = false } = {}) {
  const base = `http://127.0.0.1:${root.webServer.port}/plugins/dsh-xdpool/relay`
  const cur = await readRelay(root)
  if (cur.enabled && cur.port === port && cur.listening !== false) return cur
  const key = cur.key || randomBytes(24).toString('base64url')
  const r = await fetch(base, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, port, host: lan ? '0.0.0.0' : host, key }),
  })
  const next = await r.json()
  if (next?.listening === false || (typeof next?.error === 'string' && next.error !== '')) {
    const error = new Error('中继没能在 ' + host + ':' + port + ' 监听：' + (next?.error || '未知原因'))
    error.relay = next
    throw error
  }
  return next
}

/** The pool's login-channel roster: which channel ids exist at all.
 *
 *  The gateway needs this to tell "this prefix is a channel the user logged out" from "this
 *  prefix is not a pool channel at all" (a combo, an unknown relay entry). Read-only. */
export async function readChannelRoster(root) {
  const base = `http://127.0.0.1:${root.webServer.port}/plugins/dsh-xdpool/channels`
  const answer = await fetch(base)
  if (answer.ok !== true) throw new Error('通道名单回了 HTTP ' + answer.status)
  const doc = await answer.json()
  const list = Array.isArray(doc?.channels) ? doc.channels : []
  return new Set(list.map((row) => String(row?.id ?? '')).filter((id) => id !== ''))
}

/** Ask the pool to re-discover its channel catalogues.
 *
 *  The pool caches the model list across logins and logouts, and /v1/models forwards that cache
 *  as-is. Without this nudge a channel logged out an hour ago keeps its models on the list and a
 *  channel just logged in has none. Returns the pool's own answer (not a promise of success). */
/* A refresh is a full re-discovery of every channel's catalogue. Two callers run at boot (the
   chain-roster warm-up and the account sync), and paying for the same scan twice is pure waste. */
const POOL_CATALOG_MIN_GAP_MS = 60000
let lastPoolCatalogRefreshAt = 0
export const poolCatalogRefreshedAt = () => lastPoolCatalogRefreshAt

/** Align the pool's shared-model list with what XIOM can actually serve.
 *
 *  The pool's relay serves only the ids on its Gateway picker (`relay.models`), and a model that is
 *  logged in but missing from that list answers 403 `model_not_shared` — measured: a buddy account
 *  with credits had 43 catalogue rows, none of them shared, so every buddy model failed while the
 *  same channel served combos fine. XIOM is the only consumer of this relay, so the list it keeps
 *  is "the models whose channel has a live account".
 *
 *  `mode` is the pool's own setting: 'pool' means "share everything" and already covers every
 *  channel, so nothing is written then. Order-insensitive compare keeps a quiet minute quiet. */
export async function sharePoolModels(root, ids, { mode = '', shared = null } = {}) {
  if (mode === 'pool') return { changed: false, skipped: 'pool-shares-everything' }
  const want = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id ?? '')).filter((id) => id !== ''))]
  const have = Array.isArray(shared) ? [...new Set(shared.map((id) => String(id ?? '')).filter((id) => id !== ''))] : null
  if (have !== null && have.length === want.length && want.every((id) => have.includes(id))) {
    return { changed: false, count: want.length, added: [], removed: [] }
  }
  const base = `http://127.0.0.1:${root.webServer.port}/plugins/dsh-xdpool/relay`
  const answer = await fetch(base, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ models: want, modelsMode: 'custom' }),
  })
  if (answer.ok !== true) throw new Error('共享清单写回 HTTP ' + answer.status)
  const added = have === null ? [] : want.filter((id) => !have.includes(id))
  const removed = have === null ? [] : have.filter((id) => !want.includes(id))
  return { changed: true, count: want.length, added, removed }
}

/** Model ids the pool lists for channels that can answer right now.
 *
 *  The relay document carries `candidates`: every model of every channel the pool knows about,
 *  with an account or not. XIOM's own catalogue only keeps rows it has seen, so a channel pruned
 *  while it was logged out stays invisible after the user logs it in again. Taking the ids from
 *  the pool instead is what makes a fresh login usable. Order is the pool's; duplicates dropped. */
export function modelsForLiveChannels(candidates, { channels, live, dead = new Set(), usable = () => true } = {}) {
  const roster = channels instanceof Set ? channels : new Set()
  const liveSet = live instanceof Set ? live : new Set()
  const deadSet = dead instanceof Set ? dead : new Set()
  const out = []
  const seen = new Set()
  for (const row of Array.isArray(candidates) ? candidates : []) {
    const id = String(row?.id ?? '')
    if (id === '' || seen.has(id) || usable(id) !== true) continue
    const cut = id.indexOf(':')
    const channel = cut > 0 ? id.slice(0, cut) : ''
    if (channel === '' || !roster.has(channel)) continue
    if (!liveSet.has(channel) || deadSet.has(channel)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export async function refreshPoolCatalog(root, { force = false } = {}) {
  if (!force && Date.now() - lastPoolCatalogRefreshAt < POOL_CATALOG_MIN_GAP_MS) return { skipped: true }
  const base = `http://127.0.0.1:${root.webServer.port}/plugins/dsh-xdpool/models/refresh`
  const answer = await fetch(base, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })
  if (answer.ok !== true) throw new Error('模型目录刷新回了 HTTP ' + answer.status)
  lastPoolCatalogRefreshAt = Date.now()
  try { return await answer.json() } catch { return null }
}
