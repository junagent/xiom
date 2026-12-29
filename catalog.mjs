import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/*
 * catalog.mjs — what we have actually measured about each model.
 *
 * The pool's /v1/models carries id/object/created/owned_by and nothing else: no context
 * length, no tool support, no latency, no idea that six of the entries are channels that
 * were logged out a week ago. Everything XIOM learns by calling a model lands here, on disk,
 * so it survives a restart and can be shown as a menu instead of a dump.
 */

const int = (value) => (Number.isFinite(Number(value)) ? Math.round(Number(value)) : 0)
/* lastError comes from upstream bodies and is shown in the panel: a line break or control
   character in it would break the row it is drawn into. */
const text = (value, max = 160) => String(value ?? '')
  .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ')
  .trim()
  .slice(0, max)
const CAPABILITY_KEYS = ['tools', 'vision', 'jsonSchema', 'streaming']
const CAPABILITY_TTL_MS = 30 * 24 * 60 * 60 * 1000

function normalizeCapabilityEvidence(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const key of CAPABILITY_KEYS) {
    const item = source[key]
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const at = Number(item.verifiedAt)
    if (typeof item.value !== 'boolean' || !Number.isFinite(at) || at <= 0) continue
    out[key] = {
      value: item.value,
      level: ['provider_declared', 'catalog_verified', 'probe_verified', 'live_call', 'user_confirmed'].includes(item.level)
        ? item.level : 'unknown',
      verifiedAt: at,
      protocol: text(item.protocol, 80),
      endpoint: text(item.endpoint, 120),
    }
  }
  return out
}

/** Tag every catalogue row with whether its channel can answer today.
 *
 *  The catalogue keeps what XIOM measured, and it survives a logout on purpose (the latency and
 *  "supports tools" facts are still true of the model). But a channel the user logged out must not
 *  be presented as available, so each row gets `channelLive`: false when the pool knows the
 *  channel (it is in the login roster) and no account row exists for it. Rows without a channel
 *  prefix — direct upstream models written as `别名/模型` — are not pool channels and stay live. */
export function withChannelState(models, { live, roster } = {}) {
  const liveSet = live instanceof Set ? live : null
  const rosterSet = roster instanceof Set && roster.size > 0 ? roster : null
  return (Array.isArray(models) ? models : []).map((row) => {
    const channel = String(row?.channel ?? '')
    const known = rosterSet !== null && channel !== '' && rosterSet.has(channel)
    const liveChannel = liveSet === null ? true : liveSet.has(channel)
    return { ...row, channelLive: known ? liveChannel : true, loggedOut: known && !liveChannel }
  })
}

export function channelOf(model) {
  const id = String(model ?? '')
  const cut = id.indexOf(':')
  return cut > 0 ? id.slice(0, cut) : ''
}

const blank = (id) => ({
  id,
  channel: channelOf(id),
  alias: '',
  favorite: false,
  hidden: false,
  firstSeenAt: Date.now(),
  lastOkAt: 0,
  lastFailAt: 0,
  lastError: '',
  okCount: 0,
  failCount: 0,
  ttfbMs: null,
  supportsTools: null,
  reasoningOnly: false,
  coolingUntil: 0,
  lastProbeAt: 0,
  lastProbeOk: null,
  lastProbeMs: null,
  lastProbeNote: '',
})

export function createCatalog({ file, log = () => {} } = {}) {
  const path = String(file ?? '')
  let doc = { version: 2, models: {}, identities: {} }
  let timer = null
  let flushing = false

  function load() {
    if (path === '') return
    if (!existsSync(path)) return
    let raw = ''
    try { raw = readFileSync(path, 'utf8') } catch { return }
    try {
      const parsed = JSON.parse(raw)
      /* An array is an object too; treating it as the model table would put numeric keys in
         doc.models and make every list() row lack an id. */
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        && parsed.models !== null && typeof parsed.models === 'object' && !Array.isArray(parsed.models)) {
        /* A model id is plain ASCII on every provider we talk to. A row whose id carries U+FFFD
           came from a mangled request (a shell that re-encoded the body) and would otherwise sit
           in the panel as "combo:???" for good. Drop it on read so it cannot come back. */
        const rows = {}
        for (const [id, entry] of Object.entries(parsed.models)) {
          if (String(id).includes('\uFFFD')) continue
          rows[id] = entry
        }
        const identities = {}
        const rawIdentities = parsed.identities !== null && typeof parsed.identities === 'object' && !Array.isArray(parsed.identities)
          ? parsed.identities : {}
        for (const [id, rawIdentity] of Object.entries(rawIdentities)) {
          const canonicalId = text(rawIdentity?.canonicalId, 200)
          if (id.includes('\uFFFD') || canonicalId === '' || !Object.hasOwn(rows, id)) continue
          identities[id] = {
            canonicalId,
            source: rawIdentity?.source === 'user_confirmed' ? 'user_confirmed' : 'unknown',
            level: rawIdentity?.level === 'manual_confirmation' ? 'manual_confirmation' : 'unknown',
            verifiedAt: count(rawIdentity?.verifiedAt),
          }
        }
        doc = { version: 2, models: rows, identities }
      }
    } catch {
      /* A truncated file must not take the catalogue down: keep it aside for inspection. */
      try { writeFileSync(path + '.broken', raw) } catch { /* ignore */ }
      log('catalog was unreadable, starting a new one')
    }
  }

  function flush() {
    if (path === '' || flushing) return
    flushing = true
    const payload = JSON.stringify({ version: 2, updatedAt: Date.now(), models: doc.models, identities: doc.identities })
    try {
      mkdirSync(dirname(path), { recursive: true })
      const tmp = path + '.tmp'
      writeFileSync(tmp, payload)
      /* Windows: a reader holding catalog.json makes rename throw EPERM for a moment. One retry
         keeps a busy minute from losing the whole batch. */
      for (let attempt = 0; ; attempt++) {
        try { renameSync(tmp, path); break } catch (e) {
          if (attempt >= 4) throw e
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
        }
      }
    } catch (error) { log('catalog save failed: ' + String(error?.message ?? error)) }
    flushing = false
  }

  /* Writes are batched: a busy minute is hundreds of note() calls and one rewrite. */
  function schedule() {
    if (timer !== null) return
    timer = setTimeout(() => { timer = null; flush() }, 500)
    if (typeof timer.unref === 'function') timer.unref()
  }

  /* The file on disk may hold an older or hand-edited shape. "okCount": "5" used to concatenate
     ("5" + 1 = "51") instead of counting, and a string coolingUntil compared wrongly. Every
     field is coerced once, here, so the rest of the module only sees the declared types. */
  const count = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : 0 }
  const optInt = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : null }
  function entryOf(id) {
    const key = String(id ?? '')
    if (key === '') return null
    let entry = doc.models[key]
    if (entry === undefined || entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      entry = blank(key)
      doc.models[key] = entry
    }
    const merged = {
      ...blank(key),
      ...entry,
      id: key,
      channel: typeof entry.channel === 'string' && entry.channel !== '' ? entry.channel.slice(0, 80) : channelOf(key),
      alias: typeof entry.alias === 'string' ? entry.alias.slice(0, 40) : '',
      favorite: entry.favorite === true,
      hidden: entry.hidden === true,
      firstSeenAt: count(entry.firstSeenAt),
      lastOkAt: count(entry.lastOkAt),
      lastFailAt: count(entry.lastFailAt),
      okCount: count(entry.okCount),
      failCount: count(entry.failCount),
      ttfbMs: optInt(entry.ttfbMs),
      supportsTools: typeof entry.supportsTools === 'boolean' ? entry.supportsTools : null,
      reasoningOnly: entry.reasoningOnly === true,
      coolingUntil: count(entry.coolingUntil),
      lastProbeAt: count(entry.lastProbeAt),
      lastProbeOk: typeof entry.lastProbeOk === 'boolean' ? entry.lastProbeOk : null,
      lastProbeMs: optInt(entry.lastProbeMs),
      lastError: text(entry.lastError),
      lastProbeNote: text(entry.lastProbeNote),
      capabilityEvidence: normalizeCapabilityEvidence(entry.capabilityEvidence),
    }
    doc.models[key] = merged
    return merged
  }

  function decorate(entry) {
    if (entry === null || entry === undefined) return null
    const identity = doc.identities[entry.id] ?? null
    return {
      ...entry,
      canonicalId: identity?.canonicalId ?? null,
      canonicalEvidence: identity === null ? null : { source: identity.source, level: identity.level, verifiedAt: identity.verifiedAt },
      routeGroupId: identity === null ? 'route:' + entry.id : 'identity:' + identity.canonicalId,
    }
  }

  load()

  return {
    file: path,
    get(id) { return decorate(doc.models[String(id ?? '')] ?? null) },
    list() { return Object.values(doc.models).map((entry) => decorate({ ...blank(entry.id), ...entry })) },

    /** Feed one observed call. Called on every success and every failure the gateway sees. */
    note({ model, ok, ms, error, reasoningOnly, toolCall } = {}) {
      const entry = entryOf(model)
      if (entry === null) return null
      if (ok === true) {
        entry.okCount += 1
        entry.lastOkAt = Date.now()
        /* A rolling average weights the newest sample more, so a channel that got faster is
           visible within a few calls instead of after a hundred. */
        if (Number.isFinite(Number(ms)) && Number(ms) > 0) {
          const sample = Number(ms)
          entry.ttfbMs = entry.ttfbMs === null ? Math.round(sample) : Math.round(entry.ttfbMs * 0.6 + sample * 0.4)
        }
        if (toolCall === true) entry.supportsTools = true
        if (reasoningOnly === true) entry.reasoningOnly = true
      } else if (ok === false) {
        entry.failCount += 1
        entry.lastFailAt = Date.now()
        entry.lastError = text(error)
      }
      schedule()
      return entry
    },

    /** Capability evidence without another traffic sample. Gateway calls markModelOk (which
     *  already feeds note) and then learns the tool/reasoning flags separately; routing those
     *  through note({ok:true,...}) counted one successful call twice. */
    learn({ model, reasoningOnly, toolCall, capabilities = {}, protocol = '', endpoint = '' } = {}) {
      const entry = entryOf(model)
      if (entry === null) return null
      if (toolCall === true) entry.supportsTools = true
      if (reasoningOnly === true) entry.reasoningOnly = true
      const source = capabilities !== null && typeof capabilities === 'object' && !Array.isArray(capabilities) ? capabilities : {}
      const observed = { ...source, ...(toolCall === true ? { tools: true } : {}) }
      for (const key of CAPABILITY_KEYS) {
        if (typeof observed[key] !== 'boolean') continue
        entry.capabilityEvidence[key] = {
          value: observed[key], level: 'live_call', verifiedAt: Date.now(),
          protocol: text(protocol, 80), endpoint: text(endpoint, 120),
        }
      }
      schedule()
      return entry
    },

    capability(id, key, { protocol = '', endpoint = '', now = Date.now(), ttlMs = CAPABILITY_TTL_MS } = {}) {
      if (!CAPABILITY_KEYS.includes(key)) return null
      const entry = doc.models[String(id ?? '')]
      const evidence = entry?.capabilityEvidence?.[key]
      if (evidence === undefined) return null
      if (protocol !== '' && evidence.protocol !== protocol) return null
      if (endpoint !== '' && evidence.endpoint !== endpoint) return null
      const age = Number(now) - Number(evidence.verifiedAt)
      if (!Number.isFinite(age) || age < 0 || age > Number(ttlMs)) return { ...evidence, value: null, status: 'expired' }
      return { ...evidence, status: evidence.value === true ? 'verified' : 'failed' }
    },

    /** A probe is a deliberate measurement of one model; keep it separate from live traffic. */
    probeResult({ model, ok, ms, error, supportsTools } = {}) {
      const entry = entryOf(model)
      if (entry === null) return null
      entry.lastProbeAt = Date.now()
      entry.lastProbeOk = ok === true
      entry.lastProbeMs = Number.isFinite(Number(ms)) ? Math.round(Number(ms)) : null
      entry.lastProbeNote = text(error)
      /* 037: tool_call 分级验证结果落 supportsTools (true/false 都是证据, 与未验证 null 区分). */
      if (typeof supportsTools === 'boolean') entry.supportsTools = supportsTools
      /* The live counters belong to traffic. gateway.probe() already calls markModelOk/Fail,
         which feeds note(); incrementing okCount/failCount here too counted every probe twice
         and smoothed ttfb with the same sample twice. Probe evidence stays in lastProbe*. */
      schedule()
      return entry
    },

    /** Which cooling models to reinstate after a restart (only ones still inside their window). */
    cooling(now = Date.now()) {
      const out = []
      for (const entry of Object.values(doc.models)) if (Number(entry.coolingUntil) > now) out.push({ ...entry })
      return out
    },

    /** Delete every row that belongs to one of these channel prefixes.
     *
     *  A channel with no account cannot serve, and keeping its rows around is exactly what made
     *  the model list look like those platforms were still logged in. Called by the account
     *  watcher when a channel is logged out (or was never logged in on this machine). Returns
     *  the removed model ids so the caller can say how many it cleaned up. */
    pruneChannels(channels) {
      const set = channels instanceof Set ? channels : new Set(Array.isArray(channels) ? channels : [])
      const removed = []
      if (set.size === 0) return removed
      for (const [id, entry] of Object.entries(doc.models)) {
        const channel = typeof entry?.channel === 'string' && entry.channel !== '' ? entry.channel : channelOf(id)
        if (set.has(channel)) { delete doc.models[id]; delete doc.identities[id]; removed.push(id) }
      }
      if (removed.length > 0) { schedule(); flush() }
      return removed
    },

    /** Register model ids the pool offers for a channel that can answer, without any measurement.
     *
     *  Rows here come from calls XIOM has seen. A channel logged out for a while had its rows
     *  pruned, and nothing wrote them back when it was logged in again — measured on loomy: the
     *  new token answered 200 at the provider, but the channel stayed uncallable because its model
     *  had no row, and the shared list (built from these rows) never got it back. New ids get a
     *  blank row; existing rows are left untouched, so measured latency and tool flags survive. */
    adopt(ids) {
      const added = []
      for (const raw of Array.isArray(ids) ? ids : []) {
        const id = String(raw ?? '')
        if (id === '' || id.includes('\uFFFD')) continue
        if (doc.models[id] !== undefined) continue
        if (entryOf(id) === null) continue
        added.push(id)
      }
      if (added.length > 0) { schedule(); flush() }
      return added
    },

    /** A canonical identity is never inferred from a raw ID. Only an explicit local user
     *  confirmation creates a cross-route group; route keys and legacy IDs remain untouched. */
    setIdentity(id, canonicalId, { now = Date.now() } = {}) {
      const key = String(id ?? '')
      const entry = doc.models[key]
      if (entry === undefined) return null
      const canonical = text(canonicalId, 200)
      if (canonical === '') delete doc.identities[key]
      else doc.identities[key] = {
        canonicalId: canonical, source: 'user_confirmed', level: 'manual_confirmation', verifiedAt: count(now),
      }
      schedule()
      return decorate(entry)
    },

    patch(id, patch = {}) {
      const entry = entryOf(id)
      if (entry === null) return null
      if (typeof patch.alias === 'string') entry.alias = patch.alias.slice(0, 40)
      if (typeof patch.favorite === 'boolean') entry.favorite = patch.favorite
      if (typeof patch.hidden === 'boolean') entry.hidden = patch.hidden
      schedule()
      return entry
    },

    /** Persist a channel/model breaker deadline without exposing mutable rows from get(). */
    setCooling(id, until) {
      const entry = entryOf(id)
      if (entry === null) return null
      entry.coolingUntil = count(until)
      schedule()
      return decorate(entry)
    },

    healthOf(id, now = Date.now()) {
      const entry = doc.models[String(id ?? '')]
      if (entry === undefined) return { state: 'unknown', coolingForMs: 0, lastTtfbMs: null, failures: 0 }
      const left = Number(entry.coolingUntil) > now ? Number(entry.coolingUntil) - now : 0
      const state = left > 0 ? 'cooling' : (entry.okCount === 0 && entry.failCount === 0 ? 'unknown' : (entry.failCount > 0 && Number(entry.lastFailAt) > Number(entry.lastOkAt) ? 'failing' : 'ok'))
      return { state, coolingForMs: left, lastTtfbMs: entry.ttfbMs, failures: entry.failCount }
    },

    summary() {
      const all = Object.values(doc.models)
      return {
        tracked: all.length,
        favorite: all.filter((entry) => entry.favorite === true).length,
        hidden: all.filter((entry) => entry.hidden === true).length,
        toolsOk: all.filter((entry) => entry.supportsTools === true).length,
        reasoningOnly: all.filter((entry) => entry.reasoningOnly === true).length,
        probed: all.filter((entry) => entry.lastProbeAt > 0).length,
        cooling: all.filter((entry) => Number(entry.coolingUntil) > Date.now()).length,
      }
    },

    flush,
    close() { if (timer !== null) { clearTimeout(timer); timer = null } flush() },
  }
}
