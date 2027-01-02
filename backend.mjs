/**
 * XIOM Desktop — backend (Electron-independent).
 * Boots a cordis container with the real DSH host services the plugin expects
 * (llm / webServer / settings / credentials / connection) and applies the
 * unmodified dsh-xdpool plugin, so every lane (account pool, aggregate,
 * combos, free lane, login channels) behaves exactly as in DSH.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomBytes, pbkdf2, createCipheriv, createDecipheriv } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import * as xdpool from 'dsh-xdpool'
import { repairChannelAccounts, inspectChannelAccounts } from './repair-accounts.mjs'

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
/* An envelope comes from a file the user opened, so `iterations` is attacker-controlled input.
   Left unbounded, a tampered backup can claim 10^12 rounds and freeze this process inside the
   KDF; run synchronously it freezes every request (and the UI) while it does. Accept the range
   real cards emit (310000 today, generous for legacy or newer cards) and run pbkdf2 off the
   event loop. */
const BACKUP_ITERATIONS_MIN = 10000
const BACKUP_ITERATIONS_MAX = 2000000
function backupIterations(raw) {
  if (raw === undefined || raw === null) return BACKUP_ITERATIONS
  const n = Number(raw)
  if (!Number.isFinite(n)) return BACKUP_ITERATIONS
  if (n < BACKUP_ITERATIONS_MIN || n > BACKUP_ITERATIONS_MAX) {
    throw new Error('envelope iterations out of range: ' + String(raw))
  }
  return Math.trunc(n)
}
function backupKey(password, salt, iterations) {
  return new Promise((resolve, reject) => {
    pbkdf2(Buffer.from(String(password), 'utf8'), salt, iterations, 32, 'sha256', (err, key) => (err ? reject(err) : resolve(key)))
  })
}
async function encryptBackupPayload(plaintext, password) {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', await backupKey(password, salt, BACKUP_ITERATIONS), iv)
  const data = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final(), cipher.getAuthTag()])
  return {
    format: BACKUP_FORMAT, version: 1,
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    iterations: BACKUP_ITERATIONS, data: data.toString('base64'),
  }
}
async function decryptBackupPayload(envelope, password) {
  const salt = Buffer.from(String(envelope?.salt ?? ''), 'base64')
  const iv = Buffer.from(String(envelope?.iv ?? ''), 'base64')
  const raw = Buffer.from(String(envelope?.data ?? ''), 'base64')
  if (raw.length <= 16) throw new Error('envelope is empty')
  const iterations = backupIterations(envelope?.iterations)
  const key = await backupKey(password, salt, iterations)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(raw.subarray(raw.length - 16))
  return Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString('utf8')
}
/* Exported for the crypto tests: envelope handling is pure and must be verifiable without booting
   the whole pool. */
export { encryptBackupPayload, decryptBackupPayload, BACKUP_ITERATIONS_MIN, BACKUP_ITERATIONS_MAX }

function sendJsonResponse(res, code, body) {
  const text = JSON.stringify(body)
  res.statusCode = code
  res.setHeader('content-type', 'application/json')
  res.setHeader('content-length', String(Buffer.byteLength(text)))
  res.end(text)
}

export async function startBackend({ dataDir, host = '127.0.0.1', port = 0, uiPassword, dshHome }) {
  // The credential document and the pool state both live in the DSH home, so XIOM and
  // DSH see the same accounts, keys and chains.
  const DSH_HOME = dshHome ?? join(homedir(), '.dsh')
  // NOTE (store split, deliberate): the plugin resolves its aggregate document as
  // `${process.env.DSH_HOME ?? homedir()}/.xdpool/aggregate.json` (its store.ts), while the
  // credential document, channel-pack state, channel-usage and sticky-affinity all resolve to
  // the DSH home (~/.dsh). DSH_HOME is therefore left UNSET: setting it to ~/.dsh would also
  // flip the pack's poolHoldsAccounts() probe and hand the buddy/workbuddy lanes back to the
  // plugin's own account pool. The chains (路由) and aggregate providers of XIOM live in
  // ~/.xdpool/aggregate.json — that is the file the 路由 page reads and writes.
  const AGGREGATE_FILE = join(process.env.DSH_HOME ?? homedir(), '.xdpool', 'aggregate.json')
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

  // ---- credentials: DSH's own provider, pointed at the DSH credential document.
  // The login channels (CodeArts/Qoder/TRAE/Loomy/Raccoon/MiniMax/Gemini) keep their
  // secrets in <dshHome>/.credentials.yaml under `refs:`, and the pack resolves them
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
      const chunks = []
      for await (const c of req) chunks.push(c)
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
              try { plain = await decryptBackupPayload(sealed, String(secret)) }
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
          let sealed
          try {
            const parsed = JSON.parse(buf.toString('utf8'))
            const value = parsed?.result?.value
            if (parsed?.result?.ok !== false && value && value.payload !== undefined) {
              parsed.result.value = {
                envelope: await encryptBackupPayload(JSON.stringify(value.payload), sealPassword),
                warnings: Array.isArray(value.warnings) ? value.warnings : [],
              }
              sealed = Buffer.from(JSON.stringify(parsed))
            }
          } catch (e) { warn('backup seal failed, returning the pack answer unsealed:', e?.message ?? e) }
          if (sealed !== undefined) {
            res.setHeader('content-type', 'application/json')
            res.setHeader('content-length', String(sealed.length))
            res.end(sealed)
            return
          }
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
    const repaired = repairChannelAccounts(DSH_HOME)
    if (repaired.added?.length) log('restored ' + repaired.added.length + ' login-channel account(s) from the credential store')
  } catch (e) { warn('channel account repair skipped:', e?.message ?? e) }

  root.plugin(LlmRuntime)
  root.plugin(WebServer, { host, port })
  root.plugin(FileSettings)
  root.plugin(LocalCredentialProvider, { dshHome: DSH_HOME, watch: true })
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
    const health = inspectChannelAccounts(DSH_HOME)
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
      await fetch(base + '/plugins/dsh-xdpool/models/refresh', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })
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
