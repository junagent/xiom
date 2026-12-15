/**
 * XIOM capability catalog.
 *
 * Two separate stores know different halves of "what can this model do":
 *
 *   - channel-pack (`model.list`, one call per provider) knows contextWindow, maxTokens,
 *     input modalities and whether the model reasons at all;
 *   - the pool's own lane status (`/plugins/dsh-xdpool/status?region=…`) knows the exact
 *     reasoning rungs a model accepts (`supportedEfforts`), but only for the models of the
 *     lane it is asked about.
 *
 * This module joins them onto the ids the gateway actually serves, and answers one question:
 * for each model a client can call right now, what should a client be told about it?
 */
import { readFileSync } from 'node:fs'

/** Every reasoning rung pi-ai knows, in escalation order. A wire value of null = "supported, send nothing". */
export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** What to advertise when a source says "this model reasons" but not which rungs it accepts.
 *  Offering fewer rungs than a channel supports costs nothing; offering rungs it does not
 *  support only costs tokens (the pool silently falls back to its default). */
export const DEFAULT_EFFORTS = ['low', 'medium', 'high']

/** Split an id the gateway serves into its route prefix and the model's own name.
 *  Pool models arrive as `channel:model`, general-upstream models as `alias/model`; in both
 *  shapes the prefix is a route, not part of the name. */
export function splitServedId(id) {
  const colon = id.indexOf(':')
  const channel = colon === -1 ? '' : id.slice(0, colon)
  const slash = colon === -1 ? id.indexOf('/') : -1
  const alias = slash > 0 ? id.slice(0, slash) : ''
  const bare = colon !== -1 ? id.slice(colon + 1) : (slash > 0 ? id.slice(slash + 1) : id)
  return { channel, alias, bare }
}

/** The name a human should see. The id stays machine-shaped (`channel:model`, `alias/model`)
 *  because that is what routes the call, so the name has to carry the route in words instead:
 *  `GLM-5.1 · x0.83 (trae)`, `mock-small (my-upstream)`. Two channels serving one model name
 *  therefore stay distinguishable in a picker that only shows names. */
export function displayName({ packedName, laneName, bare, prefix }) {
  const pretty = [packedName, laneName]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .find((value) => value !== '') ?? ''
  const label = pretty === '' ? bare : pretty
  return prefix === '' ? label : label + ' (' + prefix + ')'
}

const rpcId = () => 'xiom-cap-' + Math.random().toString(36).slice(2, 10)

/** POST the channel-pack RPC envelope. Returns the `result` object, or null when it failed. */
export async function packRpc(base, method, payload, timeoutMs) {
  let answer
  try {
    answer = await fetch(base + '/api/channel-pack', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: rpcId(), method: 'channel-pack', payload: { method, payload } }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    /* One slow or wedged channel must not sink the whole catalogue: null here only costs that
       channel its contextWindow/maxTokens numbers, and it shows up as an unknown channel. The
       pack answers these RPCs in 1-7s depending on how warm the channel is, so a timeout is a
       normal event, not an error worth propagating. */
    return null
  }
  if (!answer.ok) return null
  const envelope = await answer.json().catch(() => null)
  const result = envelope?.result
  if (result == null || result.ok === false) return null
  return result.value ?? {}
}

/** GET a pool lane status; the answer carries supportedEfforts per model. */
async function laneStatus(base, region, timeoutMs) {
  try {
    const answer = await fetch(base + '/plugins/dsh-xdpool/status?region=' + encodeURIComponent(region), { signal: AbortSignal.timeout(timeoutMs) })
    if (!answer.ok) return null
    return await answer.json().catch(() => null)
  } catch { return null }
}

/** Providers that hold at least one account, read straight from the pack's own index. */
export function providersFromState(stateFile) {
  try {
    const state = JSON.parse(readFileSync(stateFile, 'utf8'))
    const seen = new Set()
    for (const account of Array.isArray(state?.accounts) ? state.accounts : []) {
      if (typeof account?.provider === 'string' && account.provider !== '') seen.add(account.provider)
    }
    if (seen.size > 0) return [...seen].sort()
  } catch { /* a missing index just means we fall back to the served ids */ }
  return []
}

export function createCapabilities({ base, stateFile, exposed = async () => [], cooling = () => new Set(), log = () => {}, ttlMs = 60000, timeoutMs = 15000, regions = ['cn', 'global'] }) {
  let cache = null
  let inflight = null

  /** Everything the pool's own lanes say, keyed by bare (unprefixed) model id. */
  async function laneIndex() {
    const index = new Map()
    const statuses = await Promise.all(regions.map((region) => laneStatus(base, region, timeoutMs)))
    for (const status of statuses) {
      for (const model of Array.isArray(status?.models) ? status.models : []) {
        const id = String(model?.id ?? '').toLowerCase()
        if (id === '') continue
        const rungs = Array.isArray(model?.supportedEfforts) ? model.supportedEfforts.filter((rung) => EFFORTS.includes(rung)) : []
        /* The cn and global lanes describe overlapping ids; keep the richer answer of the two
           instead of letting the second one blank the first. */
        const previous = index.get(id)
        const known = rungs.length >= (previous?.efforts?.length ?? 0) ? rungs : previous.efforts
        index.set(id, {
          efforts: known,
          contextWindow: Number(model?.contextWindow ?? model?.nativeContextWindow ?? 0) || previous?.contextWindow || null,
          maxTokens: Math.max(Number(model?.maxOutputTokens ?? 0) || 0, previous?.maxTokens ?? 0) || null,
          input: model?.supportsImages === true || previous?.input?.includes('image') === true ? ['text', 'image'] : ['text'],
          name: typeof model?.name === 'string' ? model.name : previous?.name,
        })
      }
    }
    return index
  }

  async function build() {
    const parks = cooling()
    const [servedIds, lanes] = await Promise.all([exposed(), laneIndex()])
    const served = servedIds.filter((id) => typeof id === 'string' && id !== '')
    const channels = providersFromState(stateFile)
    /* channel-pack knows context, output budget and modalities per provider; the pool lanes know
       the effort rungs. Collect both, keyed by what the gateway actually serves. */
    const packed = new Map()
    const unknown = []
    /* One RPC per provider, all at once: serially these take 10-18s together (buddy alone can
       need 3-7s), which is longer than any UI is willing to wait for a button press. */
    const answers = await Promise.all(channels.map((channel) => packRpc(base, 'model.list', { provider: channel }, timeoutMs)))
    for (let at = 0; at < channels.length; at += 1) {
      const channel = channels[at]
      const listed = Array.isArray(answers[at]?.models) ? answers[at].models : []
      if (listed.length === 0) { unknown.push(channel); continue }
      for (const entry of listed) {
        const bare = String(entry?.id ?? '')
        if (bare === '') continue
        packed.set((channel + ':' + bare).toLowerCase(), entry)
      }
    }
    const models = []
    for (const id of served) {
      const { channel, alias, bare } = splitServedId(id)
      /* The pack lists pool models under `channel:bare`; a general upstream is not in that list. */
      const entry = channel === '' ? undefined : packed.get(id.toLowerCase())
      /* Only the pool lanes describe pool ids: a general upstream that happens to serve a model of
         the same name must not inherit the pool's context window or its effort rungs. */
      const lane = channel === '' ? undefined : lanes.get(bare.toLowerCase())
      /* Two independent sources know reasoning: channel-pack says the adapter declares efforts,
         and the pool lane lists the exact rungs. Either one is enough — an entry that merely
         lacks the boolean must not erase rungs the lane explicitly advertises. */
      const reasons = entry?.reasoning === true || (lane !== undefined && lane.efforts.length > 0)
      const efforts = reasons ? (lane?.efforts?.length > 0 ? lane.efforts : DEFAULT_EFFORTS) : []
      const input = Array.isArray(entry?.inputModalities) && entry.inputModalities.length > 0 ? entry.inputModalities : (lane?.input ?? ['text'])
      models.push({
        id,
        channel,
        /* Machine-readable routing stays in `id`; `name` is what a picker shows, so it prefers the
           source's own label and keeps the channel/alias visible. */
        name: displayName({ packedName: entry?.name, laneName: lane?.name, bare, prefix: channel !== '' ? channel : alias }),
        reasoning: reasons,
        efforts,
        contextWindow: Number(entry?.contextWindow ?? 0) || lane?.contextWindow || null,
        maxTokens: Number(entry?.maxTokens ?? 0) || lane?.maxTokens || null,
        input,
        disabled: entry?.disabled === true,
        dead: entry?.dead === true,
        cooling: parks.has(id),
        /* True when nothing but the gateway's own list claims this id: the numbers are guesses. */
        unknown: entry === undefined && lane === undefined,
      })
    }
    models.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    return { at: Date.now(), served: served.length, channels, unknownChannels: unknown, models,
      /* `disabled` tracks the pack's own model picker, not reachability: every model it marks
         disabled that the gateway still lists answers when called, so it stays usable and is
         reported as a flag instead. */
      usable: models.filter((model) => !model.dead && !model.cooling).map((model) => model.id) }
  }

  /** An empty answer is not an answer: it means the gateway had no models yet (the boot warm-up
   *  races the gateway's first catalogue sync), so it is never cached as if it were the truth. */
  const usableCache = () => (cache !== null && cache.served > 0 ? cache : null)

  /** Build (or join the build already running). Errors fall back to the last good answer. */
  function start() {
    if (inflight !== null) return inflight
    inflight = build().then((built) => {
      inflight = null
      if (built.served > 0) { cache = built; return built }
      return usableCache() ?? built
    },
      (error) => {
        inflight = null
        log('capabilities: ' + String(error?.message ?? error))
        /* A stale answer beats no answer: the numbers only drift when a login changes. */
        if (cache !== null) return cache
        throw error
      })
    return inflight
  }

  return {
    ttlMs,
    /**
     * Stale-while-revalidate: the pack answers its model RPCs in 1-7s each (buddy alone can need
     * 7s), so a cold build is ~4-11s. A button press must not wait for numbers that change once a
     * day, so an existing answer is served immediately and refreshed in the background.
     */
    async snapshot({ force = false } = {}) {
      const known = usableCache()
      if (!force && known !== null) {
        if (Date.now() - known.at >= ttlMs) start().catch(() => {})
        return known
      }
      return start()
    },
  }
}
