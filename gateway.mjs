/**
 * XIOM public gateway — the endpoint users configure in their clients.
 *
 * Why this exists instead of exposing the pool's own relay directly:
 *
 *  - The relay forwards exactly two paths (/v1/models, /v1/chat/completions) and refuses
 *    anything else, which is the right default for a LAN shim but leaves no room to serve
 *    the newer Responses API (/v1/responses) that Codex-style clients speak.
 *  - The key has to belong to XIOM, not to a listener whose port or secret may move.
 *
 * So this server owns the public port and: proxies the two relay paths verbatim (streaming
 * included), and translates /v1/responses into chat/completions upstream and back into
 * Responses objects — non-streaming and streaming.
 */
import { createServer, request as httpRequest } from 'node:http'
import { StringDecoder } from 'node:string_decoder'
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto'
import { createAnthropicTranslator } from './gateway-anthropic.mjs'
import { createToolCallTracker, mergeFragment } from './tool-calls.mjs'
import { createSseParser, sseDataOfFrame, normaliseSseText } from './sse.mjs'
import { createCandidateCache, isIntentAlias, planAliasCandidates, resolveIntentAlias, stickyKeyOf, coolingSummary, SKIP, requestProfileOf } from './routing.mjs'
import { effectiveGuardrails, guardrailSummary, normalizeChannelMeta, INTENT_ALIASES } from './routing-config.mjs'
import { createPriceTable, estimateCost, actualCost } from './prices.mjs'
import { VERIFY_LEVELS, capabilityKeyOfLevel, healthRoutingSummary } from './channel-health.mjs'
import { classifyUpstreamFailure, retryAfterMs, retryDelayMs } from './retry-policy.mjs'

const RESPONSES_PATHS = new Set(['/v1/responses', '/v1/responses/'])
const PROXIED = new Set(['/v1/models', '/v1/chat/completions'])
/* Anthropic Messages: what Claude Code and friends speak. */
const MESSAGES_PATHS = new Set(['/v1/messages', '/v1/messages/'])
const COUNT_TOKENS_PATHS = new Set(['/v1/messages/count_tokens', '/v1/messages/count_tokens/'])
/* Embeddings: relayed when an upstream offers it, answered with a plain 501 when none does —
   see handleEmbeddings for why a fake vector would be worse than an honest refusal. */
const EMBEDDINGS_PATHS = new Set(['/v1/embeddings', '/v1/embeddings/'])
/**
 * How long a channel may stay silent before the gateway gives up.
 *
 * Without this a stuck upstream (observed: a loomy call that never answered) leaves the
 * caller hanging forever — the request socket simply stays open. Set XIOM_GATEWAY_TIMEOUT_MS
 * to change it.
 */
const UPSTREAM_IDLE_TIMEOUT_MS = (() => {
  const raw = Number.parseInt(process.env.XIOM_GATEWAY_TIMEOUT_MS ?? '', 10)
  return Number.isFinite(raw) && raw >= 5000 ? raw : 180000
})()

/* ---- model health, circuit breaker, timing --------------------------------------- */
/*
 * Two-tier timing. A streaming answer must start quickly, so its first byte is bounded hard.
 * A non-streaming answer carries no intermediate bytes at all — the pool either answers or
 * says nothing — so the same deadline is really a deadline for the whole generation and gets
 * a longer value; it still catches the case that hurt: measured on this machine the slowest
 * channel that did answer took 28.6s, while a logged-out one (loomy) delivered no byte at all,
 * and the old code made the caller wait the full 300s total for it.
 */
const envMs = (name, fallback, min) => {
  const raw = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isFinite(raw) && raw >= min ? raw : fallback
}
const FIRST_BYTE_TIMEOUT_MS = envMs('XIOM_GATEWAY_FIRST_BYTE_MS', 45000, 5000)
const STREAM_IDLE_TIMEOUT_MS = envMs('XIOM_GATEWAY_STREAM_IDLE_MS', 60000, 5000)
const TOTAL_TIMEOUT_MS = envMs('XIOM_GATEWAY_TOTAL_MS', 300000, 10000)
/* A model that answered twice in a row with an error is parked instead of retried, so the
   caller gets an honest 503 in milliseconds instead of waiting out another timeout. */
const MODEL_FAIL_LIMIT = 2
const MODEL_COOLDOWN_MS = 10 * 60 * 1000
/* A non-streaming call that has produced no byte at all by now is a dead channel, not a slow one. */
const NONSTREAM_TIMEOUT_MS = Math.min(envMs('XIOM_GATEWAY_NONSTREAM_MS', 120000, 1000), TOTAL_TIMEOUT_MS - 1000)
/* The pool groups models by channel (the part before the ':'). One channel is one account, one
   credential, one provider — it fails as a whole, and the same failure would otherwise be paid
   for once per model it serves. */
const CHANNEL_FAIL_LIMIT = envMs('XIOM_GATEWAY_CHANNEL_FAILS', 3, 2)
const CHANNEL_COOLDOWN_MS = envMs('XIOM_GATEWAY_CHANNEL_COOLDOWN_MS', 10 * 60 * 1000, 30000)
/* Any buffer on the answer path has a ceiling: an upstream that never stops sending — or sends
   junk that never contains a frame delimiter — would otherwise grow the heap until the app dies. */
const MAX_REPLY_BYTES = (() => {
  const mb = Number(process.env.XIOM_GATEWAY_MAX_REPLY_MB)
  return Number.isFinite(mb) && mb > 0 ? Math.round(mb * 1048576) : 64 * 1048576
})()
const MAX_MODELS_BYTES = 8 * 1024 * 1024
const MAX_SSE_BUFFER = 8 * 1024 * 1024

/**
 * Streaming passthrough that repairs the one thing some clients cannot read: an answer that
 * lives entirely in reasoning_content. Every frame is forwarded verbatim; if the stream ends
 * with no text and no tool call, a text delta carrying the reasoning is injected just before
 * the finish frame. Returns complete SSE chunks only, so partial frames never leak.
 */
function createSseFold() {
  let buf = ''
  let pendingCR = false
  let sawText = false
  let sawTool = false
  let reasoning = ''
  const tracker = createToolCallTracker()
  /* 只规范化新块，末尾单独的 CR 留到下一块再判：CRLF 与孤立 CR 都折成 LF，
     而 JSON 里的 CR 一定是转义过的 '\\r' 两字符，不会被误伤。 */
  const feed = (chunk) => {
    let text = String(chunk)
    if (pendingCR) { text = '\r' + text; pendingCR = false }
    if (text.endsWith('\r')) { pendingCR = true; text = text.slice(0, -1) }
    return text.replace(/\r\n?/g, '\n')
  }
  /* 上游的并行调用可能全都盖着 index:0（见 tool-calls.mjs），这里把它们重新编号，并把
     「每帧重复整段 name」「累积式 arguments」折成只发增量的一帧 —— 客户端按 index 拼接，
     收到五帧同名 name 就会拼出 get_weatherget_weather 这种不存在的工具。 */
  const emitted = new WeakMap()
  const normalise = (j) => {
    const delta = j?.choices?.[0]?.delta
    if (!Array.isArray(delta?.tool_calls) || delta.tool_calls.length === 0) return false
    const frames = []
    for (const incoming of delta.tool_calls) {
      const { slot, fresh, isNew } = tracker.absorb(incoming)
      const memory = emitted.get(slot) ?? { name: '', id: false }
      emitted.set(slot, memory)
      const frame = { index: slot.index, type: 'function', function: { arguments: fresh } }
      if (!memory.id && slot.id !== '') {
        frame.id = slot.id
        memory.id = true
      }
      if (isNew !== true && slot.name === memory.name) {
        /* 同一段 name 又发了一遍：什么都不用补 */
      } else if (slot.name.startsWith(memory.name)) {
        const added = slot.name.slice(memory.name.length)
        memory.name = slot.name
        if (added !== '') frame.function.name = added
      } else {
        memory.name = slot.name
        frame.function.name = slot.name
      }
      if (frame.function.arguments === '' && frame.function.name === undefined && frame.id === undefined) {
        /* 这一帧没有任何新增内容（重复的 name + 重复的参数）：不转发了 */
        continue
      }
      frames.push(frame)
    }
    if (frames.length === 0) {
      /* 整帧都是重复内容：连 "tool_calls":[] 一起拿掉，客户端不该看见空数组。 */
      delete delta.tool_calls
    } else {
      delta.tool_calls = frames
    }
    /* 一律换成重建过的那一帧：即使 index 恰好对上，「累积式 arguments / 每帧重复 name」也还是
       得压成增量，否则客户端的 += 会拼出非法 JSON。 */
    return true
  }
  const inspect = (event) => {
    let data = ''
    for (const line of event.split('\n')) {
      const t = line.trim()
      if (t.startsWith('data:')) data += t.slice(5).trim()
    }
    if (data === '' || data === '[DONE]') return null
    let j = null
    try { j = JSON.parse(data) } catch { return null }
    const choice = j?.choices?.[0] ?? null
    if (choice === null) return null
    const delta = choice.delta ?? {}
    if (typeof delta.content === 'string' && delta.content !== '') sawText = true
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) sawTool = true
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
    if (choice.finish_reason && !sawText && !sawTool && reasoning !== '') {
      sawText = true
      const patched = { ...j, choices: [{ ...choice, delta: { role: 'assistant', content: reasoning }, finish_reason: null }] }
      return 'data: ' + JSON.stringify(patched) + '\n\n' + event + '\n\n'
    }
    if (normalise(j) === true) return 'data: ' + JSON.stringify(j) + '\n\n'
    return null
  }
  return {
    /* 上游一直不送帧分隔符时 buf 会无限长大；调用方看到这个标记就结束请求。 */
    get overflowed() { return buf.length > MAX_SSE_BUFFER },
    push(chunk) {
      /* SSE 的行分隔符可以是 LF、CRLF，甚至是单独的 CR（WHATWG Event Stream 明文允许）。
         过去这里只认 '\n\n'，于是合规但用 CRLF 回答的中转整段压在 buf 里，直到上游 end
         才一次性吐出 —— 客户端看到的是「卡住 1.5 秒再全量返回」，流式等于没有。
         每次把整段缓冲折成 LF：JSON 里的 CR 一定是转义过的 '\r' 两字符，不会被误伤。 */
      buf += feed(chunk)
      let out = ''
      for (;;) {
        const cut = buf.indexOf('\n\n')
        if (cut < 0) break
        const event = buf.slice(0, cut)
        buf = buf.slice(cut + 2)
        const extra = inspect(event)
        if (extra !== null) out += extra
        else out += event + '\n\n'
      }
      return out
    },
    flush() {
      if (pendingCR) { buf += '\n'; pendingCR = false }
      const rest = buf
      buf = ''
      if (rest.trim() === '') return ''
      const extra = inspect(rest)
      return (extra !== null ? extra : '') + rest
    },
  }
}

/**
 * Non-streaming counterpart: when a channel answers with reasoning only, copy it into
 * content so a client that ignores reasoning_content still shows an answer. Returns null
 * when there is nothing to repair, so the original bytes are forwarded untouched.
 */
function foldChatBody(text) {
  let j
  try { j = JSON.parse(text) } catch { return null }
  const choice = Array.isArray(j?.choices) ? j.choices[0] : null
  const message = choice?.message
  if (!message) return null
  const hasTool = Array.isArray(message.tool_calls) && message.tool_calls.length > 0
  if (typeof message.content === 'string' && message.content !== '') return null
  if (hasTool) return null
  if (typeof message.reasoning_content !== 'string' || message.reasoning_content === '') return null
  message.content = message.reasoning_content
  return JSON.stringify(j)
}
/** 错误体里可能出现的「说明文字」键，按优先级探测。 */
const ERROR_TEXT_KEYS = ['message', 'msg', 'detail', 'error', 'errors', 'reason', 'description', 'title']
/**
 * 深度有界地从任意错误结构里挖出一句人话：多层嵌套 {error:{error:{...}}}、数组包对象、
 * 字符串化的内层 JSON 都能穿透。超过 6 层或挖不出文字时返回 ''，由调用方回退到原文。
 */
export function deepErrorText(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return ''
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return ''
    /* 内层字段本身是被序列化过的 JSON 时继续往下挖一层。 */
    if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
      try {
        const inner = deepErrorText(JSON.parse(text), depth + 1)
        if (inner !== '') return inner
      } catch { /* 不是 JSON，按普通文字处理 */ }
    }
    return text
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = deepErrorText(item, depth + 1)
      if (text !== '') return text
    }
    return ''
  }
  if (typeof value === 'object') {
    for (const key of ERROR_TEXT_KEYS) {
      if (!(key in value)) continue
      const text = deepErrorText(value[key], depth + 1)
      if (text !== '') return text
    }
  }
  return ''
}
/** Pull a human message out of whatever the pool relay answered with (plain text or nested JSON). */
export function upstreamErrorText(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return 'the upstream channel returned an empty body'
  let value = null
  try { value = JSON.parse(text) } catch { /* not JSON: keep the plain text */ }
  if (value !== null && typeof value === 'object') {
    const inner = deepErrorText(value)
    if (inner !== '') return inner.slice(0, 400)
    try { return JSON.stringify(value).slice(0, 400) } catch { /* fall through */ }
  }
  return text.slice(0, 400)
}

/** 从 usage 对象取四个计数；缺 prompt/completion 任一就返回 null，交给正则回退。 */
function usageRecordFromObject(u) {
  if (u === null || typeof u !== 'object') return null
  const input = Number(u.prompt_tokens ?? u.input_tokens ?? NaN)
  const output = Number(u.completion_tokens ?? u.output_tokens ?? NaN)
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null
  const inDetails = (u.prompt_tokens_details ?? u.input_tokens_details) || {}
  const outDetails = u.completion_tokens_details || {}
  const cached = Number(inDetails.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cache_read_input_tokens ?? 0) || 0
  const reasoning = Number(outDetails.reasoning_tokens ?? u.reasoning_tokens ?? 0) || 0
  return { input, output, cached, reasoning }
}
/** 从 start（'{' 下标）起做字符串感知的括号配对，返回配对的 '}' 下标，找不到返回 -1。 */
function matchingBrace(raw, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') depth += 1
    else if (ch === '}') { depth -= 1; if (depth === 0) return i }
  }
  return -1
}
/**
 * 结构化提取 usage：从尾部向前找最后一个能完整解析的 "usage" 对象，字符串感知地配平大括号，
 * 再 JSON.parse。字段顺序、嵌套 details、Anthropic 风格 input_tokens/output_tokens 都能处理；
 * 流式 tailWindow 截断导致括号不闭合时返回 null，由调用方回退到正则。
 */
export function usageFromText(text) {
  const raw = String(text ?? '')
  let from = raw.length
  for (let guard = 0; guard < 8; guard += 1) {
    const at = raw.lastIndexOf('"usage"', from - 1)
    if (at < 0) break
    from = at
    const head = /"usage"\s*:\s*\{/.exec(raw.slice(at))
    if (head === null) continue
    const start = at + head.index + head[0].length - 1
    const end = matchingBrace(raw, start)
    if (end < 0) continue
    try {
      const record = usageRecordFromObject(JSON.parse(raw.slice(start, end + 1)))
      if (record !== null) return record
    } catch { /* 继续向前找 */ }
  }
  return null
}
/**
 * The pool names the account it used — and blamed — inside the error string:
 *   workbuddy upstream client (http 400) after 1 account(s) [176****6560#59f7581a]: {...}
 * That tag is the only account-level attribution an upstream failure ever gives us, so it is
 * fished out here and carried into the ledger. Already masked by the pool: no secret leaks.
 */
/* 跳过原因与错误码的中文说明：响应头只放 ASCII，账本与界面用这份人话。 */
const SKIP_REASON_CN = {
  hidden: '已隐藏', cooling: '冷却中', unhealthy: '不健康', risk_tag: '风险标签', alias_pool: '不在该别名池',
  paid_fallback_disabled: '付费兜底关闭', price_unknown: '价格未知', over_budget: '超出预算',
  context_too_small: '上下文窗口不足', tools_unverified: '工具能力未验证', verification_expired: '验证过期',
  vision_unverified: '视觉能力未验证', json_schema_unverified: 'JSON Schema 能力未验证',
  downgrade_disabled: '禁止降级', below_downgrade_floor: '低于降级下限', unknown: '未知原因',
}
/* x-xiom-route-summary 的 skipped= 里可能出现的全部原因码（routing.SKIP 的值 + unknown 兜底），
   与 INTENT-ROUTING.md 的「跳过原因码」表一一对应，由契约测试锁定。 */
export const ROUTE_SKIP_REASON_CODES = Object.freeze([...Object.values(SKIP), 'unknown'])
const REASON_CODE_CN = {
  no_candidate: '无可用候选', all_cooling_down: '全部渠道冷却中', budget_exceeded: '超出预算',
  price_unknown: '价格未知', risk_excluded: '风险标签排除', quota_unavailable: '额度不可用', alias_disabled: '别名已关闭',
}
function countSkipped(trace) {
  const counts = {}
  for (const item of Array.isArray(trace?.skipped) ? trace.skipped : []) {
    const reason = typeof item?.reason === 'string' && item.reason !== '' ? item.reason : 'unknown'
    counts[reason] = (counts[reason] ?? 0) + 1
  }
  return counts
}

/* ---- 意图路由决策统计（/health 与自检面板） ---------------------------------------
   进程内累计，重启清零：只保留计数与最近 20 条决策摘要，不存请求体、不存密钥。
   每条 xiom/<别名> 请求在响应结束时记一次（成功、失败、被护栏拦截都算），
   用来回答「哪个虚拟模型被用得最多、什么原因被跳过、免费/订阅渠道承接了多少」。 */
const ROUTING_RECENT_LIMIT = 20
const ROUTING_COST_BASES = Object.freeze(['free', 'subscription', 'paid', 'unknown', 'none'])
const bumpCount = (map, key) => { if (key !== '') map.set(key, (map.get(key) ?? 0) + 1) }
const sortedCounts = (map) => [...map.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))

export function createRoutingStats() {
  return {
    total: 0, since: Date.now(),
    aliases: new Map(), skips: new Map(), models: new Map(), channels: new Map(),
    costBasis: { free: 0, subscription: 0, paid: 0, unknown: 0, none: 0 },
    recent: [],
  }
}

export function recordRoutingDecision(stats, trace, at = Date.now()) {
  if (stats === null || typeof stats !== 'object' || trace === null || typeof trace !== 'object') return stats
  const aliasName = typeof trace.alias === 'string' ? trace.alias : ''
  if (aliasName === '') return stats
  const alias = 'xiom/' + aliasName
  stats.total += 1
  let entry = stats.aliases.get(alias)
  if (entry === undefined) {
    entry = { requests: 0, models: new Map(), channels: new Map(), errors: new Map(), costBasis: { free: 0, subscription: 0, paid: 0, unknown: 0, none: 0 } }
    stats.aliases.set(alias, entry)
  }
  entry.requests += 1
  const model = typeof trace.selectedModel === 'string' ? trace.selectedModel : ''
  const channel = typeof trace.selectedChannel === 'string' && trace.selectedChannel !== '' ? trace.selectedChannel : (typeof trace.channel === 'string' ? trace.channel : '')
  const errorCode = typeof trace.errorCode === 'string' ? trace.errorCode : (typeof trace.errorClass === 'string' ? trace.errorClass : '')
  if (model !== '') { bumpCount(entry.models, model); bumpCount(stats.models, model) }
  if (channel !== '') { bumpCount(entry.channels, channel); bumpCount(stats.channels, channel) }
  if (errorCode !== '') bumpCount(entry.errors, errorCode)
  const basis = ROUTING_COST_BASES.includes(trace.costBasis) && trace.costBasis !== 'none' ? trace.costBasis : 'none'
  entry.costBasis[basis] += 1
  stats.costBasis[basis] += 1
  const skipped = Array.isArray(trace.skipped) ? trace.skipped : (Array.isArray(trace.skippedReasons) ? trace.skippedReasons : [])
  const reasons = []
  for (const item of skipped) {
    const reason = typeof item === 'string' ? item : (typeof item?.reason === 'string' && item.reason !== '' ? item.reason : 'unknown')
    bumpCount(stats.skips, reason)
    if (!reasons.includes(reason)) reasons.push(reason)
  }
  stats.recent.unshift({ at, alias, selectedModel: model, channel, costBasis: basis, errorCode, skipped: reasons.slice(0, 8) })
  if (stats.recent.length > ROUTING_RECENT_LIMIT) stats.recent.length = ROUTING_RECENT_LIMIT
  return stats
}

export function routingStatsSummary(stats) {
  const src = stats !== null && typeof stats === 'object' ? stats : createRoutingStats()
  const total = Number.isFinite(src.total) ? src.total : 0
  const share = (n) => total === 0 ? 0 : Math.round((n / total) * 10000) / 10000
  const costBasis = {}
  for (const key of ROUTING_COST_BASES) costBasis[key] = Number(src.costBasis?.[key] ?? 0)
  const aliases = [...src.aliases.entries()].map(([alias, entry]) => ({
    alias, requests: entry.requests,
    models: sortedCounts(entry.models).map(({ key, count }) => ({ model: key, count })),
    channels: sortedCounts(entry.channels).map(({ key, count }) => ({ channel: key, count })),
    errors: sortedCounts(entry.errors).map(({ key, count }) => ({ code: key, count })),
    costBasis: { ...entry.costBasis },
  })).sort((a, b) => b.requests - a.requests || a.alias.localeCompare(b.alias))
  return {
    total, since: src.since ?? null,
    aliases,
    skipReasons: sortedCounts(src.skips).map(({ key, count }) => ({ reason: key, count })),
    topModels: sortedCounts(src.models).slice(0, 12).map(({ key, count }) => ({ model: key, count })),
    topChannels: sortedCounts(src.channels).slice(0, 12).map(({ key, count }) => ({ channel: key, count })),
    costBasis,
    utilization: {
      free: share(costBasis.free),
      subscription: share(costBasis.subscription),
      freeOrSubscription: share(costBasis.free + costBasis.subscription),
      paid: share(costBasis.paid),
    },
    recent: (src.recent ?? []).map((item) => ({ ...item, skipped: [...(item.skipped ?? [])] })),
  }
}

/** 中文决策说明：为什么选中这个渠道、跳过了哪些渠道、尝试了几次。入账本 routeTrace.routeSummary。 */
export function routeSummaryOf(trace) {
  const t = trace && typeof trace === 'object' ? trace : {}
  const parts = []
  const alias = t.alias ? 'xiom/' + String(t.alias) : ''
  const counts = countSkipped(t)
  const skippedTotal = Array.isArray(t.skipped) ? t.skipped.length : 0
  const skippedText = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => (SKIP_REASON_CN[k] ?? k) + '×' + n).join('、')
  const candidateCount = Number.isFinite(Number(t.candidateCount)) ? Number(t.candidateCount) : skippedTotal
  const attempts = Array.isArray(t.attempts) ? t.attempts : []
  const selected = t.selectedModel || t.model || ''
  const channel = t.selectedChannel || t.channel || ''
  if (selected !== '' && !String(selected).startsWith('xiom/')) {
    let head = (alias !== '' ? '别名 ' + alias + ' ' : '') + '选中 ' + selected
    const bits = []
    if (channel !== '') bits.push('渠道 ' + channel)
    if (Number.isFinite(Number(t.score))) bits.push('得分 ' + Number(t.score).toFixed(2))
    if (bits.length > 0) head += '（' + bits.join('，') + '）'
    parts.push(head)
  } else if (t.errorCode) {
    parts.push((alias !== '' ? '别名 ' + alias + ' ' : '') + '未选中任何渠道：' + (REASON_CODE_CN[t.errorCode] ?? t.errorCode) + '（' + t.errorCode + '）')
  }
  parts.push('候选 ' + candidateCount + ' 个' + (skippedTotal > 0 ? '，跳过 ' + skippedTotal + ' 个（' + skippedText + '）' : ''))
  if (attempts.length > 0) {
    const last = attempts[attempts.length - 1]
    const okCount = attempts.filter((a) => a?.ok === true).length
    const tail = last?.ok === true ? '' : '（最后状态 ' + (last?.status ?? '?') + (last?.errorClass ? ' ' + last.errorClass : '') + '）'
    parts.push('尝试 ' + attempts.length + ' 次，成功 ' + okCount + ' 次' + tail)
  }
  if (t.degraded === true) parts.push('已降级' + (t.degradeReason ? '（' + t.degradeReason + '）' : ''))
  if (t.streamInterrupted === true) parts.push('流中途中断')
  if (t.error && selected === '') parts.push('错误：' + String(t.error).slice(0, 120))
  return parts.join('；').slice(0, 400)
}
/** ASCII 响应头版本（HTTP 头不能带中文）：alias=…; selected=…; channel=…; skipped=cooling:5,over_budget:3; attempts=1。 */
export function routeSummaryHeader(trace) {
  const t = trace && typeof trace === 'object' ? trace : {}
  const counts = countSkipped(t)
  const clean = (value, max) => String(value ?? '').replace(/[^A-Za-z0-9._:\/-]/g, '_').slice(0, max)
  const bits = [
    'alias=' + clean(t.alias ? 'xiom/' + t.alias : '', 32),
    'selected=' + clean(t.selectedModel || t.model || '', 80),
    'channel=' + clean(t.selectedChannel || t.channel || '', 40),
    'score=' + (Number.isFinite(Number(t.score)) ? Number(t.score).toFixed(2) : ''),
    'candidates=' + (Number.isFinite(Number(t.candidateCount)) ? Number(t.candidateCount) : 0),
    'skipped=' + Object.entries(counts).map(([k, n]) => clean(k, 24) + ':' + n).join(','),
    'attempts=' + (Array.isArray(t.attempts) ? t.attempts.length : 0),
    'degraded=' + (t.degraded === true ? 'true' : 'false'),
  ]
  if (t.errorCode) bits.push('error=' + clean(t.errorCode, 40))
  return bits.join('; ').slice(0, 400)
}

export function accountTag(raw) {
  const text = String(raw ?? '')
  const hits = text.match(/\[[^\[\]]{3,120}\]/g)
  if (hits === null) return ''
  for (const hit of hits) {
    const body = hit.slice(1, -1).trim()
    if (body === '') continue
    if (body.includes('#') || body.includes('@')) return body.slice(0, 80)
  }
  return ''
}

/* A probe should park only a model that is demonstrably gone (logged out, no entitlement,
   no balance, dead service). A timeout or an unreadable/empty two-token answer is not proof
   the model is dead — transient slowness must not remove it for ten minutes. */
const PROBE_HARD_FAILURE = /(not found|unavailable|not service info|no usable credential|insufficient_balance|无权调用|余额|logged out|not logged in|credential (expired|dead)|token expired|unauthorized|forbidden)/i
export function probeFailureParks(reason, status = undefined) {
  if (Number.isInteger(status) && [401, 403, 404, 410].includes(status)) return true
  return PROBE_HARD_FAILURE.test(String(reason ?? ''))
}

export function createGateway(options) {
  // Callers pass either the relay root or its /v1 endpoint; normalise to the origin so a
  // request path is appended exactly once.
  const { getKey, log = () => {} } = options
  /* The relay root. Either a string (every caller until 1.3.5, and every test) or a getter —
     because the pool relay can be moved after boot: its port lives in a document XIOM shares
     with the pool, and when that document comes back with the pool's default 8326 the relay
     either fails to bind or lands somewhere the gateway was never told about. A getter lets the
     relay guard re-point the upstream without a restart; a string keeps the old contract. */
  const upstreamBaseOf = () => {
    const raw = typeof options.upstreamBase === 'function' ? options.upstreamBase() : options.upstreamBase
    return String(raw ?? '').replace(/\/v1\/?$/, '')
  }
  /* Direct upstreams (upstreams.mjs): endpoints that are not the pool. A model addressed as
     `别名/模型` is routed there and the alias is stripped before it reaches the endpoint, so one
     gateway can serve pool channels and hand-registered APIs side by side. Anything else keeps
     the old behaviour: the pool relay, with the relay's own key. */
  const routeFor = (model) => {
    let direct = null
    try { direct = options.directUpstream?.(model) ?? null } catch { direct = null }
    if (direct !== null && typeof direct.base === 'string' && direct.base !== '') {
      return { base: String(direct.base).replace(/\/v1\/?$/, ''), key: String(direct.key ?? ''), model: String(direct.model ?? model), alias: String(direct.alias ?? '') }
    }
    return { base: upstreamBaseOf(), key: options.upstreamKey?.() ?? '', model, alias: '' }
  }
  const state = {
    enabled: true, host: '127.0.0.1', port: 8326, key: '', error: '', errorCode: '',
    stats: { requests: 0, failed: 0, aborted: 0, inputTokens: 0, outputTokens: 0 },
  }
  let server = null
  /* 意图路由决策统计：每次 xiom/<别名> 响应结束时记一次，供 /health 与自检面板读取。 */
  const routeStats = createRoutingStats()
  /* ---- model health ------------------------------------------------------------- */
  /* Per-model memory only: the gateway restarts with the app, and a stale health record
     from yesterday would park a model that has since been fixed. */
  const modelHealth = new Map()
  /* The host keeps a measured record per model on disk (catalog.mjs); a restart reinstates only
     the models that are still inside their cooling window, so a crash does not hand the caller
     the same dead channel again. */
  if (options.catalog !== undefined) {
    const now = Date.now()
    for (const entry of options.catalog.cooling(now)) {
      if (modelHealth.has(entry.id)) continue
      modelHealth.set(entry.id, { fails: 2, until: Number(entry.coolingUntil), ttfb: entry.ttfbMs ?? null,
        at: Number(entry.lastFailAt) || now, err: String(entry.lastError ?? '') })
    }
  }
  /* Everything a request learns (which model, how long the first byte took, how many tokens)
     is parked on the response and written to the ledger when it closes. */
  const traceOf = (res) => {
    if (res.xiomTrace === undefined) {
      res.xiomTrace = { model: '', channel: '', account: '', ttfbMs: null, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, error: '', stream: false, aborted: false }
    }
    return res.xiomTrace
  }
  /* A usage block carries two more numbers worth keeping: how many prompt tokens came
     straight out of a provider-side cache, and how many of the completion tokens were
     reasoning. Both live in nested objects (prompt_tokens_details / completion_tokens_details),
     which a brace-free regex cannot reach, so they are picked up by name instead —
     these keys do not appear anywhere else in a chat payload. */
  const tokenField = (raw, key) => {
    const hit = new RegExp('"' + key + '"\\s*:\\s*(\\d+)').exec(raw)
    return hit === null ? 0 : Number(hit[1])
  }
  const usageOf = (text) => {
    const raw = String(text)
    const parsed = usageFromText(raw)
    if (parsed !== null) return parsed
    /* 回退：tailWindow 从对象中间截断时括号不闭合，只能按字段名抓数字。 */
    const numbers = /"usage"\s*:\s*\{[\s\S]{0,600}?"prompt_tokens"\s*:\s*(\d+)[\s\S]{0,300}?"completion_tokens"\s*:\s*(\d+)/.exec(raw)
    if (numbers === null) return null
    const cached = tokenField(raw, 'cached_tokens') || tokenField(raw, 'prompt_cache_hit_tokens') || tokenField(raw, 'cache_read_input_tokens')
    return { input: Number(numbers[1]), output: Number(numbers[2]), cached, reasoning: tokenField(raw, 'reasoning_tokens') }
  }
  const applyUsage = (trace, seen) => {
    if (seen === null) return
    trace.inputTokens = seen.input
    trace.outputTokens = seen.output
    trace.cachedTokens = seen.cached
    trace.reasoningTokens = seen.reasoning
  }
  const healthEntry = (model) => {
    let h = modelHealth.get(model)
    if (h === undefined) { h = { fails: 0, until: 0, ttfb: null, at: 0, err: '' }; modelHealth.set(model, h) }
    return h
  }
  const coolingLeft = (model) => {
    const h = model === '' ? undefined : modelHealth.get(model)
    if (h === undefined || h.until === 0) return 0
    const left = h.until - Date.now()
    return left > 0 ? left : 0
  }
  const verifiedRefreshAt = new Map()
  const markModelOk = (model, ms) => {
    if (model === '') return
    markChannelOk(channelOf(model))
    /* 038: 真实请求成功刷新渠道 lastVerifiedAt, 每渠道每小时至多写一次盘. */
    try {
      const ch = channelOf(model) || (model.includes('/') ? model.slice(0, model.indexOf('/')) : '')
      const src = typeof options.routingConfig === 'function' ? options.routingConfig() : options.routingConfig
      if (ch !== '' && src && typeof src.noteVerified === 'function'
        && Date.now() - (verifiedRefreshAt.get(ch) ?? 0) > 3600000) {
        verifiedRefreshAt.set(ch, Date.now())
        src.noteVerified(ch, { at: Date.now() })
      }
    } catch { /* verification bookkeeping must never break a model call */ }
    const h = healthEntry(model)
    h.fails = 0
    h.until = 0
    h.err = ''
    h.at = Date.now()
    if (Number.isFinite(ms) && ms > 0) h.ttfb = h.ttfb === null ? Math.round(ms) : Math.round(h.ttfb * 0.6 + ms * 0.4)
    const entry = options.catalog?.note({ model, ok: true, ms })
    if (entry !== undefined && entry !== null) entry.coolingUntil = 0
  }
  /* `park` is for deliberate measurements: a probe that fails once has already told us the
     model is not answering, so it does not have to fail twice the way live traffic does. */
  const markModelFail = (model, reason, park = false, status = undefined) => {
    if (model === '') return
    const h = healthEntry(model)
    h.fails += 1
    h.at = Date.now()
    h.err = String(reason ?? '').slice(0, 160)
    if (h.fails >= MODEL_FAIL_LIMIT || park) { h.until = Date.now() + MODEL_COOLDOWN_MS; noteBreaker('model', channelOf(model), model, h.err, MODEL_COOLDOWN_MS) }
    const entry = options.catalog?.note({ model, ok: false, error: h.err })
    if (entry !== undefined && entry !== null && h.until > 0) entry.coolingUntil = h.until
    /* Judged last, on purpose: whatever trips the breaker has to be in the catalogue already,
       otherwise closeChannel() cannot park the very model that broke the channel. */
    markChannelFail(channelOf(model), model, reason, status)
  }
  /* Suggest a sibling that is actually answering — same model name on another channel first. */
  const suggestFor = (model) => {
    const family = model.includes(':') ? model.slice(model.indexOf(':') + 1) : model
    const usable = [...modelHealth.entries()].filter(([id, h]) => id !== model && h.fails === 0 && h.until <= Date.now())
    if (usable.length === 0) return ''
    usable.sort((a, b) => {
      const fa = a[0].endsWith(':' + family) ? 0 : 1
      const fb = b[0].endsWith(':' + family) ? 0 : 1
      if (fa !== fb) return fa - fb
      return (a[1].ttfb ?? 99999) - (b[1].ttfb ?? 99999)
    })
    return usable[0][0]
  }
  const cooldownReply = (model) => {
    const left = coolingLeft(model)
    if (left <= 0) return ''
    const h = modelHealth.get(model) ?? { err: 'repeated failures' }
    const sibling = suggestFor(model)
    return 'model ' + model + ' is cooling down for ' + Math.ceil(left / 1000) + 's after ' + (h.err || 'repeated failures')
      + (sibling !== '' ? '; a channel that is answering right now: ' + sibling : '')
  }

  /* ---- channel health ------------------------------------------------------------ */
  /*
   * Why a second breaker. Model parking answers "this model is broken". The failures that
   * actually cost the caller time are channel-wide: a logged-out account, an expired
   * credential, a provider outage — and they arrive as a hang, not as an error, so parking
   * them model by model costs one full timeout per model. Measured: loomy's credential expired
   * 15 days ago, its 16 models still appeared in /v1/models, and loomy:spark-x answered
   * nothing at all. A channel that fails hard on more than one model is therefore closed for
   * ten minutes, and everything it serves answers 503 in a millisecond with the reason.
   *
   * The `models` set is the guard against collateral damage: three 502s on one model is a
   * broken model, not a broken channel (trae:glm-5.4 does exactly that), so a trip needs the
   * failures to spread over at least two models — unless the reason itself is channel-wide
   * (credit, credentials, logged out), which is a fact about the account, not about a model.
   */
  const CHANNEL_WIDE = /(no usable credential|insufficient_balance|无权调用|余额|logged out|not logged in|credential (expired|dead)|token expired|unauthorized|forbidden)/i
  /* An upstream can stop serving a whole surface while the accounts stay valid: Trae answers
     `{"code":4011,"message":"access_rejected [U002]"}` to every model on its plaintext endpoint and
     nothing reaches the model at all. Making the caller collect two such 403s before the channel is
     parked is pure cost, and until then /v1/models keeps recommending it. A rejection like this
     parks the channel on the spot. */
  const ENDPOINT_REJECTED = /access_rejected|endpoint (?:rejected|refused)|"code"\s*:\s*4011\b/i
  /* Terminal for the whole channel: no model it serves can answer until somebody logs in again
     or the upstream starts serving this surface. Trae says it both ways — `access_rejected` on the
     plaintext endpoint, `no usable credential; log in first` once the token has lapsed. */
  const TERMINAL_CHANNEL = /access_rejected|endpoint (?:rejected|refused)|"code"\s*:\s*4011\b|no usable credential|not logged in|logged out|credential (?:expired|dead)|token expired/i
  const channelHealth = new Map()
  /* 最近熔断事件环形缓冲：排查报告直接读它，说明哪个渠道/模型在什么时候因为什么被停、停多久。
     只存原因摘要，不含请求头、提示词或密钥。 */
  const BREAKER_EVENT_LIMIT = 30
  const breakerEvents = []
  const noteBreaker = (kind, channel, model, reason, cooldownMs) => {
    breakerEvents.unshift({ at: Date.now(), kind, channel: String(channel ?? ''), model: String(model ?? ''), reason: String(reason ?? '').slice(0, 160), cooldownMs: Math.max(0, Math.round(cooldownMs)) })
    if (breakerEvents.length > BREAKER_EVENT_LIMIT) breakerEvents.length = BREAKER_EVENT_LIMIT
  }
  const channelOf = (model) => (typeof model === 'string' && model.includes(':') ? model.slice(0, model.indexOf(':')) : '')
  const channelEntry = (channel) => {
    let h = channelHealth.get(channel)
    if (h === undefined) { h = { fails: 0, until: 0, at: 0, err: '', models: new Set() }; channelHealth.set(channel, h) }
    return h
  }
  const channelLeft = (channel) => {
    const h = channel === '' ? undefined : channelHealth.get(channel)
    if (h === undefined || h.until === 0) return 0
    const left = h.until - Date.now()
    return left > 0 ? left : 0
  }
  /* Which failures are about the channel rather than about the request. A malformed body or an
     unknown model id is the caller's business and must never close a channel; a timeout, a
     socket that never opened, a 5xx/429/408 or an out-of-credit wording is the channel's. */
  const channelWideReason = (status, reason) => {
    if (typeof status === 'number' && (status >= 500 || status === 429 || status === 408)) return true
    const text = String(reason ?? '')
    if (ENDPOINT_REJECTED.test(text)) return true
    if (CHANNEL_WIDE.test(text)) return true
    return /(timeout|timed out|silent|no first byte|no answer|ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|upstream idle)/i.test(text)
  }
  const markChannelOk = (channel) => {
    const h = channel === '' ? undefined : channelHealth.get(channel)
    if (h === undefined) return
    h.fails = 0
    h.until = 0
    h.err = ''
    h.at = Date.now()
    h.rejected = false
    h.models.clear()
  }
  /* Closing a channel has to be visible everywhere a model is listed, not just in this
     process: the model panel reads the catalogue on disk. So the models that channel serves are
     parked there with the same deadline, which also means a restart keeps them parked for the
     remaining minutes instead of handing the caller the same dead channel. */
  const closeChannel = (channel, until) => {
    for (const [id, entry] of modelHealth) {
      if (channelOf(id) === channel && entry.until < until) entry.until = until
    }
    const catalog = options.catalog
    if (catalog === undefined) return
    try {
      let touched = false
      for (const known of catalog.list()) {
        const id = String(known?.id ?? '')
        if (channelOf(id) !== channel) continue
        if (Number(known?.coolingUntil ?? 0) >= until) continue
        if (typeof catalog.setCooling === 'function') catalog.setCooling(id, until)
        else {
          const entry = catalog.get(id)
          if (entry === null || entry === undefined) continue
          entry.coolingUntil = until
        }
        touched = true
      }
      if (touched) catalog.flush?.()
    } catch { /* a catalogue we cannot write must not break the breaker */ }
  }
  const markChannelFail = (channel, model, reason, status) => {
    if (channel === '' || !channelWideReason(status, reason)) return
    const h = channelEntry(channel)
    h.fails += 1
    h.at = Date.now()
    h.err = String(reason ?? '').slice(0, 160)
    if (model !== '') h.models.add(model)
    if (TERMINAL_CHANNEL.test(h.err)) {
      h.rejected = true
      h.until = Date.now() + CHANNEL_COOLDOWN_MS
      noteBreaker('channel', channel, model, h.err, CHANNEL_COOLDOWN_MS)
      closeChannel(channel, h.until)
      return
    }
    if (h.fails >= CHANNEL_FAIL_LIMIT && (h.models.size >= 2 || CHANNEL_WIDE.test(h.err))) {
      h.until = Date.now() + CHANNEL_COOLDOWN_MS
      noteBreaker('channel', channel, model, h.err, CHANNEL_COOLDOWN_MS)
      closeChannel(channel, h.until)
    }
  }
  const channelReply = (model) => {
    const channel = channelOf(model)
    const left = channelLeft(channel)
    if (left <= 0) return ''
    const h = channelHealth.get(channel) ?? { fails: 0, err: '' }
    const sibling = suggestFor(model)
    return 'the ' + channel + ' channel is out of service for ' + Math.ceil(left / 1000) + 's after ' + h.fails
      + ' failed call' + (h.fails === 1 ? '' : 's') + (h.err !== '' ? ' (' + h.err + ')' : '')
      + (sibling !== '' ? '; a model that is answering right now: ' + sibling : '')
  }
  const channelReport = () => {
    const now = Date.now()
    const out = {}
    for (const [channel, h] of channelHealth) {
      out[channel] = { fails: h.fails, models: h.models.size, coolingForMs: Math.max(0, h.until - now), lastError: h.err, lastAt: h.at }
    }
    return out
  }


  /*
   * ---- previous_response_id / store ------------------------------------------------
   * OpenAI keeps the conversation on its side: a follow-up names the previous response and
   * sends only the new turn. We honour that with a bounded in-memory store (newest 200, 24h)
   * rather than a disk file — this router runs on your own machine and conversation text
   * should not sit in plaintext on disk. A restart clears the chain, and the client gets a
   * plain 400 telling it to resend the full history.
   */
  const STORE_MAX = 200
  const STORE_TTL_MS = 24 * 60 * 60 * 1000
  const responseStore = new Map()

  function storePrune() {
    const cutoff = Date.now() - STORE_TTL_MS
    for (const [id, entry] of responseStore) if (entry.createdAt < cutoff) responseStore.delete(id)
    while (responseStore.size > STORE_MAX) responseStore.delete(responseStore.keys().next().value)
  }

  function storeRemember(body, inputItems, response) {
    if (body?.store === false) return
    storePrune()
    responseStore.delete(response.id)
    responseStore.set(response.id, { id: response.id, createdAt: Date.now(), items: [...inputItems, ...(response.output ?? [])], response })
  }

  function storeGet(id) {
    const entry = responseStore.get(id)
    if (entry === undefined) return null
    if (entry.createdAt < Date.now() - STORE_TTL_MS) { responseStore.delete(id); return null }
    return entry
  }

  /* A string input is one user message; array items are already Responses input items. */
  function inputItemsOf(input) {
    if (typeof input === 'string') return [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] }]
    if (!Array.isArray(input)) return []
    return input.map((item) => (typeof item === 'string' ? { type: 'message', role: 'user', content: [{ type: 'input_text', text: item }] } : item))
  }

  const json = (res, code, body) => {
    const text = JSON.stringify(body)
    res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
    res.end(text)
  }
  /* 023: 同一 code/requestId 两形状包装, 旧 type 保留为分类; 未给 code 时 code=type 兼容旧调用. */
  const requestIdOf = (res) => String(res?.xiomRequestId ?? '')
  const openaiError = (res, code, message, type = 'invalid_request_error', errorCode = null) => {
    const requestId = requestIdOf(res)
    return json(res, code, { error: { message, type, code: errorCode ?? type, ...(requestId !== '' ? { requestId } : {}) } })
  }
  /* Anthropic clients read error.type and render error.message; code/requestId are additive. */
  const anthropicError = (res, code, message, type = 'invalid_request_error', errorCode = null) => {
    const requestId = requestIdOf(res)
    return json(res, code, { type: 'error', error: { type, message, ...(errorCode !== null ? { code: errorCode } : {}), ...(requestId !== '' ? { requestId } : {}) } })
  }

  /* Compare digests instead of strings: a byte-by-byte early exit leaks the key prefix, and a
     local client can time it. Hashing first also makes the lengths equal, whatever was sent. */
  const digest = (text) => createHash('sha256').update(String(text), 'utf8').digest()
  const sameSecret = (given, expected) => {
    if (expected === '') return false
    const a = digest(given)
    const b = digest(expected)
    return a.length === b.length && timingSafeEqual(a, b)
  }
  /* ---- multiple keys, per-key limits ------------------------------------------------
     Extra keys are stored by the host as sha256 digests, so this side never needs the plain
     text: it hashes what arrived and compares digests. The master key keeps working, so an
     existing client that was handed that one never breaks on an upgrade. */
  const keyring = () => { try { const list = options.keys?.(); return Array.isArray(list) ? list : [] } catch { return [] } }
  const keyStats = new Map()
  const statsFor = (id) => {
    let s = keyStats.get(id)
    if (s === undefined) { s = { requests: 0, failed: 0, inputTokens: 0, outputTokens: 0, lastUsedAt: 0 }; keyStats.set(id, s) }
    return s
  }
  const tokenOf = (req) => {
    const raw = req.headers.authorization ?? ''
    return String(/^Bearer\s+(.+)$/i.exec(String(raw).trim())?.[1] ?? String(req.headers['x-api-key'] ?? '')).trim()
  }
  const identify = (req) => {
    const token = tokenOf(req)
    if (token === '') return null
    if (state.key !== '' && sameSecret(token, state.key)) {
      const s = statsFor('master')
      s.lastUsedAt = Date.now()
      return { id: 'master', label: '主密钥', hint: state.key.slice(0, 4) + '…' + state.key.slice(-4),
        rpm: Number(options.masterRpm ?? 0), concurrent: Number(options.masterConcurrent ?? 0) }
    }
    const given = digest(token)
    let found = null
    /* Walk the whole ring: stopping at the first match would tell a local attacker which
       position in the list their guess landed on. */
    for (const entry of keyring()) {
      let bin = null
      try { bin = Buffer.from(String(entry?.hash ?? ''), 'hex') } catch { bin = null }
      if (bin === null || bin.length !== given.length) continue
      if (timingSafeEqual(bin, given) && entry.enabled !== false) found = entry
    }
    if (found === null) return null
    const s = statsFor(found.id)
    s.lastUsedAt = Date.now()
    return { id: String(found.id), label: String(found.label ?? found.id), hint: String(found.hint ?? ''),
      rpm: Number(found.rpm ?? 0), concurrent: Number(found.concurrent ?? 0) }
  }

  /* Sliding one-minute window per key, plus a cap on how many requests we hand upstream at
     once. The pool channels rate-limit us if we pile on, and a runaway client would poison
     every other client's latency. */
  const rateHits = new Map()
  const inFlight = new Map()
  const limits = { maxConcurrent: Number(options.maxConcurrent ?? 32) }
  /* Per-channel concurrency. maxConcurrent above bounds what we hand the pool as a whole, but one
     slow channel can spend all of it: a single logged-in account that answers in 90s holds every
     slot while the rest of the pool idles. Counting per channel (the text before the first colon,
     or the alias of a generic upstream) keeps one bad source from starving the others. */
  const channelInFlight = new Map()
  const channelLimits = { perChannel: Math.max(0, Math.trunc(Number(options.perChannelConcurrent ?? 8)) || 0) }
  const channelWaitMs = Math.max(0, Math.trunc(Number(options.channelWaitMs ?? 2500)) || 0)
  const channelNameOf = (model) => {
    const colon = channelOf(model)
    if (colon !== '') return colon
    /* Generic upstreams are addressed alias/model, and the alias names exactly one endpoint. */
    const slash = typeof model === 'string' ? model.indexOf('/') : -1
    return slash > 0 ? model.slice(0, slash) : ''
  }
  const channelLoad = () => {
    const out = {}
    for (const [name, n] of channelInFlight) if (n > 0) out[name] = n
    return out
  }
  /* Waiting beats refusing for the ordinary case (five requests on a channel capped at four): the
     caller sees latency, not an error. Past that, say exactly what is full and why. */
  /* 等槽位是事件驱动的，不是轮询。旧实现每 100ms 重看一次计数：上一个请求早已结束、槽位明明
     空着，排队者还要干等下一次 tick —— 2026-12-15 基线里排队请求多出上百毫秒的纯睡眠延迟。
     现在 release 直接唤醒队首；等待方同时挂 close 与超时，客户端提前挂断立刻退出（不再占着
     队列位置），channelWaitMs 的拒绝语义保持不变。 */
  const channelWaiters = new Map()
  const dequeueWaiter = (channel, entry) => {
    const q = channelWaiters.get(channel)
    if (q === undefined) return
    const at = q.indexOf(entry)
    if (at >= 0) q.splice(at, 1)
    if (q.length === 0) channelWaiters.delete(channel)
  }
  const wakeChannel = (channel) => {
    const q = channelWaiters.get(channel)
    if (q === undefined || q.length === 0) return
    const entry = q.shift()
    if (q.length === 0) channelWaiters.delete(channel)
    entry()
  }
  const waitForSlot = (channel, ms, res) => new Promise((resolve) => {
    const settle = () => { clearTimeout(timer); res.off('close', settle); dequeueWaiter(channel, settle); resolve() }
    const timer = setTimeout(settle, ms)
    res.once('close', settle)
    const q = channelWaiters.get(channel)
    if (q === undefined) channelWaiters.set(channel, [settle])
    else q.push(settle)
  })
  const enterChannelSlot = async (model, res) => {
    const channel = channelNameOf(model)
    if (channel === '' || channelLimits.perChannel <= 0) return null
    const deadline = Date.now() + channelWaitMs
    while ((channelInFlight.get(channel) ?? 0) >= channelLimits.perChannel) {
      if (res.destroyed || res.writableEnded) {
        return { status: 499, type: 'client_closed', retryAfter: 0, disconnected: true,
          message: 'the client closed while waiting for a channel slot' }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        return { status: 429, type: 'channel_busy', retryAfter: 2,
          message: 'channel “' + channel + '” is already running ' + (channelInFlight.get(channel) ?? 0) + ' request(s) (cap ' + channelLimits.perChannel + '); retry shortly, or pick another model' }
      }
      await waitForSlot(channel, remaining, res)
    }
    /* A client that disconnected during the wait must not take a slot nobody will ever release:
       its 'close' event has already fired, so release listeners attached below would never run. */
    if (res.destroyed || res.writableEnded) {
      return { status: 499, type: 'client_closed', retryAfter: 0, disconnected: true,
        message: 'the client closed while waiting for a channel slot' }
    }
    channelInFlight.set(channel, (channelInFlight.get(channel) ?? 0) + 1)
    let released = false
    const release = () => {
      if (released) return
      released = true
      channelInFlight.set(channel, Math.max(0, (channelInFlight.get(channel) ?? 1) - 1))
      wakeChannel(channel)
    }
    return { release }
  }
  /* 显式路径旧语义: 槽位占到响应结束. 别名 attempt 用 enterChannelSlot 逐候选占/放. */
  const enterChannel = async (model, res) => {
    const slot = await enterChannelSlot(model, res)
    if (slot === null || slot.release === undefined) return slot
    res.once('finish', slot.release)
    res.once('close', slot.release)
    return null
  }
  const inflightTotal = () => { let n = 0; for (const v of inFlight.values()) n += v; return n }
  const limitProblem = (identity) => {
    const id = identity.id
    const rpm = Number.isFinite(identity.rpm) ? identity.rpm : 0
    if (rpm > 0) {
      const now = Date.now()
      const recent = (rateHits.get(id) ?? []).filter((t) => now - t < 60000)
      if (recent.length >= rpm) {
        rateHits.set(id, recent)
        const soonest = Math.max(1, Math.ceil((60000 - (now - recent[0])) / 1000))
        return { status: 429, type: 'rate_limit_exceeded', retryAfter: soonest,
          message: 'key “' + identity.label + '” is limited to ' + rpm + ' requests per minute; retry in ' + soonest + 's' }
      }
      recent.push(now)
      rateHits.set(id, recent)
    }
    const concurrent = Number.isFinite(identity.concurrent) ? identity.concurrent : 0
    if (concurrent > 0 && (inFlight.get(id) ?? 0) >= concurrent) {
      return { status: 429, type: 'rate_limit_exceeded', retryAfter: 2,
        message: 'key “' + identity.label + '” may run ' + concurrent + ' request(s) at a time; retry shortly' }
    }
    if (limits.maxConcurrent > 0 && inflightTotal() >= limits.maxConcurrent) {
      return { status: 429, type: 'rate_limit_exceeded', retryAfter: 2,
        message: 'XIOM is already running ' + inflightTotal() + ' requests (cap ' + limits.maxConcurrent + '); retry shortly' }
    }
    return null
  }
  const enterFlight = (identity, res) => {
    const id = identity.id
    const stats = statsFor(id)
    stats.requests += 1
    /* Token counts are only global on this side, so a key's share is taken as the difference
       across its own request. With concurrent requests the split is approximate. */
    const baseIn = state.stats.inputTokens
    const baseOut = state.stats.outputTokens
    inFlight.set(id, (inFlight.get(id) ?? 0) + 1)
    let released = false
    const release = () => {
      if (released) return
      released = true
      inFlight.set(id, Math.max(0, (inFlight.get(id) ?? 1) - 1))
      stats.inputTokens += Math.max(0, state.stats.inputTokens - baseIn)
      stats.outputTokens += Math.max(0, state.stats.outputTokens - baseOut)
      stats.lastUsedAt = Date.now()
      if (res.statusCode >= 400) stats.failed += 1
    }
    res.once('finish', release)
    res.once('close', release)
  }

  /* Browser clients (a page, an Electron app, a web IDE) cannot even send the request unless
     the preflight is answered and the origin is echoed back. */
  const applyCors = (req, res) => {
    const origin = String(req.headers.origin ?? '')
    if (origin !== '') {
      res.setHeader('access-control-allow-origin', origin)
      res.setHeader('vary', 'origin')
      res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS')
      res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key, anthropic-version, anthropic-beta, openai-beta')
      res.setHeader('access-control-expose-headers', 'x-request-id, x-xiom-request-id, x-xiom-alias, x-xiom-selected-model, x-xiom-selected-channel, x-xiom-degraded, x-xiom-route-summary')
      res.setHeader('access-control-max-age', '600')
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return true }
    return false
  }

  const reasonText = (raw) => {
    /* 400, not 160: the pool puts the blamed account tag inside this message and it must survive
       into the ledger — the tag is the only account-level attribution an upstream failure gives. */
    try {
      const parsed = JSON.parse(raw)
      const message = parsed?.error?.error?.message ?? parsed?.error?.message ?? parsed?.message ?? ''
      return typeof message === 'string' ? message.slice(0, 400) : ''
    } catch { return '' }
  }
  /* Some upstreams dress a dead model as a 400 rather than a 5xx. Only those count as the
     channel's fault; a malformed caller body must never park a healthy model. */
  const parkableAnswer = (status, reason) => status >= 500 || status === 429 || status === 408
    || /(not found|unavailable|not service info|no usable credential|insufficient_balance|无权调用|余额)/i.test(String(reason ?? ''))

  /* The one upstream failure every client shows as a bare "400 Bad Request": the prompt did not
     fit. Channels word it a dozen ways and none of it survives into a client's error toast, so it
     is rewritten here once, with the upstream's own sentence kept at the end. */
  const CONTEXT_WORDS = /(context length|context window|maximum context|too many tokens|input is too long|prompt is too long|tokens exceed|reduce the length|max_tokens is too large|上下文|超出.{0,8}(长度|上限))/i
  const readableUpstream = (message, model) => {
    const original = String(message ?? '')
    if (original === '' || !CONTEXT_WORDS.test(original)) return original
    const who = model === '' ? 'this model' : '“' + model + '”'
    return 'the request is too long for ' + who + ': it does not fit the context window. Shorten the prompt or lower max_tokens. Upstream said: ' + original
  }

  /** Forward one request to the pool relay, streaming the answer back untouched. */
  function proxy(req, res, buffered) {
    let model = ''
    let streaming = false
    let payload = buffered
    let parsedBody = null
    if (buffered !== undefined) {
      try {
        parsedBody = JSON.parse(buffered)
        if (typeof parsedBody.model === 'string') model = parsedBody.model
        streaming = parsedBody.stream === true
      } catch { /* a body we cannot read is forwarded as-is; the upstream will answer 400 */ }
    }
    const route = routeFor(model)
    if (route.alias !== '' && parsedBody !== null && route.model !== model) payload = JSON.stringify({ ...parsedBody, model: route.model })
    const url = new URL(route.base + req.url)
    const headers = { ...req.headers, host: url.host }
    delete headers.authorization
    delete headers['x-api-key']
    /* Content negotiation and hop-by-hop headers belong to this hop, not to the caller: if the
       client's accept-encoding is forwarded the relay may answer gzip, and the SSE repair below
       reads gzip bytes as text — the stream then never finds a frame and the caller waits for
       the socket. Asking for identity keeps the bytes readable, whatever the client asked for. */
    delete headers['accept-encoding']
    delete headers['connection']
    delete headers['keep-alive']
    delete headers['proxy-connection']
    delete headers['transfer-encoding']
    delete headers['te']
    delete headers['trailer']
    delete headers['upgrade']
    if (payload !== undefined) {
      headers['content-length'] = String(Buffer.byteLength(payload))
      delete headers['transfer-encoding']
    }
    if (buffered !== undefined) {
      const trace = traceOf(res)
      trace.model = model
      trace.channel = route.alias !== '' ? route.alias : (model.includes(':') ? model.slice(0, model.indexOf(':')) : '')
      trace.stream = streaming
    }
    if (route.key !== '') headers.authorization = 'Bearer ' + route.key
    const started = Date.now()
    let firstByteMs = null
    let firstByteTimer = null
    let answerTimer = null
    let done = false
    const clearFirstByte = () => { if (firstByteTimer !== null) { clearTimeout(firstByteTimer); firstByteTimer = null } }
    const clearAnswer = () => { if (answerTimer !== null) { clearTimeout(answerTimer); answerTimer = null } }
    const settle = (ok, reason, status = undefined) => {
      if (done) return
      done = true
      clearFirstByte()
      clearAnswer()
      if (ok) markModelOk(model, firstByteMs)
      else markModelFail(model, reason, false, status)
    }
    /* One way to end a request whose upstream broke: JSON before headers go out, an SSE error
       frame after them. Ending the client response is the part that matters — a dead upstream
       must never leave the caller waiting on a socket nobody will ever write to again. */
    const failNow = (message, status = 502, type = 'upstream_error') => {
      if (done) return
      state.error = message
      traceOf(res).error = message
      state.stats.failed += 1
      settle(false, message, status)
      if (!res.headersSent) {
        if (!res.destroyed) openaiError(res, status, message, type)
        return
      }
      if (res.destroyed || res.writableEnded) return
      try { res.write('data: ' + JSON.stringify({ error: { message, type, code: type } }) + '\n\n') } catch { /* client gone */ }
      try { res.end() } catch { try { res.destroy() } catch { /* already gone */ } }
    }
    let upstreamAnswer = null
    /* 一次瞬时失败不该出现在调用方眼前：上游一秒内回 500/502、socket 被掐，都不是这个模型的
       真实状态，而调用方只想要答案。客户端还没收到任何字节时，同一请求重发一次（250ms 后），
       第二次仍失败才按原逻辑报错并把模型记账。只对「重发有意义」的形态生效：5xx/408，且不是
       端点级拒绝或凭据类终态 —— 那两种重发只会再花一次超时。流式与非流式都适用：失败状态码
       的响应体现在整段读完才写，因此两种形态都还有重发的机会。 */
    let out = null
    let attemptNo = 0
    let attemptSeq = 0
    const maxAttempts = 2
    const scheduleAttempt = () => {
      setTimeout(() => {
        if (done || res.destroyed || res.writableEnded) return
        try { upstreamAnswer?.destroy() } catch { /* already gone */ }
        startAttempt()
      }, 250)
    }
    const worthRetry = (status, text) => (status >= 500 || status === 408)
      && payload !== undefined
      && !ENDPOINT_REJECTED.test(String(text))
      && !TERMINAL_CHANNEL.test(String(text))
    const retryOrFail = (message, status = 502, type = 'upstream_error') => {
      if (worthRetry(status, message) && attemptNo + 1 < maxAttempts
        && !done && !res.headersSent && !res.destroyed && !res.writableEnded) {
        attemptNo += 1
        clearFirstByte()
        clearAnswer()
        firstByteMs = null
        scheduleAttempt()
        return
      }
      failNow(message, status, type)
    }
    /* A caller that hits Esc (or whose app crashes) must not keep paying for tokens. Closing
       the client socket tears down the upstream leg as soon as the answer is still in flight. */
    const hangUp = () => {
      if (done || res.writableEnded) return
      done = true
      clearFirstByte()
      clearAnswer()
      state.stats.aborted += 1
      traceOf(res).aborted = true
      try { out.destroy(new Error('client disconnected')) } catch { /* already gone */ }
      try { upstreamAnswer?.destroy() } catch { /* already gone */ }
    }
    res.on('close', hangUp)
    function startAttempt() {
    const seq = ++attemptSeq
    /* 重发之后，上一次上游的事件还会继续到达：seq 不同就一律忽略，否则一个被丢掉的上游
       就能再来一次重发，把两次机会一次花光。 */
    const alive = () => !done && seq === attemptSeq
    out = httpRequest({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: req.method, headers }, (up) => {
      upstreamAnswer = up
      up.on('error', (e) => retryOrFail(String(e?.message ?? e), 502, 'upstream_error'))
      up.on('aborted', () => retryOrFail('upstream aborted the answer', 502, 'upstream_aborted'))
      const code = up.statusCode ?? 502
      const failed = code >= 400
      const parkable = code >= 500 || code === 429 || code === 408
      if (!failed) state.error = ''
      up.on('data', () => {
        if (firstByteMs === null) {
          firstByteMs = Date.now() - started
          clearFirstByte()
          traceOf(res).ttfbMs = firstByteMs
        }
      })
      if (streaming) {
        /* Stream straight through, but repair an answer that lives only in reasoning_content. */
        const fold = createSseFold()
        /* Chunks are bytes, not characters: a 3-byte 汉字 can straddle a TCP boundary, and
           toString('utf8') per chunk turns each half into U+FFFD. StringDecoder holds the
           partial sequence until the next chunk completes it. */
        const decoder = new StringDecoder('utf8')
        /* The token counts travel in the last frame of the stream, but the answer is already on
           its way out: keep the tail of the raw text just long enough to read the usage block. */
        let tailWindow = ''
        /* The body below is rebuilt (reasoning injected, tool frames rebased), so a length the
           upstream declared is no longer true of what we send; and a forwarded connection header
           would tie the caller's socket to the upstream's lifetime. */
        const streamHeaders = { ...up.headers }
        delete streamHeaders['content-length']
        delete streamHeaders['transfer-encoding']
        delete streamHeaders['connection']
        delete streamHeaders['keep-alive']
        /* A failed status is held back until the body is complete: only then is it known whether
           this is a transient 5xx worth one more attempt, or the answer the caller must hear. */
        if (!failed) res.writeHead(code, streamHeaders)
        const errChunks = []
        up.on('data', (chunk) => {
          if (!alive()) return
          if (failed) {
            errChunks.push(chunk)
            if (Buffer.concat(errChunks).length > MAX_REPLY_BYTES) {
              failNow('the upstream error body is larger than ' + Math.round(MAX_REPLY_BYTES / 1048576) + ' MiB', 502, 'upstream_error')
              try { up.destroy(new Error('error body too large')) } catch { /* already gone */ }
            }
            return
          }
          const raw = decoder.write(chunk)
          tailWindow = (tailWindow + raw).slice(-4096)
          const out1 = fold.push(raw)
          if (fold.overflowed) {
            failNow('the upstream stream sent more than ' + Math.round(MAX_SSE_BUFFER / 1048576)
              + ' MiB without a single SSE frame; the channel is not speaking event-stream', 502, 'upstream_error')
            try { up.destroy(new Error('unframed stream')) } catch { /* already gone */ }
            return
          }
          if (out1 === '' || res.destroyed) return
          /* A slow client must slow the upstream down, not fill our heap: when the socket
             buffer is full, pause the upstream until the client drains. */
          if (res.write(out1) === false) { up.pause(); res.once('drain', () => up.resume()) }
        })
        up.on('end', () => {
          if (!alive()) return
          if (failed) {
            const raw = Buffer.concat(errChunks).toString('utf8')
            const reason = reasonText(raw) || ('upstream answered ' + code)
            traceOf(res).error = reason
            /* The refusal can sit outside an OpenAI error envelope: Trae answers
               {"code":4011,"message":"access_rejected [U002]"}, which reasonText cannot name. */
            const rejectedHere = ENDPOINT_REJECTED.test(raw.slice(0, 4096))
            if (!rejectedHere && worthRetry(code, raw) && attemptNo + 1 < maxAttempts && !res.destroyed) {
              attemptNo += 1
              clearFirstByte()
              clearAnswer()
              firstByteMs = null
              scheduleAttempt()
              return
            }
            const parked = parkable || rejectedHere || parkableAnswer(code, reason)
            settle(!parked, rejectedHere ? 'access_rejected: ' + reason : reason, code)
            if (!res.destroyed && !res.headersSent) {
              const head = { ...up.headers }
              delete head['transfer-encoding']
              delete head['connection']
              delete head['keep-alive']
              res.writeHead(code, head)
              res.end(raw)
            }
            return
          }
          const last = decoder.end()
          if (last !== '') {
            tailWindow = (tailWindow + last).slice(-4096)
            const more = fold.push(last)
            if (more !== '' && !res.destroyed) res.write(more)
          }
          const tail = fold.flush()
          if (tail !== '' && !res.destroyed) res.write(tail)
          if (!res.destroyed) res.end()
          applyUsage(traceOf(res), usageOf(tailWindow))
          settle(true, '', code)
        })
        return
      }
      /* Not streaming: buffer so the answer can be repaired and the length is honest. */
      const chunks = []
      let received = 0
      up.on('data', (chunk) => {
        if (!alive()) return
        received += chunk.length
        if (received > MAX_REPLY_BYTES) {
          chunks.length = 0
          failNow('the upstream answer is larger than ' + Math.round(MAX_REPLY_BYTES / 1048576)
            + ' MiB; raise XIOM_GATEWAY_MAX_REPLY_MB only if the channel really answers that big', 502, 'upstream_error')
          try { up.destroy(new Error('reply too large')) } catch { /* already gone */ }
          return
        }
        chunks.push(chunk)
      })
      up.on('end', () => {
        if (!alive()) return
        let payload = Buffer.concat(chunks)
        const outHeaders = { ...up.headers }
        const rawText = payload.toString('utf8')
        /* Nothing has been written to the caller yet, so a transient 5xx can still be retried
           once instead of being handed over as this model's answer. */
        if (failed && worthRetry(code, rawText.slice(0, 4096)) && attemptNo + 1 < maxAttempts
          && !res.destroyed && !res.headersSent) {
          attemptNo += 1
          clearFirstByte()
          clearAnswer()
          firstByteMs = null
          scheduleAttempt()
          return
        }
        let reason = ''
        if (failed) {
          reason = reasonText(rawText).slice(0, 160)
          /* Rewrite the one 400 a caller can act on, in the body it will actually read. */
          const readable = readableUpstream(reason, model)
          if (readable !== reason && readable !== '') {
            try {
              const parsedUp = JSON.parse(payload.toString('utf8'))
              if (parsedUp !== null && typeof parsedUp === 'object' && parsedUp.error !== null && parsedUp.error !== undefined) {
                parsedUp.error.message = readable
                payload = Buffer.from(JSON.stringify(parsedUp), 'utf8')
                delete outHeaders['content-encoding']
                reason = readable.slice(0, 160)
              }
            } catch { /* a body we cannot parse is forwarded untouched */ }
          }
        } else if (model !== '') {
          const folded = foldChatBody(payload.toString('utf8'))
          if (folded !== null) { payload = Buffer.from(folded, 'utf8'); delete outHeaders['content-encoding'] }
        }
        if (!failed) {
          applyUsage(traceOf(res), usageOf(payload.toString('utf8')))
          /* The answer itself is capability data, and chat/completions is the one path that is
             forwarded rather than rebuilt — so the same lesson the one-shot path learns has to
             be learned here, from the body we already hold in memory. */
          if (model !== '' && options.catalog !== undefined) {
            try {
              const message = JSON.parse(payload.toString('utf8'))?.choices?.[0]?.message
              if (message !== undefined && message !== null) {
                const calledTool = Array.isArray(message.tool_calls) && message.tool_calls.length > 0
                const thinkingOnly = typeof message.content !== 'string' && typeof message.reasoning_content === 'string'
                const profile = requestProfileOf(parsedBody)
                const capabilities = {
                  ...(profile.hasImageInput ? { vision: true } : {}),
                  ...(profile.needsJsonSchema ? { jsonSchema: true } : {}),
                  ...(streaming ? { streaming: true } : {}),
                }
                if (calledTool || thinkingOnly || Object.keys(capabilities).length > 0) {
                  options.catalog.learn?.({ model, toolCall: calledTool, reasoningOnly: thinkingOnly, capabilities,
                    protocol: 'openai.chat.completions', endpoint: route.alias || (model.includes(':') ? model.slice(0, model.indexOf(':')) : '') })
                }
              }
            } catch { /* a body we cannot parse teaches us nothing */ }
          }
        } else traceOf(res).error = reason !== '' ? reason : 'upstream answered ' + code
        delete outHeaders['content-length']
        delete outHeaders['transfer-encoding']
        if (!res.destroyed) {
          res.writeHead(code, outHeaders)
          res.end(payload)
        }
        /* A 400 that says the model is gone (logged out channel, lost entitlement, no balance)
           is as final as a 500, so those park too — while a 400 caused by the caller's own
           malformed body must not take a healthy model out of service. */
        /* See the streaming path: a refusal body outside the OpenAI envelope (`access_rejected`)
           parks the channel at once, because the account is fine and the whole surface is gone. */
        const rejected = failed && ENDPOINT_REJECTED.test(payload.toString('utf8').slice(0, 4096))
        const parked = parkable || rejected || (failed && parkableAnswer(code, reason))
        settle(!parked, rejected ? 'access_rejected: ' + (reason !== '' ? reason : 'the upstream refuses this endpoint')
          : (reason !== '' ? reason : 'upstream answered ' + code), code)
      })
    })
    /* Streaming callers notice silence immediately, so bound the wait for the first byte. A
       non-streaming caller cannot tell a slow answer from a dead channel, so it gets a longer
       deadline of the same kind: the first byte is the whole answer there. */
    if (streaming) {
      firstByteTimer = setTimeout(() => {
        if (firstByteMs !== null || !alive()) return
        const seconds = Math.round(FIRST_BYTE_TIMEOUT_MS / 1000)
        failNow('the channel for ' + (model === '' ? 'this request' : model) + ' did not start answering within ' + seconds + 's', 504, 'upstream_slow')
        out.destroy(new Error('first byte timeout'))
      }, FIRST_BYTE_TIMEOUT_MS)
    } else {
      answerTimer = setTimeout(() => {
        if (firstByteMs !== null || !alive()) return
        const seconds = Math.round(NONSTREAM_TIMEOUT_MS / 1000)
        failNow('the channel for ' + (model === '' ? 'this request' : model) + ' sent nothing in '
          + seconds + 's, which means the channel is dead rather than slow; use another model or raise XIOM_GATEWAY_NONSTREAM_MS', 504, 'upstream_slow')
        out.destroy(new Error('answer timeout'))
      }, NONSTREAM_TIMEOUT_MS)
    }
    out.setTimeout(streaming ? STREAM_IDLE_TIMEOUT_MS : TOTAL_TIMEOUT_MS, () => {
      if (!alive()) return
      const seconds = Math.round((streaming ? STREAM_IDLE_TIMEOUT_MS : TOTAL_TIMEOUT_MS) / 1000)
      failNow('the upstream channel did not answer within ' + seconds + 's', 504, 'upstream_timeout')
      out.destroy(new Error('upstream idle timeout'))
    })
    out.on('error', (e) => {
      if (!alive()) return
      retryOrFail(String(e?.message ?? e), 502, 'upstream_error')
    })
    if (payload !== undefined) out.end(payload)
    else req.pipe(out)
    }
    startAttempt()
  }

  /**
   * Read the whole request body.
   *
   * Needed by the pre-flight check: without it a call that forgets `messages` is forwarded
   * verbatim to the pool and comes back as a 502 "the channel reported a failure without a
   * message" from whichever account answered first — which reads like a broken account.
   */
  /* Largest body we will buffer. Without a cap, one POST with a 4 GB "messages" array parks the
     whole app: the process holds the bytes in memory and every other caller waits behind it.
     32 MiB is far above a real context window (a 1 M-token prompt is ~4 MiB of UTF-8). */
  const MAX_BODY_BYTES = (() => {
    const mb = Number(process.env.XIOM_GATEWAY_MAX_BODY_MB)
    return Number.isFinite(mb) && mb > 0 ? Math.round(mb * 1048576) : 32 * 1048576
  })()

  function bodyTooLarge(limit) {
    const error = new Error('request body is larger than ' + Math.round(limit / 1048576)
      + ' MiB; send fewer or shorter messages, or raise XIOM_GATEWAY_MAX_BODY_MB')
    error.code = 'BODY_TOO_LARGE'
    return error
  }

  async function readBody(req) {
    /* Trust the declared length first, so an oversized upload is refused before we read it. */
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw bodyTooLarge(MAX_BODY_BYTES)
    const chunks = []
    let total = 0
    for await (const chunk of req) {
      total += chunk.length
      if (total > MAX_BODY_BYTES) throw bodyTooLarge(MAX_BODY_BYTES)
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  /* readBody, but an oversized body becomes a plain 413 sentence instead of a generic 500. */
  async function readBodyOr(req, res, reply) {
    try {
      return await readBody(req)
    } catch (error) {
      if (error?.code !== 'BODY_TOO_LARGE') throw error
      state.stats.failed += 1
      reply(res, 413, error.message)
      return null
    }
  }

  /**
   * /v1/embeddings.
   *
   * Every channel in the pool serves chat completions only: the relay answers
   * "… is not a path this relay forwards" for embeddings, and no catalog entry is an
   * embedding model. So this handler forwards the request upstream (it will start working the
   * day a channel exposes vectors) and otherwise returns 501 with the reason. Inventing a
   * vector here — hashing the text into floats, say — would silently poison every RAG index
   * built on top of it, which is worse than a clear refusal.
   */
  function embeddingsBodyProblem(body) {
    if (typeof body?.model !== 'string' || body.model.trim() === '') return 'model is required'
    const input = body.input
    if (input === undefined) return 'input is required'
    if (typeof input === 'string') return input.trim() === '' ? 'input must not be empty' : ''
    if (!Array.isArray(input) || input.length === 0) return 'input must be a string or a non-empty array'
    const first = input[0]
    if (typeof first === 'string') {
      return input.some((v) => typeof v !== 'string') ? 'input must be an array of strings' : ''
    }
    if (typeof first === 'number') {
      return input.some((v) => typeof v !== 'number') ? 'input must be an array of numbers (token array)' : ''
    }
    if (Array.isArray(first)) {
      const bad = input.some((row) => !Array.isArray(row) || row.some((v) => typeof v !== 'number'))
      return bad ? 'input must be an array of token arrays' : ''
    }
    return 'input must be a string, an array of strings, a token array, or an array of token arrays'
  }

  /* A real vector service can be plugged in without touching the pool: XIOM reads
     %APPDATA%\XIOM\xiom\embeddings.json ({"base":"http://127.0.0.1:11434/v1","key":""}) and
     forwards /v1/embeddings there. Without it the request goes to the pool relay, which has no
     such route — hence the 501 below. */
  const embeddingsTarget = (() => {
    const raw = options.embeddingsUpstream
    const base = typeof raw?.base === 'string' ? raw.base.trim().replace(/\/+$/, '') : ''
    if (base === '') return null
    return { base, key: typeof raw?.key === 'string' ? raw.key : '' }
  })()

  function handleEmbeddings(req, res) {
    return (async () => {
      if (req.method !== 'POST') { state.stats.failed += 1; return openaiError(res, 405, 'method not allowed', 'invalid_request_error') }
      const raw = await readBodyOr(req, res, openaiError)
      if (raw === null) return
      let body
      try { body = JSON.parse(raw === '' ? '{}' : raw) } catch {
        state.stats.failed += 1
        return openaiError(res, 400, 'body is not JSON', 'invalid_request_error')
      }
      const problem = embeddingsBodyProblem(body)
      /* Name the model in the ledger even when the answer is a local 501 — an unattributed row
         is a row the owner cannot read. */
      traceOf(res).model = typeof body.model === 'string' ? body.model : ''
      traceOf(res).channel = traceOf(res).model.includes(':') ? traceOf(res).model.slice(0, traceOf(res).model.indexOf(':')) : ''
      if (problem !== '') { state.stats.failed += 1; return openaiError(res, 400, problem, 'invalid_request_error') }
      /* dimensions/encoding_format pass through untouched: they mean the same upstream. */
      /* Three sources, in order: a direct upstream named by the model alias, the explicit vectors
         endpoint (embeddings.json), then the pool relay, which has no vector route. */
      const embedRoute = routeFor(typeof body.model === 'string' ? body.model : '')
      if (embedRoute.alias !== '') traceOf(res).channel = embedRoute.alias
      const embedOverride = embedRoute.alias !== '' ? { base: embedRoute.base, key: embedRoute.key } : embeddingsTarget
      const payload = JSON.stringify({ ...body, ...(embedRoute.alias !== '' && embedRoute.model !== body.model ? { model: embedRoute.model } : {}), stream: undefined })
      const url = new URL((embedOverride?.base ?? upstreamBaseOf()) + '/v1/embeddings')
      const headers = { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }
      const upstreamKey = embedOverride !== null ? embedOverride.key : (options.upstreamKey?.() ?? '')
      if (upstreamKey !== '') headers.authorization = 'Bearer ' + upstreamKey
      const answer = await new Promise((resolve) => {
        const out = httpRequest({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers }, (up) => {
          const chunks = []
          up.on('data', (c) => chunks.push(c))
          up.on('end', () => resolve({ status: up.statusCode ?? 502, text: Buffer.concat(chunks).toString('utf8') }))
          const cut = (e) => resolve({ status: 502, text: JSON.stringify({ error: { message: String(e?.message ?? e) } }) })
          up.on('error', cut)
          up.on('aborted', () => cut(new Error('upstream aborted the answer')))
        })
        out.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => { out.destroy(new Error('upstream idle timeout')) })
        out.on('error', (e) => resolve({ status: 502, text: JSON.stringify({ error: { message: String(e?.message ?? e) } }) }))
        out.end(payload)
      })
      if (answer.status < 400) {
        try { return json(res, answer.status, JSON.parse(answer.text)) } catch { return json(res, 502, { error: { message: 'upstream answered non-JSON for embeddings', type: 'upstream_error' } }) }
      }
      let detail = answer.text.slice(0, 400)
      try { detail = JSON.parse(answer.text)?.error?.message ?? detail } catch {}
      if (embedOverride !== null) {
        state.stats.failed += 1
        return openaiError(res, answer.status, '向量上游 ' + embedOverride.base + ' 拒绝了请求：' + detail, 'upstream_error')
      }
      if (/not a path this relay forwards|relay_no_route|unsupported/i.test(detail)) {
        state.stats.failed += 1
        return openaiError(res, 501, 'XIOM 没有可用的向量接口：账号池里的渠道（trae / codearts / buddy / qodercn / loomy / raccoon / minimax / doubao）只提供对话补全，relay 也不转发 /v1/embeddings。请改用本地向量模型（如 Ollama 的 bge-m3 / nomic-embed-text），或在有向量能力的上游接入后再试。原始上游应答：' + detail, 'not_implemented')
      }
      state.stats.failed += 1
      return openaiError(res, answer.status, detail, 'upstream_error')
    })().catch((e) => { state.stats.failed += 1; if (!res.headersSent) openaiError(res, 500, String(e?.message ?? e), 'internal_error') })
  }

  /** Return a human message when an OpenAI chat body cannot possibly succeed. */
  function chatBodyProblem(body) {
    const messages = body?.messages
    if (!Array.isArray(messages) || messages.length === 0) {
      return 'body.messages must be a non-empty array of { role, content } — every upstream channel needs at least one message'
    }
    return ''
  }

  /**
   * Make one tool definition readable by every channel adapter.
   *
   * xdpoolDualTools — the pool's adapters do not agree on the wire shape. codearts, loomy,
   * raccoon, qodercn and minimax read `tool.name` (flat, the Responses shape) and answer
   * 502 "Function name cannot empty" / "Cannot read properties of undefined" when given the
   * standard OpenAI nested shape; the WorkBuddy and TRAE adapters pass the nested shape
   * straight upstream. Sending both keys satisfies both, which is measurable: before this
   * only buddy and trae accepted a tools[] payload, after it all seven channels do.
   */
  function dualTool(tool) {
    if (tool == null || typeof tool !== 'object' || tool.type !== 'function') return tool
    const nested = tool.function != null && typeof tool.function === 'object' ? tool.function : null
    const name = nested?.name ?? tool.name
    if (typeof name !== 'string' || name === '') return tool
    const description = nested?.description ?? tool.description ?? ''
    const parameters = nested?.parameters ?? tool.parameters ?? { type: 'object', properties: {} }
    return { type: 'function', name, description, parameters, function: { name, description, parameters } }
  }

  /* mergeFragment now lives in tool-calls.mjs: the Anthropic layer needs the same rule and a
     second copy here is exactly how two copies drift apart. */

  /** A copy of the chat body whose tools[] carry both shapes; the input when there is nothing to do. */
  function dualTools(body) {
    if (!Array.isArray(body?.tools) || body.tools.length === 0) return body
    return { ...body, tools: body.tools.map(dualTool) }
  }

  /**
   * Channels that answer as if the tool result never arrived.
   *
   * Every wire spells tool traffic as a pair — an assistant tool_calls entry, then a
   * role:"tool" answer — and the model is supposed to read the answer and move on. Four
   * channels measured here (2026-12-05, one probe per model on all 38) instead drop the
   * whole tool conversation from the HISTORY: the model calls, the result comes back, the
   * next turn reads as if nobody had answered, so it re-issues the identical call forever.
   * Users report that as "工具无法使用" / "the tools don't work".
   *
   * The workaround keeps the information, not the wire shape: the call becomes an assistant
   * sentence and the result becomes a user sentence, which every one of those channels reads
   * correctly (probe: 4/4 answered from the result instead of re-calling). The tool
   * DEFINITIONS still travel, so the first round of a conversation calls tools natively.
   */
  const TOOL_HISTORY_BLIND_DEFAULT = ['minimax', 'qodercn', 'raccoon', 'trae']
  function toolHistoryBlind(channel) {
    const configured = options.toolHistoryBlind
    if (Array.isArray(configured) || configured instanceof Set) return configured.has ? configured.has(channel) : configured.includes(channel)
    return TOOL_HISTORY_BLIND_DEFAULT.includes(channel)
  }
  /** "trae:deepseek-v4.1-flash" -> "trae" */
  function channelOfModel(model) {
    const text = typeof model === 'string' ? model : ''
    return text.includes(':') ? text.slice(0, text.indexOf(':')) : ''
  }
  /**
   * Re-spell an answered tool exchange as plain sentences for a blind channel.
   *
   * Idempotent: the rewritten history carries no `role:"tool"` and no `tool_calls`, so a
   * second pass (responses -> chat -> stream) is a no-op. Returns the body unchanged whenever
   * the channel is not blind or nothing has been answered yet — a tool call with no result
   * must still travel as a tool call, otherwise the model could never call a tool at all.
   */
  function flattenToolHistory(body) {
    if (!toolHistoryBlind(channelOfModel(body?.model))) return body
    const messages = Array.isArray(body?.messages) ? body.messages : null
    if (messages === null) return body
    const answered = messages.some((message) => message?.role === 'tool'
      || (Array.isArray(message?.content) && message.content.some((part) => part?.type === 'tool-result')))
    if (!answered) return body
    const names = new Map()
    for (const message of messages) {
      for (const call of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
        if (call?.id !== undefined) names.set(String(call.id), typeof call.function?.name === 'string' ? call.function.name : (typeof call.name === 'string' ? call.name : ''))
      }
    }
    const out = []
    for (const message of messages) {
      if (message?.role === 'tool') {
        const called = names.get(String(message.tool_call_id ?? message.toolCallId ?? message.id ?? '')) ?? ''
        const text = typeof message.content === 'string'
          ? message.content
          : Array.isArray(message.content)
            ? message.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
            : String(message.content ?? '')
        out.push({ role: 'user', content: '工具 ' + (called === '' ? '（未记名）' : called) + ' 返回：' + text })
        continue
      }
      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : []
      if (message?.role === 'assistant' && calls.length > 0) {
        const said = typeof message.content === 'string' ? message.content : ''
        const notes = calls.map((call) => {
          const name = typeof call.function?.name === 'string' ? call.function.name : (typeof call.name === 'string' ? call.name : '')
          const args = typeof call.function?.arguments === 'string' ? call.function.arguments : (typeof call.arguments === 'string' ? call.arguments : '{}')
          return '（我调用了工具 ' + name + '，参数 ' + args + '）'
        }).join('')
        out.push({ role: 'assistant', content: said === '' ? notes : said + '\n' + notes })
        continue
      }
      out.push(message)
    }
    out.push({ role: 'system', content: '上面「工具 X 返回：…」是工具的真实返回结果。请直接依据这些结果回答用户，不要重复调用同一个工具。' })
    return { ...body, messages: out }
  }

  /**
   * chat/completions (one shot) against the pool relay.
   *
   * The relay answers in SSE even when the caller did not ask to stream — the shim always
   * streams from upstream. So this folds an SSE body into one completion instead of assuming
   * JSON, which is what made the first non-streaming /v1/responses attempt answer 500.
   */
  function chatOnceAttempt(rawBody, clientRes) {
    const body = flattenToolHistory(rawBody)
    return new Promise((resolve, reject) => {
      /* Same contract as proxy(): if the caller hangs up, stop the upstream generation. */
      let request = null
      let upstreamAnswer = null
      let hungUp = false
      let settled = false
      let requestSent = false
      let sawByte = false
      let answerTimer = null
      const hangUp = () => {
        if (hungUp) return
        hungUp = true
        state.stats.aborted += 1
        if (clientRes) traceOf(clientRes).aborted = true
        try { request?.destroy(new Error('client disconnected')) } catch { /* already gone */ }
        try { upstreamAnswer?.destroy() } catch { /* already gone */ }
      }
      if (clientRes) clientRes.on('close', hangUp)
      /* Success here is as healthy as a proxied success: clear the stale error and feed the
         health table, so /v1/responses and /v1/messages also take models out of service. */
      const startedAt = Date.now()
      const onceModel = typeof body?.model === 'string' ? body.model : ''
      const trace = clientRes === undefined ? null : traceOf(clientRes)
      if (trace !== null) {
        trace.model = onceModel
        trace.channel = onceModel.includes(':') ? onceModel.slice(0, onceModel.indexOf(':')) : ''
      }
      const finish = (ok, value) => {
        if (settled) return
        settled = true
        if (answerTimer !== null) { clearTimeout(answerTimer); answerTimer = null }
        if (clientRes) clientRes.off('close', hangUp)
        if (trace !== null) {
          if (ok) {
            const usage = value?.usage
            if (usage !== undefined && usage !== null) {
              trace.inputTokens = Math.max(0, Math.round(Number(usage.prompt_tokens ?? 0)) || 0)
              trace.outputTokens = Math.max(0, Math.round(Number(usage.completion_tokens ?? 0)) || 0)
              trace.cachedTokens = Math.max(0, Math.round(Number(usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0)) || 0)
              trace.reasoningTokens = Math.max(0, Math.round(Number(usage.completion_tokens_details?.reasoning_tokens ?? 0)) || 0)
            }
          } else if (!hungUp) trace.error = String(value?.message ?? value).slice(0, 200)
        }
        if (ok) {
          state.error = ''
          markModelOk(onceModel, Date.now() - startedAt)
          /* What the answer contains is capability data: a tool call proves the channel can do
             tools, and a reply carried only by reasoning_content proves it is a reasoning model. */
          const message = value?.choices?.[0]?.message
          if (onceModel !== '' && message !== undefined && message !== null && options.catalog !== undefined) {
            const calledTool = Array.isArray(message.tool_calls) && message.tool_calls.length > 0
            const thinkingOnly = typeof message.content !== 'string' && typeof message.reasoning_content === 'string'
            const profile = requestProfileOf(body)
            const capabilities = {
              ...(profile.hasImageInput ? { vision: true } : {}),
              ...(profile.needsJsonSchema ? { jsonSchema: true } : {}),
            }
            if (calledTool || thinkingOnly || Object.keys(capabilities).length > 0) {
              options.catalog.learn?.({ model: onceModel, toolCall: calledTool, reasoningOnly: thinkingOnly, capabilities,
                protocol: 'openai.chat.completions', endpoint: onceRoute.alias || (onceModel.includes(':') ? onceModel.slice(0, onceModel.indexOf(':')) : '') })
            }
          }
          resolve(value)
          return
        }
        const message = String(value?.message ?? value)
        if (!hungUp && !/client disconnected/.test(message)) {
          const status = Number.isInteger(value?.xiomStatus) ? value.xiomStatus : value?.upstreamStatus
          markModelFail(onceModel, message, false, status)
        }
        reject(value)
      }
      const onceRoute = routeFor(onceModel)
      /* Direct upstreams are addressed alias/model; the alias is the channel in every report. */
      if (trace !== null && onceRoute.alias !== '') trace.channel = onceRoute.alias
      const url = new URL(onceRoute.base + '/v1/chat/completions')
      const payload = Buffer.from(JSON.stringify(onceRoute.alias === '' || onceRoute.model === onceModel ? body : { ...body, model: onceRoute.model }))
      const headers = { 'content-type': 'application/json', 'content-length': payload.length, accept: 'text/event-stream, application/json' }
      if (onceRoute.key !== '') headers.authorization = 'Bearer ' + onceRoute.key
      const req = httpRequest({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers }, (up) => {
        upstreamAnswer = up
        const chunks = []
        let received = 0
        up.on('error', (error) => {
          if (!Number.isInteger(error?.xiomStatus) && !Number.isInteger(error?.upstreamStatus)) {
            error.xiomStatus = 502
            error.xiomType = 'upstream_error'
          }
          finish(false, error)
        })
        up.on('aborted', () => {
          const error = new Error('upstream aborted the answer')
          error.xiomStatus = 502
          error.xiomType = 'upstream_error'
          finish(false, error)
        })
        up.on('data', (c) => {
          if (settled) return
          if (!sawByte) {
            sawByte = true
            if (answerTimer !== null) { clearTimeout(answerTimer); answerTimer = null }
          }
          if (trace !== null && trace.ttfbMs === null) trace.ttfbMs = Date.now() - startedAt
          received += c.length
          if (received > MAX_REPLY_BYTES) {
            const failure = new Error('the upstream answer is larger than ' + Math.round(MAX_REPLY_BYTES / 1048576)
              + ' MiB; raise XIOM_GATEWAY_MAX_REPLY_MB only if the channel really answers that big')
            failure.xiomStatus = 502
            failure.xiomType = 'upstream_error'
            finish(false, failure)
            try { up.destroy(failure) } catch { /* already gone */ }
            return
          }
          chunks.push(c)
        })
        up.on('end', () => {
          if (settled) return
          const text = Buffer.concat(chunks).toString('utf8')
          if ((up.statusCode ?? 500) >= 400) {
            const failure = new Error(readableUpstream(upstreamErrorText(text), onceModel))
            failure.upstreamStatus = up.statusCode ?? 500
            failure.responseReceived = true
            failure.retryAfterMs = retryAfterMs(up.headers?.['retry-after'])
            return finish(false, failure)
          }
          const trimmed = text.trimStart()
          if (!trimmed.startsWith('data:')) {
            try { return finish(true, JSON.parse(text)) } catch (e) { return finish(false, e) }
          }
          const message = { role: 'assistant', content: '' }
          const tracker = createToolCallTracker()
          let usage
          let reasoning = ''
          /* 共享解析器：多行 data: 拼接、CRLF 归一，截断的最后一行也尝试解析。 */
          const consume = (data) => {
            if (data === '[DONE]') return
            let event
            try { event = JSON.parse(data) } catch { return }
            if (event.usage) usage = event.usage
            const delta = event.choices?.[0]?.delta
            if (delta === undefined) return
            if (typeof delta.content === 'string') message.content += delta.content
            if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
            if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
              for (const call of delta.tool_calls) tracker.absorb(call)
            }
          }
          const parser = createSseParser(consume)
          parser.push(trimmed)
          parser.flush()
          if (message.content === '') delete message.content
          /* Upstream relays emit tool_calls: [] on every frame; never leak an empty array.
             The tracker also keeps parallel calls apart when the relay stamps every one of them
             with index:0 (see tool-calls.mjs) — without it two calls arrive glued into one. */
          const calls = tracker.slots.filter((slot) => slot.name !== '' || slot.arguments !== '')
          if (calls.length > 0) {
            message.tool_calls = calls.map((slot) => ({
              id: slot.id === '' ? 'call_' + randomUUID().replace(/-/g, '').slice(0, 24) : slot.id,
              type: 'function',
              function: { name: slot.name, arguments: slot.arguments },
            }))
          }
          /* Reasoning-only channels keep the whole answer in reasoning_content. */
          if (reasoning !== '') message.reasoning_content = reasoning
          finish(true, { choices: [{ index: 0, message, finish_reason: 'stop' }], usage })
        })
      })
      request = req
      req.once('finish', () => { requestSent = true })
      answerTimer = setTimeout(() => {
        if (settled || sawByte) return
        const seconds = Math.round(NONSTREAM_TIMEOUT_MS / 1000)
        const failure = new Error('the channel for ' + (onceModel === '' ? 'this request' : onceModel) + ' sent nothing in '
          + seconds + 's, which means the channel is dead rather than slow; use another model or raise XIOM_GATEWAY_NONSTREAM_MS')
        failure.xiomStatus = 504
        failure.xiomType = 'upstream_slow'
        failure.requestSent = requestSent
        finish(false, failure)
        try { request?.destroy(failure) } catch { /* already gone */ }
        try { upstreamAnswer?.destroy() } catch { /* already gone */ }
      }, NONSTREAM_TIMEOUT_MS)
      req.setTimeout(TOTAL_TIMEOUT_MS, () => {
        if (settled) return
        const failure = new Error('upstream idle for ' + Math.round(TOTAL_TIMEOUT_MS / 1000) + 's')
        failure.xiomStatus = 504
        failure.xiomType = 'upstream_timeout'
        failure.requestSent = requestSent
        finish(false, failure)
        req.destroy(failure)
      })
      req.on('error', (error) => {
        const message = String(error?.message ?? error)
        error.requestSent = requestSent
        if (message !== '' && error?.code !== undefined) state.error = message
        if (!Number.isInteger(error?.xiomStatus) && !Number.isInteger(error?.upstreamStatus)
          && !/client disconnected|timeout|timed out|idle/i.test(message)) {
          error.xiomStatus = 502
          error.xiomType = 'upstream_error'
        }
        finish(false, error)
      })
      req.end(payload)
    })
  }

  /** Direct chat paths share the same bounded retry decision as alias attempts. */
  async function chatOnce(rawBody, clientRes) {
    const trace = clientRes === undefined ? null : traceOf(clientRes)
    const attempts = []
    if (trace !== null) trace.attempts = attempts
    for (let index = 0; index < 2; index += 1) {
      const started = Date.now()
      try {
        const result = await chatOnceAttempt(rawBody, clientRes)
        if (trace !== null) {
          trace.error = ''
          trace.outcomeUnknown = false
          if (attempts.length > 0) trace.fallbackReason = 'transient_' + attempts[attempts.length - 1].errorClass
          attempts.push({ model: String(rawBody?.model ?? ''), channel: trace.channel ?? '', status: 200, ok: true, ms: Date.now() - started, errorClass: '' })
        }
        return result
      } catch (error) {
        const decision = classifyUpstreamFailure({
          status: error?.upstreamStatus,
          code: error?.code,
          message: error?.message ?? error,
          retryAfter: error?.retryAfterMs,
          responseReceived: error?.responseReceived === true,
          requestSent: error?.requestSent === true,
          clientCancelled: /client disconnected/i.test(String(error?.message ?? error)),
        })
        attempts.push({ model: String(rawBody?.model ?? ''), channel: trace?.channel ?? '', status: Number(error?.upstreamStatus ?? error?.xiomStatus ?? 0), ok: false,
          ms: Date.now() - started, errorClass: decision.class, retryable: decision.retryable,
          outcomeUnknown: decision.outcomeUnknown, retryAfterMs: decision.retryAfterMs })
        if (trace !== null) {
          trace.errorClass = decision.class
          trace.outcomeUnknown = decision.outcomeUnknown
        }
        const delay = decision.retryable && index === 0 ? retryDelayMs({ attempt: index, retryAfter: decision.retryAfterMs }) : null
        if (delay === null) {
          if (decision.retryAfterMs !== null && decision.retryAfterMs !== undefined && clientRes && !clientRes.headersSent) {
            clientRes.setHeader('retry-after', String(Math.ceil(decision.retryAfterMs / 1000)))
          }
          throw error
        }
        if (clientRes?.destroyed || clientRes?.writableEnded) throw error
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
    throw new Error('upstream retry budget exhausted')
  }
  /** Open a streaming chat/completions call and hand back parsed SSE deltas. */
  function chatStreamAttempt(rawBody, onEvent, onDone, onError, clientRes) {
    const body = flattenToolHistory(rawBody)
    const trace = clientRes === undefined ? null : traceOf(clientRes)
    const streamStarted = Date.now()
    const streamModel = typeof body?.model === 'string' ? body.model : ''
    /* Streaming traffic used to teach the health table nothing: only the one-shot path marked a
       model good or bad, so a channel that hung on every streamed call stayed "unknown" for ever. */
    let streamSettled = false
    let finished = false
    let clientGone = false
    let requestSent = false
    let firstByteSeen = false
    let firstByteTimer = null
    let upstreamAnswer = null
    const clearFirstByte = () => { if (firstByteTimer !== null) { clearTimeout(firstByteTimer); firstByteTimer = null } }
    const streamOk = () => {
      if (streamSettled) return
      streamSettled = true
      if (trace !== null && trace.error !== '') return
      markModelOk(streamModel, trace === null ? undefined : (trace.ttfbMs ?? undefined))
    }
    const finishOk = () => {
      if (finished) return
      finished = true
      clearFirstByte()
      if (clientRes) clientRes.off('close', onClientClose)
      streamOk()
      if (streamModel !== '' && options.catalog !== undefined) {
        const profile = requestProfileOf(body)
        options.catalog.learn?.({ model: streamModel, capabilities: {
          streaming: true,
          ...(profile.hasImageInput ? { vision: true } : {}),
          ...(profile.needsJsonSchema ? { jsonSchema: true } : {}),
        }, protocol: 'openai.chat.completions',
        endpoint: streamRoute.alias || (streamModel.includes(':') ? streamModel.slice(0, streamModel.indexOf(':')) : '') })
      }
      onDone()
    }
    const finishFail = (error, status = undefined) => {
      if (finished) return
      finished = true
      clearFirstByte()
      if (clientRes) clientRes.off('close', onClientClose)
      const message = String(error?.message ?? error)
      const callerLeft = clientGone || /client disconnected/.test(message)
      if (trace !== null && trace.error === '' && !callerLeft) trace.error = message
      /* A caller who hangs up is not a sick channel. */
      if (!callerLeft && !streamSettled) {
        streamSettled = true
        const code = Number.isInteger(status) ? status
          : (Number.isInteger(error?.xiomStatus) ? error.xiomStatus : (/timeout|idle|no first byte/i.test(message) ? 504 : undefined))
        markModelFail(streamModel, message, false, code)
      }
      onError(error)
    }
    if (trace !== null) {
      trace.stream = true
      if (typeof body?.model === 'string' && body.model !== '') {
        trace.model = body.model
        trace.channel = body.model.includes(':') ? body.model.slice(0, body.model.indexOf(':')) : ''
      }
    }
    const streamRoute = routeFor(streamModel)
    if (trace !== null && streamRoute.alias !== '') trace.channel = streamRoute.alias
    const url = new URL(streamRoute.base + '/v1/chat/completions')
    const payload = Buffer.from(JSON.stringify({ ...body, ...(streamRoute.alias !== '' && streamRoute.model !== streamModel ? { model: streamRoute.model } : {}), stream: true }))
    const headers = { 'content-type': 'application/json', 'content-length': payload.length, accept: 'text/event-stream' }
    if (streamRoute.key !== '') headers.authorization = 'Bearer ' + streamRoute.key
    const onClientClose = () => {
        if (clientRes.writableEnded) return
        clientGone = true
        state.stats.aborted += 1
        if (trace !== null) trace.aborted = true
        try { req.destroy(new Error('client disconnected')) } catch { /* already gone */ }
        try { upstreamAnswer?.destroy() } catch { /* already gone */ }
    }
    if (clientRes) clientRes.on('close', onClientClose)
    const req = httpRequest({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers }, (up) => {
      upstreamAnswer = up
      up.on('error', (error) => finishFail(error))
      up.on('aborted', () => {
        const error = new Error('upstream aborted the answer')
        error.xiomStatus = 502
        finishFail(error, 502)
      })
      if ((up.statusCode ?? 500) >= 400) {
        const chunks = []
        up.on('data', (c) => chunks.push(c))
        up.on('end', () => {
          const detail = Buffer.concat(chunks).toString('utf8')
          const rawReason = upstreamErrorText(detail)
          const reason = readableUpstream(rawReason, streamModel)
          if (trace !== null) trace.error = reason
          const failure = new Error((reason === rawReason ? detail.slice(0, 400) : reason).slice(0, 600))
          failure.upstreamStatus = up.statusCode ?? 500
          failure.responseReceived = true
          failure.retryAfterMs = retryAfterMs(up.headers?.['retry-after'])
          finishFail(failure, up.statusCode ?? 500)
        })
        return
      }
      up.setEncoding('utf8')
      const handleData = (data) => {
        if (data === '[DONE]') { finishOk(); return }
        let event = null
        try { event = JSON.parse(data) } catch { /* keep-alive or partial frame */ }
        if (event === null) return
        if (trace !== null && event.usage !== undefined && event.usage !== null) {
          trace.inputTokens = Math.max(trace.inputTokens, Math.round(Number(event.usage.prompt_tokens ?? 0)) || 0)
          trace.outputTokens = Math.max(trace.outputTokens, Math.round(Number(event.usage.completion_tokens ?? 0)) || 0)
          trace.cachedTokens = Math.max(trace.cachedTokens, Math.round(Number(event.usage.prompt_tokens_details?.cached_tokens ?? event.usage.prompt_cache_hit_tokens ?? 0)) || 0)
          trace.reasoningTokens = Math.max(trace.reasoningTokens, Math.round(Number(event.usage.completion_tokens_details?.reasoning_tokens ?? 0)) || 0)
        }
        try { onEvent(event) } catch { /* a handler that throws must not kill the stream */ }
      }
      const parser = createSseParser(handleData)
      up.on('data', (chunk) => {
        if (finished) return
        if (!firstByteSeen) {
          firstByteSeen = true
          clearFirstByte()
          if (trace !== null && trace.ttfbMs === null) trace.ttfbMs = Date.now() - streamStarted
        }
        parser.push(chunk)
        if (parser.overflowed) {
          finishFail(new Error('the upstream stream sent more than ' + Math.round(MAX_SSE_BUFFER / 1048576)
            + ' MiB without an event boundary; the channel is not speaking event-stream'), 502)
          try { up.destroy() } catch { /* already gone */ }
        }
      })
      /* 流结束时没有收尾空行的最后一帧也要消费，否则截断的末条 delta 被静默丢弃。 */
      up.on('end', () => { if (finished) return; parser.flush(); finishOk() })
    })
    req.once('finish', () => { requestSent = true })
    firstByteTimer = setTimeout(() => {
      if (firstByteSeen || finished) return
      const seconds = Math.round(FIRST_BYTE_TIMEOUT_MS / 1000)
      const error = new Error('the channel for ' + (streamModel === '' ? 'this request' : streamModel) + ' did not start answering within ' + seconds + 's')
      error.xiomStatus = 504
      error.requestSent = requestSent
      finishFail(error, 504)
      try { req.destroy(error) } catch { /* already gone */ }
      try { upstreamAnswer?.destroy() } catch { /* already gone */ }
    }, FIRST_BYTE_TIMEOUT_MS)
    req.setTimeout(STREAM_IDLE_TIMEOUT_MS, () => {
      if (finished) return
      const error = new Error('upstream idle for ' + Math.round(STREAM_IDLE_TIMEOUT_MS / 1000) + 's')
      error.xiomStatus = 504
      error.requestSent = requestSent
      finishFail(error, 504)
      req.destroy(error)
    })
    req.on('error', (error) => {
      error.requestSent = requestSent
      finishFail(error, /timeout|idle/i.test(String(error?.message ?? error)) ? 504 : undefined)
    })
    req.end(payload)
  }

  /** Direct streaming retries only a received transient HTTP error before the first event. */
  function chatStream(rawBody, onEvent, onDone, onError, clientRes) {
    const trace = clientRes === undefined ? null : traceOf(clientRes)
    const attempts = []
    if (trace !== null) trace.attempts = attempts
    let index = 0
    let committed = false
    const run = () => {
      const started = Date.now()
      index += 1
      chatStreamAttempt(rawBody, (event) => { committed = true; onEvent(event) }, () => {
        if (trace !== null) {
          attempts.push({ model: String(rawBody?.model ?? ''), channel: trace.channel ?? '', status: 200, ok: true, ms: Date.now() - started, errorClass: '' })
          trace.error = ''
          trace.outcomeUnknown = false
        }
        onDone()
      }, (error) => {
        const decision = classifyUpstreamFailure({
          status: error?.upstreamStatus,
          code: error?.code,
          message: error?.message ?? error,
          retryAfter: error?.retryAfterMs,
          responseReceived: error?.responseReceived === true,
          requestSent: error?.requestSent === true,
          committed,
          clientCancelled: /client disconnected/i.test(String(error?.message ?? error)),
        })
        attempts.push({ model: String(rawBody?.model ?? ''), channel: trace?.channel ?? '', status: Number(error?.upstreamStatus ?? error?.xiomStatus ?? 0), ok: false,
          ms: Date.now() - started, errorClass: decision.class, retryable: decision.retryable,
          outcomeUnknown: decision.outcomeUnknown, retryAfterMs: decision.retryAfterMs })
        if (trace !== null) { trace.errorClass = decision.class; trace.outcomeUnknown = decision.outcomeUnknown }
        const delay = decision.retryable && index < 2 ? retryDelayMs({ attempt: index - 1, retryAfter: decision.retryAfterMs }) : null
        if (delay !== null && !committed && !clientRes?.destroyed && !clientRes?.writableEnded) {
          setTimeout(run, delay)
          return
        }
        if (decision.retryAfterMs !== null && decision.retryAfterMs !== undefined && clientRes && !clientRes.headersSent) {
          clientRes.setHeader('retry-after', String(Math.ceil(decision.retryAfterMs / 1000)))
        }
        onError(error)
      }, clientRes)
    }
    run()
  }

  // ---- Responses ⇄ chat conversions -------------------------------------------------

  function contentToChat(content) {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content.map((part) => {
      if (typeof part === 'string') return { type: 'text', text: part }
      if (part?.type === 'input_image' || part?.type === 'image_url') {
        const url = part.image_url?.url ?? part.image_url ?? part.url
        return url ? { type: 'image_url', image_url: { url } } : undefined
      }
      const text = part?.text ?? part?.content
      return typeof text === 'string' ? { type: 'text', text } : undefined
    }).filter(Boolean)
  }

  function toolsToChat(tools) {
    if (!Array.isArray(tools)) return undefined
    const out = tools.filter((t) => t?.type === 'function' && typeof t.name === 'string').map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description ?? '', parameters: t.parameters ?? { type: 'object', properties: {} } },
    }))
    return out.length === 0 ? undefined : out
  }

  function requestToChat(body) {
    const messages = []
    if (typeof body.instructions === 'string' && body.instructions !== '') messages.push({ role: 'system', content: body.instructions })
    const input = body.input
    if (typeof input === 'string') messages.push({ role: 'user', content: input })
    else if (Array.isArray(input)) {
      for (const item of input) {
        if (typeof item === 'string') { messages.push({ role: 'user', content: item }); continue }
        const role = item?.role ?? (item?.type === 'message' ? 'user' : undefined)
        if (role === undefined) {
          if (item?.type === 'function_call_output') {
            const output = item.output
            const content = output === undefined || output === null
              ? '' : typeof output === 'string' ? output : JSON.stringify(output)
            messages.push({ role: 'tool', tool_call_id: item.call_id, content })
          }
          if (item?.type === 'function_call') {
            // A follow-up round: replay the assistant's earlier tool call so the model sees its own
            // request next to the tool result.
            const call = { id: item.call_id ?? item.id ?? ('call_' + randomUUID().replace(/-/g, '').slice(0, 24)), type: 'function', function: { name: item.name ?? '', arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) } }
            const previous = messages[messages.length - 1]
            if (previous?.role === 'assistant' && Array.isArray(previous.tool_calls)) previous.tool_calls.push(call)
            else messages.push({ role: 'assistant', content: '', tool_calls: [call] })
          }
          continue
        }
        messages.push({ role, content: contentToChat(item.content) })
      }
    }
    const chat = { model: body.model, messages }
    if (typeof body.max_output_tokens === 'number') chat.max_tokens = body.max_output_tokens
    if (typeof body.temperature === 'number') chat.temperature = body.temperature
    if (typeof body.top_p === 'number') chat.top_p = body.top_p
    const tools = toolsToChat(body.tools)
    /* xdpoolDualTools: same rewrite for the Responses wire. */
    if (tools !== undefined) chat.tools = tools.map(dualTool)
    if (typeof body.tool_choice === 'string') chat.tool_choice = body.tool_choice
    else if (body.tool_choice?.type === 'function' && typeof body.tool_choice.name === 'string') {
      chat.tool_choice = { type: 'function', function: { name: body.tool_choice.name } }
    }
    if (body.parallel_tool_calls === false) chat.parallel_tool_calls = false
    if (typeof body.user === 'string') chat.user = body.user
    /* Reasoning effort: the Responses wire says reasoning:{effort}, chat says reasoning_effort. */
    const effort = reasoningEffortOf(body)
    if (effort !== undefined) chat.reasoning_effort = effort
    return chat
  }

  function usageToResponses(usage) {
    if (usage == null) return undefined
    const input = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0)
    const output = Number(usage.completion_tokens ?? usage.output_tokens ?? 0)
    return { input_tokens: input, output_tokens: output, total_tokens: Number(usage.total_tokens ?? input + output),
      input_tokens_details: { cached_tokens: Number(usage.prompt_tokens_details?.cached_tokens ?? 0) },
      output_tokens_details: { reasoning_tokens: Number(usage.completion_tokens_details?.reasoning_tokens ?? 0) } }
  }

  /* ---- reasoning effort --------------------------------------------------------- */
  /* Three wires name the same knob differently: Responses says reasoning:{effort}, Anthropic says
     thinking:{budget_tokens}, and the pool (chat) says reasoning_effort. Translate in one place.
     'none'/'off' means "do not think", which is the channel default, so the field is left out. */
  function reasoningEffortOf(body) {
    const raw = body?.reasoning
    const said = typeof raw === 'string' ? raw : typeof raw?.effort === 'string' ? raw.effort : undefined
    if (typeof said !== 'string') return undefined
    const effort = said.trim().toLowerCase()
    if (effort === '' || effort === 'none' || effort === 'off') return undefined
    return effort
  }
  /* Anthropic budget tokens to the nearest effort rung (Claude Code asks for 4096-31999). */
  function anthropicThinkingEffort(thinking) {
    if (thinking == null || thinking.type !== 'enabled') return undefined
    const budget = Number(thinking.budget_tokens ?? 0)
    if (!Number.isFinite(budget) || budget <= 0) return 'medium'
    if (budget <= 2048) return 'low'
    if (budget <= 10240) return 'medium'
    if (budget <= 32768) return 'high'
    return 'max'
  }

  function completedResponse(completion, body, id, selectedModel = null) {
    const choice = completion?.choices?.[0]
    const message = choice?.message ?? {}
    const output = []
    let text = typeof message.content === 'string' ? message.content : Array.isArray(message.content) ? message.content.map((p) => p?.text ?? '').join('') : ''
    const hasCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0
    /* Reasoning-only channels leave content empty but put the answer in reasoning_content. */
    if (text === '' && !hasCalls && typeof message.reasoning_content === 'string') text = message.reasoning_content
    if (text !== '' || !hasCalls) {
      output.push({ id: 'msg_' + id.slice(5), type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }] })
    }
    for (const call of message.tool_calls ?? []) {
      output.push({ id: 'fc_' + randomUUID().replace(/-/g, '').slice(0, 24), type: 'function_call', status: 'completed',
        call_id: call.id ?? ('call_' + randomUUID().replace(/-/g, '').slice(0, 24)),
        name: call.function?.name ?? '', arguments: call.function?.arguments ?? '' })
    }
    const asked = reasoningEffortOf(body)
    return { id, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed', model: selectedModel ?? body.model,
      output, output_text: text, parallel_tool_calls: body.parallel_tool_calls !== false,
      tool_choice: body.tool_choice ?? 'auto', tools: body.tools ?? [],
      reasoning: asked === undefined ? null : { effort: asked, summary: null },
      usage: usageToResponses(completion?.usage) }
  }

  async function handleResponses(req, res, body, identity = null) {
    const input = body?.input ?? body?.messages
    if (input === undefined || input === null || (Array.isArray(input) && input.length === 0) || (typeof input === 'string' && input.trim() === '')) {
      state.stats.failed += 1
      return openaiError(res, 400, 'body.input is required — send a string or an array of input items', 'invalid_request_error')
    }
    const previousId = typeof body.previous_response_id === 'string' ? body.previous_response_id.trim() : ''
    let priorItems = []
    if (previousId !== '') {
      const known = storeGet(previousId)
      if (known === null) {
        state.stats.failed += 1
        return openaiError(res, 400, 'previous_response_id ' + previousId + ' is unknown on this router (the store lives in memory and is cleared when XIOM restarts)', 'invalid_request_error')
      }
      priorItems = known.items
    }
    const items = [...priorItems, ...inputItemsOf(input)]
    /* xdpoolResponseChain: the stored chain is replayed as ordinary chat history. */
    const chat = requestToChat({ ...body, input: items })
    const id = 'resp_' + randomUUID().replace(/-/g, '').slice(0, 32)
    const aliasName = resolveIntentAlias(typeof body.model === 'string' ? body.model : '')
    if (typeof body.model === 'string' && body.model.startsWith('xiom/') && aliasName === null) {
      state.stats.failed += 1
      return openaiError(res, 404, 'unknown intent alias ' + body.model + '; use xiom/auto, xiom/coding, xiom/fast, xiom/cheap, xiom/subscription or xiom/free', 'model_not_found')
    }
    if (body.stream !== true) {
      if (aliasName !== null) {
        const outcome = await executeAlias({ res, body: { ...chat, stream: false }, alias: aliasName, identity,
          session: { user: body.user ?? '', previousResponseId: previousId }, sink: { mode: 'collect' } })
        if (!outcome.ok) {
          if (ALIAS_ERROR_META[outcome.error.code]) return aliasError(res, 'openai', outcome.error.code, outcome.error.message)
          return openaiError(res, outcome.error.status, outcome.error.message, outcome.error.code, outcome.error.code)
        }
        setAliasHeaders(res, outcome.candidate)
        const result = completedResponse(outcome.completion, body, id, outcome.candidate.id)
        result.store = body.store !== false
        result.previous_response_id = previousId === '' ? null : previousId
        storeRemember(body, items, result)
        rememberResponseSticky(id, outcome.candidate.id)
        return json(res, 200, result)
      }
      const completion = await chatOnce(chat, res)
      const result = completedResponse(completion, body, id)
      result.store = body.store !== false
      result.previous_response_id = previousId === '' ? null : previousId
      storeRemember(body, items, result)
      return json(res, 200, result)
    }
    /* 别名流式: 首块提交前不发响应头/shell, 失败可切换候选 (012/019). */
    let streamStarted = false
    let selectedCandidate = null
    const startStream = (candidate = null) => {
      if (streamStarted) return
      streamStarted = true
      selectedCandidate = candidate
      if (candidate) { shell.model = candidate.id; setAliasHeaders(res, candidate) }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' })
      send('response.created', { response: shell })
      send('response.in_progress', { response: shell })
    }
    let sequence = 0
    const send = (type, payload) => {
      if (res.destroyed || res.writableEnded) return
      res.write('event: ' + type + '\n' + 'data: ' + JSON.stringify({ type, sequence_number: sequence++, ...payload }) + '\n\n')
    }
    const shell = { id, object: 'response', created_at: Math.floor(Date.now() / 1000), model: body.model, output: [], status: 'in_progress',
      store: body.store !== false, previous_response_id: previousId === '' ? null : previousId,
      reasoning: reasoningEffortOf(body) === undefined ? null : { effort: reasoningEffortOf(body), summary: null } }
    let outputIndex = 0
    let usage
    let text = ''
    let reasoning = ''
    let messageItem = null
    const calls = createToolCallTracker()
    const collected = []

    const openMessage = () => {
      if (messageItem !== null) return messageItem
      messageItem = { id: 'msg_' + randomUUID().replace(/-/g, '').slice(0, 24), outputIndex: outputIndex++ }
      send('response.output_item.added', { output_index: messageItem.outputIndex, item: { id: messageItem.id, type: 'message', role: 'assistant', status: 'in_progress', content: [] } })
      send('response.content_part.added', { item_id: messageItem.id, output_index: messageItem.outputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
      return messageItem
    }
    const closeMessage = () => {
      const target = openMessage()
      send('response.output_text.done', { item_id: target.id, output_index: target.outputIndex, content_index: 0, text })
      send('response.content_part.done', { item_id: target.id, output_index: target.outputIndex, content_index: 0, part: { type: 'output_text', text, annotations: [] } })
      const item = { id: target.id, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
      send('response.output_item.done', { output_index: target.outputIndex, item })
      collected.push({ index: target.outputIndex, item })
    }
    /* 槽位由 tool-calls.mjs 认定：中转站可能给每个并行调用都盖 index:0，只有 id 分得开。 */
    const openItem = (slot) => {
      if (slot.outputIndex === undefined) slot.outputIndex = outputIndex++
      if (slot.itemId === undefined) slot.itemId = 'fc_' + randomUUID().replace(/-/g, '').slice(0, 24)
      if (slot.started === true) return
      slot.started = true
      send('response.output_item.added', { output_index: slot.outputIndex, item: { id: slot.itemId, type: 'function_call', status: 'in_progress', call_id: slot.id, name: slot.name, arguments: '' } })
    }

    const onStreamEvent = (event) => {
        if (event?.usage) usage = event.usage
        const delta = event?.choices?.[0]?.delta
        if (delta === undefined) return
        if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
        const piece = typeof delta.content === 'string' ? delta.content : ''
        if (piece !== '') {
          const target = openMessage()
          text += piece
          send('response.output_text.delta', { item_id: target.id, output_index: target.outputIndex, content_index: 0, delta: piece })
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const incoming of delta.tool_calls) {
            const { slot, fresh } = calls.absorb(incoming)
            if (slot.started !== true && slot.name === '' && fresh === '') continue
            openItem(slot)
            if (fresh !== '') send('response.function_call_arguments.delta', { item_id: slot.itemId, output_index: slot.outputIndex, delta: fresh })
          }
        }
    }
    const finishStream = () => {
        // A response must always carry at least one output item, even when the model spent its
        // whole budget on reasoning and never produced text or a tool call.
        if (messageItem !== null) closeMessage()
        else if (calls.slots.length === 0) {
          /* Same fallback as the block above: a reasoning-only answer is still an answer. */
          if (reasoning !== '') {
            const target = openMessage()
            text = reasoning
            send('response.output_text.delta', { item_id: target.id, output_index: target.outputIndex, content_index: 0, delta: reasoning })
          }
          closeMessage()
        }
        for (const slot of calls.slots) {
          /* 一帧名字都没带过的槽位不是调用：不发半边 item。 */
          if (slot.started !== true) continue
          send('response.function_call_arguments.done', { item_id: slot.itemId, output_index: slot.outputIndex, arguments: slot.arguments })
          const item = { id: slot.itemId, type: 'function_call', status: 'completed',
            call_id: slot.id === '' ? 'call_' + randomUUID().replace(/-/g, '').slice(0, 24) : slot.id,
            name: slot.name, arguments: slot.arguments }
          send('response.output_item.done', { output_index: slot.outputIndex, item })
          collected.push({ index: slot.outputIndex, item })
        }
        const output = collected.sort((left, right) => left.index - right.index).map((entry) => entry.item)
        const completed = { ...shell, status: 'completed', output, output_text: text, usage: usageToResponses(usage) }
        send('response.completed', { response: completed })
        storeRemember(body, items, completed)
        if (selectedCandidate) rememberResponseSticky(id, selectedCandidate.id)
        res.end()
    }
    const failStream = (error) => {
        send('response.failed', { response: { ...shell, status: 'failed', error: { code: 'upstream_error', message: String(error?.message ?? error), requestId: requestIdOf(res) } } })
        res.end()
    }
    if (aliasName !== null) {
      const outcome = await executeAlias({ res, body: { ...chat, stream: true }, alias: aliasName, identity,
        session: { user: body.user ?? '', previousResponseId: previousId },
        sink: { mode: 'collect', onCommit: (candidate) => startStream(candidate), onEvent: onStreamEvent } })
      if (!outcome.ok) {
        if (!streamStarted) {
          if (ALIAS_ERROR_META[outcome.error.code]) return aliasError(res, 'openai', outcome.error.code, outcome.error.message)
          return openaiError(res, outcome.error.status, outcome.error.message, outcome.error.code, outcome.error.code)
        }
        return failStream(new Error(outcome.error.message))
      }
      if (!streamStarted) startStream(outcome.candidate)
      if (outcome.interrupted) return failStream(new Error(outcome.message || 'stream interrupted'))
      return finishStream()
    }
    startStream()
    await new Promise((resolve) => {
      chatStream(chat, onStreamEvent, () => { finishStream(); resolve() }, (error) => { failStream(error); resolve() }, res)
    })
  }

  // ---- Anthropic Messages ⇄ chat conversions ----------------------------------------

  /* Anthropic Messages live in gateway-anthropic.mjs — same reason the store and the proxy core
     stayed here: the protocol translation is the part that changes independently. */
  const { handleMessages } = createAnthropicTranslator({
    anthropicError, json, chatOnce, chatStream, dualTool, mergeFragment, anthropicThinkingEffort, state,
    executeAlias, resolveIntentAlias, aliasError, setAliasHeaders,
  })

  /* count_tokens is advisory in the SDKs, but returning an estimate beats a 404. */
  function estimateTokens(body) {
    const text = JSON.stringify({ system: body?.system ?? '', messages: body?.messages ?? [], tools: body?.tools ?? [] })
    return Math.max(1, Math.ceil(text.length / 4))
  }
  /* Advisory until the host knows the real window (context.json). When it does, refuse what cannot
     fit and trim what only nearly fits — locally, in a sentence, instead of paying for the whole
     prompt and then reading a bare 400 back from whichever channel happened to pick the request. */
  const windowFor = (model) => {
    try {
      const n = Number(options.contextWindow?.(model) ?? 0)
      return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
    } catch { return 0 }
  }
  const contextFit = (body, model, maxField, inputTokens) => {
    const window = windowFor(model)
    if (window <= 0 || model === '') return null
    const input = Number.isFinite(inputTokens) && inputTokens > 0 ? Math.trunc(inputTokens) : estimateTokens(body)
    if (input >= window) {
      return { problem: 'the request is about ' + input + ' tokens, which does not fit the ' + window + '-token context window of “' + model + '”. Shorten the prompt, then retry.' }
    }
    const asked = Number(body?.[maxField] ?? 0)
    if (Number.isFinite(asked) && asked > 0 && input + asked > window) {
      const room = Math.max(256, window - input)
      return { clamp: room, note: 'input ' + input + ' tokens + ' + maxField + ' ' + asked + ' exceeds the ' + window + '-token window of “' + model + '”; ' + maxField + ' lowered to ' + room }
    }
    return null
  }
  /**
   * /v1/models, annotated with what this gateway has actually observed.
   *
   * The pool lists every model every channel knows about — including models whose channel is
   * logged out and models the account lost access to — so the raw list is a poor menu. Each
   * entry gains a xiom block (ok / failing / cooling / unknown) and ?healthy=1 drops the ones
   * that are parked, which is what a client that wants to run unattended should ask for.
   */
  /* ---- intent aliases (XIOM-P0-011/015/016/018/019/020/021) ------------------
   * model=xiom/* never reaches routeFor/upstreams.resolve: it is intercepted
   * here, planned over enumerated candidates (hard filter -> downgrade floor
   * -> soft score), then executed as a bounded attempt loop. Explicit model
   * names keep the legacy proxy() path untouched (024). Guardrails are
   * evaluated before any upstream call, so a paid channel that must not be
   * called is never called (020/021, negative-asserted in tests). */
  const candidateCache = createCandidateCache({ ttlMs: Number(options.candidateCacheMs ?? 30000) })
  const routingDoc = () => {
    const src = typeof options.routingConfig === 'function' ? options.routingConfig() : options.routingConfig
    if (src && typeof src.get === 'function') return src.get()
    return src ?? null
  }
  const guardrailsFor = (alias, keyId) => {
    const src = typeof options.routingConfig === 'function' ? options.routingConfig() : options.routingConfig
    if (src && typeof src.effectiveGuardrails === 'function') return src.effectiveGuardrails({ alias, keyId })
    return effectiveGuardrails(routingDoc() ?? {}, { alias, keyId })
  }
  const channelMetaFor = (channel) => {
    const src = typeof options.routingConfig === 'function' ? options.routingConfig() : options.routingConfig
    if (src && typeof src.channelMetaOf === 'function') return src.channelMetaOf(channel)
    return normalizeChannelMeta(routingDoc()?.channelMeta?.[channel])
  }

  async function enumerateCandidates() {
    if (typeof options.routingCandidates === 'function') {
      const injected = await options.routingCandidates()
      return Array.isArray(injected) ? injected : []
    }
    return candidateCache.get('candidates', async () => {
      const ids = await listModels()
      const dead = options.deadProviders?.() ?? new Set()
      return ids.filter((id) => !isIntentAlias(id)).map((id) => {
        const directAlias = id.includes('/') && !id.includes(':') ? id.slice(0, id.indexOf('/')) : ''
        const channel = channelOf(id) || directAlias
        const meta = options.catalog?.get(id) ?? null
        const cm = channelMetaFor(channel)
        const h = modelHealth.get(id)
        const samples = Number(meta?.okCount || 0) + Number(meta?.failCount || 0)
        return {
          id, channel,
          hidden: meta?.hidden === true,
          favorite: meta?.favorite === true,
          coolingUntil: Math.max(coolingLeft(id) > 0 ? Date.now() + coolingLeft(id) : 0, Number(meta?.coolingUntil || 0)),
          channelCoolingUntil: channelLeft(channel) > 0 ? Date.now() + channelLeft(channel) : 0,
          healthState: dead.has(channel) ? 'dead' : (h === undefined ? 'unknown' : (h.fails > 0 ? 'failing' : 'ok')),
          riskTag: cm.riskTag, allowAutoOverride: cm.allowAutoOverride,
          /* 038/039: 真实成功 (catalog lastOkAt) 与分级验证共同刷新 lastVerifiedAt. */
          lastVerifiedAt: Math.max(Number(cm.lastVerifiedAt || 0), Number(meta?.lastOkAt || 0)) || null,
          verifyMethod: cm.verifyMethod ?? [],
          qualityTier: cm.qualityTier,
          supportsTools: meta?.supportsTools ?? null,
          supportsVision: options.catalog?.capability?.(id, 'vision', {
            protocol: 'openai.chat.completions', endpoint: channel,
          })?.value === true,
          supportsJsonSchema: options.catalog?.capability?.(id, 'jsonSchema', {
            protocol: 'openai.chat.completions', endpoint: channel,
          })?.value === true,
          capabilityEvidence: meta?.capabilityEvidence ?? {},
          ttfbMs: h?.ttfb ?? meta?.ttfbMs ?? null,
          okCount: meta?.okCount ?? 0, failCount: meta?.failCount ?? 0,
          lastOkAt: Number(meta?.lastOkAt ?? 0),
          successRate: samples > 0 ? Number(meta?.okCount || 0) / samples : null,
          contextWindow: windowFor(id) || null,
        }
      })
    })
  }

  /* The built-in table is 12 entries and never changes; rebuilding it (with a full
     normalize+Map pass) on every request was pure waste. Keyed by the user-prices array so
     an edited routing.json still gets a fresh table. */
  const EMPTY_PRICES = []
  const priceTables = new WeakMap()
  const priceTableNow = () => {
    const prices = routingDoc()?.prices
    const userPrices = Array.isArray(prices) ? prices : EMPTY_PRICES
    let table = priceTables.get(userPrices)
    if (table === undefined) { table = createPriceTable({ userPrices }); priceTables.set(userPrices, table) }
    return table
  }

  function priceCandidates(candidates, body, guardrails) {
    const table = priceTableNow()
    const inputTokens = estimateTokens(body)
    return candidates.map((c) => {
      const tag = c.riskTag ?? 'terms_unverified'
      const costBasis = c.costBasis ?? (tag === 'subscription_login' ? 'subscription' : tag === 'free_tier' ? 'free' : 'paid')
      const bareModel = c.id.includes(':') ? c.id.slice(c.id.indexOf(':') + 1)
        : c.id.includes('/') ? c.id.slice(c.id.indexOf('/') + 1) : c.id
      const price = table.lookup(c.channel, bareModel) ?? table.lookup(c.channel, c.id)
      const est = estimateCost({
        price, inputTokens, maxOutputTokens: body.max_tokens ?? body.max_completion_tokens ?? null,
        costBasis, countSubscriptionAsCost: guardrails.countSubscriptionAsCost === true,
        guardrailCurrency: guardrails.currency,
      })
      return { ...c, costBasis, price, priceKnown: est.costUnknown !== true, estimatedCost: est.estimatedCost, estimatedCurrency: est.currency, priceSource: est.priceSource, priceStale: est.stale === true }
    })
  }

  /* One upstream attempt. Resolves {ok:true,...} only once the answer is
     committed (non-stream: full body; stream: first SSE frame flushed).
     Before commit, failure resolves {ok:false, retryable} and nothing has
     been written to the client — that is what makes switching legal (019). */
  function attemptChat(candidate, body, res, deadline, sink = {}) {
    return new Promise((resolve) => {
      const route = routeFor(candidate.id)
      const url = new URL(route.base + '/v1/chat/completions')
      const payload = JSON.stringify({ ...body, model: route.model })
      const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), accept: 'text/event-stream, application/json' }
      if (route.key !== '') headers.authorization = 'Bearer ' + route.key
      const streaming = body.stream === true
      const started = Date.now()
      let settled = false
      let committed = false
      let requestSent = false
      let firstByteMs = null
      const budgetMs = Math.max(1, Math.min(
        Number(options.aliasAttemptTimeoutMs ?? (streaming ? FIRST_BYTE_TIMEOUT_MS : NONSTREAM_TIMEOUT_MS)),
        deadline - Date.now()))
      let onClientClose = null
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (onClientClose !== null) res.off('close', onClientClose)
        resolve(value)
      }
      /* 044/AC-10/11: 本 attempt 的占位行已在 trace.attempts 里 (executeAlias
         预推), 响应结束前就地更新, 账本 finish 写入时 attempts 才完整。 */
      const markAttempt = (status, ok, error = '', decision = null) => {
        const rows = traceOf(res).attempts
        const row = Array.isArray(rows) ? rows[rows.length - 1] : null
        if (row && row.model === candidate.id) {
          row.status = status; row.ok = ok; row.ms = Date.now() - started
          if (error !== '') row.error = String(error).slice(0, 160)
          if (decision !== null) {
            row.errorClass = decision.class
            row.retryable = decision.retryable
            row.outcomeUnknown = decision.outcomeUnknown
            row.retryAfterMs = decision.retryAfterMs
          }
        }
      }
      const fail = (message, status = 502, retryableOverride = true, meta = {}) => {
        if (settled) return
        const decision = classifyUpstreamFailure({
          status: meta.responseReceived === true ? (meta.upstreamStatus ?? status) : null,
          code: meta.code,
          message,
          retryAfter: meta.retryAfterMs,
          responseReceived: meta.responseReceived === true,
          requestSent,
          committed,
          clientCancelled: /client disconnected/i.test(String(message)),
        })
        const retryable = retryableOverride !== false && decision.retryable
        traceOf(res).errorClass = decision.class
        traceOf(res).outcomeUnknown = decision.outcomeUnknown
        markModelFail(candidate.id, message, false, status)
        if (!committed) return finish({ ok: false, status, message, retryable, errorClass: decision.class,
          outcomeUnknown: decision.outcomeUnknown, retryAfterMs: decision.retryAfterMs, ms: Date.now() - started })
        /* After the first frame the channel is fixed: mark interrupted, end
           the client stream, never switch (019). */
        traceOf(res).streamInterrupted = true
        traceOf(res).error = String(message).slice(0, 200)
        markAttempt(status, false, message, decision)
        state.stats.failed += 1
        if (sink.collect === true) return finish({ ok: true, interrupted: true, status, message, ms: Date.now() - started })
        if (!res.destroyed && !res.writableEnded) {
          try { res.write('data: ' + JSON.stringify({ error: { message, type: 'upstream_error', code: 'upstream_error', requestId: requestIdOf(res) } }) + '\n\n') } catch { /* gone */ }
          try { res.end() } catch { /* gone */ }
        }
        finish({ ok: true, interrupted: true, status, message, ms: Date.now() - started })
      }
      const timer = setTimeout(() => {
        try { out.destroy(new Error('attempt timeout')) } catch { /* gone */ }
        if (!committed) fail('attempt to ' + candidate.id + ' timed out', 504, true)
      }, budgetMs)
      const out = httpRequest({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers }, (up) => {
        const code = up.statusCode ?? 502
        if (!streaming) {
          const chunks = []
          let received = 0
          up.on('data', (c) => {
            if (settled) return
            if (firstByteMs === null) firstByteMs = Date.now() - started
            received += c.length
            if (received > MAX_REPLY_BYTES) {
              chunks.length = 0
              fail('the upstream answer is larger than ' + Math.round(MAX_REPLY_BYTES / 1048576)
                + ' MiB; raise XIOM_GATEWAY_MAX_REPLY_MB only if the channel really answers that big', 502, true, { responseReceived: true, upstreamStatus: code })
              try { up.destroy(new Error('reply too large')) } catch { /* already gone */ }
              return
            }
            chunks.push(c)
          })
          up.on('error', (e) => fail(String(e?.message ?? e), 502, true, { responseReceived: true, upstreamStatus: code }))
          up.on('aborted', () => fail('upstream aborted the answer', 502, true, { responseReceived: true, upstreamStatus: code }))
          up.on('end', () => {
            if (settled) return
            const text = Buffer.concat(chunks).toString('utf8')
            if (code >= 400) return fail(readableUpstream(upstreamErrorText(text), candidate.id) || 'upstream answered ' + code, code, true,
              { responseReceived: true, upstreamStatus: code, retryAfterMs: retryAfterMs(up.headers?.['retry-after']) })
            committed = true
            markModelOk(candidate.id, firstByteMs)
            applyUsage(traceOf(res), usageOf(text))
            sink.onUsage?.()
            let outText = foldChatBody(text) ?? text
            let completion = null
            try {
              const parsed = JSON.parse(outText)
              completion = parsed
              parsed.model = candidate.id
              const message = parsed?.choices?.[0]?.message
              if (message && options.catalog !== undefined) {
                const calledTool = Array.isArray(message.tool_calls) && message.tool_calls.length > 0
                const thinkingOnly = typeof message.content !== 'string' && typeof message.reasoning_content === 'string'
                const profile = requestProfileOf(body)
                const capabilities = {
                  ...(profile.hasImageInput ? { vision: true } : {}),
                  ...(profile.needsJsonSchema ? { jsonSchema: true } : {}),
                }
                if (calledTool || thinkingOnly || Object.keys(capabilities).length > 0) {
                  options.catalog.learn?.({ model: candidate.id, toolCall: calledTool, reasoningOnly: thinkingOnly, capabilities,
                    protocol: 'openai.chat.completions', endpoint: candidate.channel ?? '' })
                }
              }
              outText = JSON.stringify(parsed)
            } catch { /* forward as-is */ }
            if (sink.collect === true) {
              if (completion === null) return fail('upstream answered non-JSON', 502, true, { responseReceived: true, upstreamStatus: code })
              return finish({ ok: true, status: 200, completion, ms: Date.now() - started })
            }
            setAliasHeaders(res, candidate)
            markAttempt(200, true)
            if (!res.destroyed) {
              res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(outText) })
              res.end(outText)
            }
            finish({ ok: true, status: 200, ms: Date.now() - started })
          })
          return
        }
        /* Streaming: buffer until the first complete SSE frame. */
        const fold = createSseFold()
        const decoder = new StringDecoder('utf8')
        let buffered = ''
        let tailWindow = ''
        /* 共享 SSE 解析器：多行 data: 拼接、CRLF 归一、注释行跳过；截断的最后一帧在 flush 时尝试。 */
        const parser = createSseParser((data) => {
          if (data === '[DONE]') return
          try { sink.onEvent?.(JSON.parse(data)) } catch { /* 非 JSON 帧：忽略 */ }
        })
        const emitEvents = (raw) => parser.push(raw)
        up.on('data', (chunk) => {
          if (settled) return
          if (firstByteMs === null) firstByteMs = Date.now() - started
          const raw = decoder.write(chunk)
          tailWindow = (tailWindow + raw).slice(-4096)
          if (code >= 400) {
            buffered += raw
            if (buffered.length > MAX_REPLY_BYTES) {
              try { up.destroy() } catch { /* gone */ }
              fail('upstream error body exceeded ' + Math.round(MAX_REPLY_BYTES / 1048576) + ' MiB', 502, false)
            }
            return
          }
          if (!committed) {
            buffered += raw
            if (buffered.length > MAX_SSE_BUFFER) {
              buffered = ''
              fail('the upstream stream sent more than ' + Math.round(MAX_SSE_BUFFER / 1048576)
                + ' MiB without a single SSE frame; the channel is not speaking event-stream', 502, true, { responseReceived: true, upstreamStatus: code })
              try { up.destroy(new Error('unframed stream')) } catch { /* already gone */ }
              return
            }
            if (!buffered.includes('\n\n')) return
            committed = true
            clearTimeout(timer)
            /* 首帧之后 attempt 的预算计时器已经收工：改挂读空闲期限。否则上游在这里停住，
               已提交的流既不会重试也不会结束，只能等客户端自己掐断。 */
            out.setTimeout(STREAM_IDLE_TIMEOUT_MS, () => {
              if (settled) return
              try { out.destroy(new Error('upstream idle after the first frame')) } catch { /* gone */ }
              fail('upstream idle for ' + Math.round(STREAM_IDLE_TIMEOUT_MS / 1000) + 's after the first frame', 504, true)
            })
            markModelOk(candidate.id, firstByteMs)
            traceOf(res).ttfbMs = firstByteMs
            setAliasHeaders(res, candidate)
            if (sink.collect === true) {
              sink.onCommit?.(candidate)
              emitEvents(buffered)
            } else if (!res.destroyed) {
              res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
              const folded = fold.push(buffered)
              if (folded !== '') res.write(folded)
            }
            buffered = ''
            return
          }
          if (sink.collect === true) { emitEvents(raw); return }
          const folded = fold.push(raw)
          if (folded !== '' && !res.destroyed && res.write(folded) === false) { up.pause(); res.once('drain', () => up.resume()) }
        })
        up.on('error', (e) => fail(String(e?.message ?? e), 502, true, { responseReceived: true, upstreamStatus: code }))
        up.on('aborted', () => fail('upstream aborted the answer', 502, true, { responseReceived: true, upstreamStatus: code }))
        up.on('end', () => {
          if (settled) return
          const rest = decoder.end()
          if (rest !== '') {
            if (firstByteMs === null) firstByteMs = Date.now() - started
            tailWindow = (tailWindow + rest).slice(-4096)
            if (!committed) buffered += rest
            else if (sink.collect === true) emitEvents(rest)
            else {
              const extra = fold.push(rest)
              if (extra !== '' && !res.destroyed) res.write(extra)
            }
          }
          if (code >= 400) return fail(readableUpstream(upstreamErrorText(buffered), candidate.id) || 'upstream answered ' + code, code, true,
            { responseReceived: true, upstreamStatus: code, retryAfterMs: retryAfterMs(up.headers?.['retry-after']) })
          if (committed && options.catalog !== undefined) {
            const profile = requestProfileOf(body)
            options.catalog.learn?.({ model: candidate.id, capabilities: {
              streaming: true,
              ...(profile.hasImageInput ? { vision: true } : {}),
              ...(profile.needsJsonSchema ? { jsonSchema: true } : {}),
            }, protocol: 'openai.chat.completions', endpoint: candidate.channel ?? '' })
          }
          if (!committed) {
            /* Stream ended with no frame: treat a JSON body as the answer,
               anything else as a pre-first-frame failure worth switching. */
            const text = buffered.trim()
            if (text.startsWith('{')) {
              committed = true
              markModelOk(candidate.id, firstByteMs)
              applyUsage(traceOf(res), usageOf(text))
              sink.onUsage?.()
              setAliasHeaders(res, candidate)
              markAttempt(200, true)
              if (sink.collect === true) {
                sink.onCommit?.(candidate)
                try {
                  const completion = JSON.parse(text)
                  const message = completion?.choices?.[0]?.message ?? {}
                  sink.onEvent?.({ choices: [{ delta: { content: typeof message.content === 'string' ? message.content : '', reasoning_content: message.reasoning_content, tool_calls: message.tool_calls }, finish_reason: completion?.choices?.[0]?.finish_reason ?? 'stop' }], usage: completion?.usage })
                } catch { /* handled below as ok */ }
                return finish({ ok: true, status: 200, ms: Date.now() - started })
              }
              if (!res.destroyed) {
                res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
                res.write('data: ' + text + '\n\ndata: [DONE]\n\n')
                res.end()
              }
              return finish({ ok: true, status: 200, ms: Date.now() - started })
            }
            return fail('upstream stream ended before the first frame', 502, true, { responseReceived: true, upstreamStatus: code })
          }
          if (sink.collect === true) parser.flush()
          const tail = fold.flush()
          if (tail !== '' && sink.collect !== true && !res.destroyed) res.write(tail)
          applyUsage(traceOf(res), usageOf(tailWindow))
          sink.onUsage?.()
          markAttempt(200, true)
          if (sink.collect !== true && !res.destroyed && !res.writableEnded) res.end()
          finish({ ok: true, status: 200, ms: Date.now() - started })
        })
      })
      out.once('finish', () => { requestSent = true })
      out.on('error', (e) => { if (!settled) fail(String(e?.message ?? e), 502, true, { code: e?.code }) })
      onClientClose = () => {
        if (settled || res.writableEnded) return
        try { out.destroy(new Error('client disconnected')) } catch { /* gone */ }
        finish({ ok: false, status: 499, message: 'client disconnected', retryable: false, ms: Date.now() - started })
      }
      res.once('close', onClientClose)
      out.end(payload)
    })
  }

  /* ---- 012/013/017/022/023/025 别名执行核心 --------------------------------
   * 三协议共用: 开关 -> 护栏/单日预算 -> 硬过滤 -> 粘性 -> 评分 ->
   * attempt 循环 (逐候选占 per-channel 槽). Chat 直接写响应;
   * Responses/Anthropic collect 后翻译, 流式首块提交前不发任何字节. */
  const stickyStore = new Map() /* stickyKey -> {candidateId, at} */
  const stickyByResponse = new Map() /* responseId -> candidateId */
  const dailyReservations = []
  const dailyCompleted = [] /* 无账本 costToday 时的内存累计 */
  const dayKeyOf = (at = Date.now()) => {
    const d = new Date(at)
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
  }
  const aliasSwitches = () => {
    const doc = routingDoc()
    return {
      global: doc?.features?.intentAliases !== false && doc?.aliases?.enabled !== false,
      responseHeaders: doc?.features?.responseHeaders !== false,
      doc,
    }
  }
  function setAliasHeaders(res, candidate) {
    if (res.headersSent || res.destroyed) return
    const trace = traceOf(res)
    if (trace.alias) res.setHeader('x-xiom-alias', 'xiom/' + trace.alias)
    if (!aliasSwitches().responseHeaders) return
    if (candidate?.id) res.setHeader('x-xiom-selected-model', candidate.id)
    if (candidate?.channel) res.setHeader('x-xiom-selected-channel', candidate.channel)
    res.setHeader('x-xiom-degraded', candidate?.degraded === true ? 'true' : 'false')
    res.setHeader('x-xiom-route-summary', routeSummaryHeader(trace))
  }
  const ALIAS_ERROR_META = {
    no_candidate: { status: 503, type: 'service_unavailable', anthropicType: 'api_error' },
    budget_exceeded: { status: 403, type: 'invalid_request_error', anthropicType: 'permission_error' },
    quota_unavailable: { status: 503, type: 'service_unavailable', anthropicType: 'api_error' },
    risk_excluded: { status: 503, type: 'service_unavailable', anthropicType: 'api_error' },
    all_cooling_down: { status: 503, type: 'service_unavailable', anthropicType: 'overloaded_error' },
    price_unknown: { status: 403, type: 'invalid_request_error', anthropicType: 'permission_error' },
    alias_disabled: { status: 503, type: 'service_unavailable', anthropicType: 'api_error' },
  }
  function aliasError(res, protocol, code, message) {
    const meta = ALIAS_ERROR_META[code] ?? ALIAS_ERROR_META.no_candidate
    const requestId = requestIdOf(res)
    const full = message + (requestId !== '' ? '（requestId: ' + requestId + '）' : '')
    traceOf(res).error = full.slice(0, 200)
    if (protocol === 'anthropic') return anthropicError(res, meta.status, full, meta.anthropicType, code)
    return openaiError(res, meta.status, full, meta.type, code)
  }
  function classifyNoCandidate(alias, plan, candidates, daily) {
    const reasons = [...new Set(plan.skipped.map((s) => s.reason))]
    const only = (set) => reasons.length > 0 && reasons.every((r) => set.includes(r))
    if (alias === 'subscription' || alias === 'free') {
      return { code: 'quota_unavailable', message: 'xiom/' + alias + ' 当前没有可用' + (alias === 'free' ? '免费' : '订阅') + '渠道，不会改走付费渠道。请稍后重试，或改用显式模型名。' }
    }
    const cooling = coolingSummary(candidates)
    if (cooling.allCooling || only(['cooling'])) {
      const when = cooling.earliestRecoveryAt ? '，最早约 ' + new Date(cooling.earliestRecoveryAt).toLocaleTimeString('zh-CN', { hour12: false }) + ' 恢复' : ''
      return { code: 'all_cooling_down', message: 'xiom/' + alias + ' 的候选渠道全部冷却/熔断中' + when + '。请稍后重试，或改用显式模型名。' }
    }
    if (only(['over_budget', 'paid_fallback_disabled'])) {
      const used = daily?.exhausted ? '当日已用 ' + daily.exhausted.used.toFixed(6) + ' ' + daily.exhausted.currency + '，上限 ' + daily.exhausted.cap + ' ' + daily.exhausted.currency + '。' : ''
      return { code: 'budget_exceeded', message: '已拦截：xiom/' + alias + ' 没有护栏内的候选，未产生费用。' + used + '可在设置中调整单次/单日上限或付费许可，或改用 xiom/subscription。' }
    }
    if (only(['price_unknown'])) {
      return { code: 'price_unknown', message: '已拦截：xiom/' + alias + ' 的付费候选价格未知，按 fail-closed 不调用，未产生费用。可在 routing.json 自填价格，或显式放行 unknownPricePolicy。' }
    }
    /* 退回码本身（risk_tag / hidden / cooling）对调用方毫无意义，尤其是把 503 直接甩给客户端程序
       的人。下面把每一条换成一句话，并给出一个现在就能用的显式模型名。 */
    const REASON_CN = {
      risk_tag: '渠道还没核实风险标签', hidden: '模型被隐藏', cooling: '渠道/模型正在冷却',
      unhealthy: '模型不可用', alias_pool: '类别不匹配', paid_fallback_disabled: '关闭了付费回退',
      price_unknown: '价格未知（fail-closed）', over_budget: '超出预算上限',
      context_too_small: '上下文窗口太小', tools_unverified: '工具调用能力未验证',
      vision_unverified: '视觉能力未验证', json_schema_unverified: 'JSON Schema 能力未验证',
      verification_expired: '渠道验证已过期',
    }
    const speak = (list) => list.map((r) => REASON_CN[r] ?? r).join('、')
    const example = candidates.find((c) => typeof c?.id === 'string' && c.id !== '')?.id ?? ''
    const hint = example !== '' ? '；现在就能用的是显式模型名 ' + example : ''
    if (only(['risk_tag'])) {
      const names = [...new Set(plan.skipped.map((s) => s.channel).filter(Boolean))].slice(0, 3).join('、')
      return { code: 'risk_excluded', message: 'xiom/' + alias + ' 没有可用的自动路由候选：渠道 ' + (names || '（未枚举到模型）')
        + ' 还没核实风险标签，按默认策略不进自动路由（risk_tag）。请检查「路由 → 渠道」并把它标成「订阅登录 / 官方 API」，或改用显式模型名' + (hint === '' ? '。' : '，这次可用 ' + example + '。') }
    }
    return { code: 'no_candidate', message: 'xiom/' + alias + ' 当前没有可用候选：' + (speak(reasons) || '未枚举到模型')
      + (reasons.length > 0 ? '（' + reasons.join(', ') + '）' : '') + hint
      + '。请检查渠道登录与健康状态，或在「路由」面板调整标签/护栏。' }
  }
  /* 单日预算作用域: global 数全部、perKey 数本密钥、perAlias/别名数本别名, 各自与各自上限比. */
  function dailyScopes(alias, keyId) {
    const doc = routingDoc()
    const scopes = []
    const currency = doc?.guardrails?.global?.currency ?? 'CNY'
    const push = (cap, filter) => { if (cap !== null && cap !== undefined && Number.isFinite(Number(cap))) scopes.push({ cap: Number(cap), currency, ...filter }) }
    push(doc?.guardrails?.global?.maxCostPerDay, {})
    if (keyId) push(doc?.guardrails?.perKey?.[keyId]?.maxCostPerDay, { keyId })
    push(doc?.guardrails?.perAlias?.['xiom/' + alias]?.maxCostPerDay, { alias })
    push(doc?.aliases?.['xiom/' + alias]?.maxCostPerDay, { alias })
    return scopes
  }
  function dailySpent(scope, alias, keyId) {
    const today = dayKeyOf()
    let total = 0
    if (typeof options.usage?.costToday === 'function') {
      total += Number(options.usage.costToday({ currency: scope.currency, keyId: scope.keyId ?? '', alias: scope.alias ?? '' })?.total ?? 0)
    } else {
      for (const e of dailyCompleted) {
        if (e.day !== today || e.currency !== scope.currency) continue
        if (scope.keyId && e.keyId !== scope.keyId) continue
        if (scope.alias && e.alias !== scope.alias) continue
        total += e.amount
      }
    }
    for (const e of dailyReservations) {
      if (e.day !== today || e.currency !== scope.currency) continue
      if (scope.keyId && e.keyId !== scope.keyId) continue
      if (scope.alias && e.alias !== scope.alias) continue
      total += e.amount
    }
    return total
  }
  function rememberResponseSticky(responseId, candidateId) {
    if (!responseId || !candidateId) return
    stickyByResponse.delete(responseId)
    stickyByResponse.set(responseId, candidateId)
    while (stickyByResponse.size > 500) stickyByResponse.delete(stickyByResponse.keys().next().value)
  }
  function rememberSticky(key, candidateId) {
    if (!key || !candidateId) return
    stickyStore.delete(key)
    stickyStore.set(key, { candidateId, at: Date.now() })
    while (stickyStore.size > 500) stickyStore.delete(stickyStore.keys().next().value)
  }

  /**
   * 执行一次别名请求. sink: {mode:'chat'} 直接写 Chat 响应;
   * {mode:'collect', onEvent, onCommit} 返回 completion / 流事件.
   * 返回 {ok, candidate, completion, attempts, interrupted, error:{status,code,message,type,anthropicType}}
   */
  async function executeAlias({ res, body, alias, identity, session = {}, sink = { mode: 'chat' } }) {
    const trace = traceOf(res)
    trace.model = 'xiom/' + alias
    trace.alias = alias
    trace.stream = body.stream === true
    trace.requestId = requestIdOf(res)
    const switches = aliasSwitches()
    const aliasCfg = switches.doc?.aliases?.['xiom/' + alias] ?? {}
    if (!switches.global || aliasCfg.enabled === false) {
      state.stats.failed += 1
      trace.errorCode = 'alias_disabled'
      trace.guardrailBlocked = true
      trace.guardrailBlockReason = 'alias_disabled'
      const message = 'xiom/' + alias + ' 意图别名已在本地开关中关闭，不会静默改走显式模型。请改用显式模型名，或在设置中重新开启别名。'
      return { ok: false, attempts: [], error: { code: 'alias_disabled', status: 503, message } }
    }
    const guardrails = guardrailsFor(alias, identity?.id ?? '')
    trace.guardrail = guardrails
    const scopes = dailyScopes(alias, identity?.id ?? '')
    let dailyRemaining = null
    let exhausted = null
    for (const scope of scopes) {
      const used = dailySpent(scope, alias, identity?.id ?? '')
      const remaining = scope.cap - used
      if (dailyRemaining === null || remaining < dailyRemaining) dailyRemaining = remaining
      if (remaining <= 0 && exhausted === null) exhausted = { used, cap: scope.cap, currency: scope.currency }
    }
    const effective = { ...guardrails }
    if (dailyRemaining !== null) {
      const room = Math.max(0, dailyRemaining)
      effective.maxCostPerRequest = effective.maxCostPerRequest === null || effective.maxCostPerRequest === undefined
        ? room : Math.min(effective.maxCostPerRequest, room)
    }
    const preferred = Array.isArray(switches.doc?.preferredChain) ? switches.doc.preferredChain
      : Array.isArray(switches.doc?.preferredModels) ? switches.doc.preferredModels : []
    const candidates = priceCandidates(await enumerateCandidates(), body, effective)
      .map((c) => preferred.includes(c.id) ? { ...c, chainOrder: preferred.indexOf(c.id), preferred: preferred.indexOf(c.id) === 0 } : c)
    const requestProfile = requestProfileOf(body, { alias })
    const stickyKey = stickyKeyOf({ keyId: identity?.id ?? '', alias, user: session.user ?? body.user ?? '', previousResponseId: session.previousResponseId ?? '' })
    let stickyCandidateId = ''
    if (session.previousResponseId && stickyByResponse.has(session.previousResponseId)) stickyCandidateId = stickyByResponse.get(session.previousResponseId)
    else if (stickyKey && stickyStore.has(stickyKey)) {
      const hit = stickyStore.get(stickyKey)
      if (Date.now() - hit.at < 24 * 60 * 60 * 1000) stickyCandidateId = hit.candidateId
      else stickyStore.delete(stickyKey)
    }
    const plan = planAliasCandidates(candidates, {
      alias, guardrails: effective, aliasConfig: aliasCfg,
      requestProfile,
      estimatedInputTokens: estimateTokens(body), stickyCandidateId,
    })
    trace.candidateCount = plan.candidateCount
    trace.candidateSnapshotAt = Date.now()
    trace.skippedReasons = plan.skipped
    trace.skipped = plan.skipped
    if (plan.ranked.length === 0) {
      state.stats.failed += 1
      const classified = classifyNoCandidate(alias, plan, candidates, { exhausted })
      trace.errorCode = classified.code
      trace.guardrailBlocked = ['budget_exceeded', 'price_unknown', 'risk_excluded', 'quota_unavailable'].includes(classified.code)
      trace.guardrailBlockReason = classified.code
      return { ok: false, attempts: [], error: { ...classified, status: ALIAS_ERROR_META[classified.code].status } }
    }
    const maxAttempts = Math.max(1, Math.min(5, Number(options.aliasMaxAttempts ?? 3) || 3))
    const deadline = Date.now() + Number(options.aliasTotalTimeoutMs ?? TOTAL_TIMEOUT_MS)
    const attempts = []
    /* 044/AC-11: trace.attempts 与 attempts 同引用先挂上 — 非流式 attempt
       在 executeAlias 续跑前就 res.end(), 账本 finish 写入时必须已能看到
       完整 attempts, 不能只剩默认的单条。fallbackReason 同理在下一
       attempt 开始前预写 (见循环内)。 */
    trace.attempts = attempts
    let last = null
    for (const candidate of plan.ranked.slice(0, maxAttempts)) {
      if (Date.now() >= deadline || res.destroyed || res.writableEnded) break
      trace.channel = candidate.channel ?? ''
      trace.selectedModel = candidate.id
      trace.selectedChannel = candidate.channel ?? ''
      trace.score = candidate.score ?? null
      trace.scoreBreakdown = candidate.breakdown ?? null
      trace.quotaUnknown = candidate.quotaUnknown === true
      trace.degraded = candidate.degraded === true
      trace.degradeReason = candidate.degraded === true ? 'below_top_quality_tier' : null
      trace.estimatedCost = candidate.estimatedCost ?? null
      trace.currency = candidate.estimatedCurrency ?? guardrails.currency
      trace.costBasis = candidate.costBasis ?? ''
      trace.priceSource = candidate.priceSource ?? null
      trace.inputTokens = 0; trace.outputTokens = 0; trace.cachedTokens = 0; trace.reasoningTokens = 0
      if (attempts.length > 0) trace.fallbackReason = 'attempt_' + attempts.length + '_http_' + (attempts[attempts.length - 1]?.status || 'network')
      /* 逐候选占 per-channel 并发槽: 忙则换候选, 不把忙渠道记成模型失败. */
      const slot = await enterChannelSlot(candidate.id, res)
      if (slot !== null && slot.release === undefined) {
        attempts.push({ model: candidate.id, channel: candidate.channel ?? '', status: slot.status, ok: false, ms: 0, error: slot.message })
        trace.attempts = attempts
        last = { status: slot.status, message: slot.message, retryable: slot.disconnected !== true }
        if (slot.disconnected === true) break
        continue
      }
      const reservation = scopes.length > 0 && Number(candidate.estimatedCost) > 0
        ? { day: dayKeyOf(), currency: guardrails.currency, keyId: identity?.id ?? '', alias, amount: Number(candidate.estimatedCost) }
        : null
      if (reservation) dailyReservations.push(reservation)
      const attemptRow = { model: candidate.id, channel: candidate.channel ?? '', status: 0, ok: false, ms: 0,
        errorClass: '', retryable: false, outcomeUnknown: false, retryAfterMs: null }
      attempts.push(attemptRow)
      let outcome
      let actualRecorded = false
      const recordActual = (usageOverride = null) => {
        if (actualRecorded) return
        actualRecorded = true
        const actual = actualCost({
          price: candidate.price ?? null,
          usage: usageOverride ?? (trace.inputTokens > 0 || trace.outputTokens > 0
            ? { inputTokens: trace.inputTokens, outputTokens: trace.outputTokens } : null),
          estimatedCost: candidate.estimatedCost, costBasis: candidate.costBasis,
          countSubscriptionAsCost: guardrails.countSubscriptionAsCost === true,
        })
        trace.actualCost = actual.actualCost
        trace.costUnknown = actual.costUnknown === true
        trace.overEstimate = actual.overEstimate === true
        if (actual.currency) trace.currency = actual.currency
        if (typeof options.usage?.costToday !== 'function' && actual.actualCost !== null && actual.actualCost > 0) {
          dailyCompleted.push({ day: dayKeyOf(), currency: trace.currency, keyId: identity?.id ?? '', alias, amount: actual.actualCost })
        }
      }
      try {
        const forCandidate = flattenToolHistory({ ...body, model: candidate.id })
        outcome = await attemptChat(candidate, forCandidate, res, deadline,
          sink.mode === 'collect'
            ? { collect: true, onEvent: sink.onEvent, onCommit: sink.onCommit, onUsage: () => recordActual() }
            : { onUsage: () => recordActual() })
      } catch (thrown) {
        /* An attempt that throws before its own settle path still has to release the slot and
           leave a recorded failure instead of escaping the alias executor as an unhandled throw. */
        outcome = { ok: false, status: 502, message: 'attempt failed unexpectedly: ' + String(thrown?.message ?? thrown).slice(0, 160), retryable: false, errorClass: 'gateway_error', ms: 0 }
      } finally {
        if (reservation) {
          const at = dailyReservations.indexOf(reservation)
          if (at >= 0) dailyReservations.splice(at, 1)
        }
        slot?.release?.()
      }
      Object.assign(attemptRow, { status: outcome.status, ok: outcome.ok, ms: outcome.ms,
        errorClass: outcome.errorClass ?? '', retryable: outcome.retryable === true,
        outcomeUnknown: outcome.outcomeUnknown === true, retryAfterMs: outcome.retryAfterMs ?? null,
        ...(outcome.ok && !outcome.interrupted ? {} : { error: String(outcome.message ?? '').slice(0, 160) }) })
      trace.attempts = attempts
      if (outcome.ok) {
        if (attempts.length > 1) trace.fallbackReason = 'attempt_' + (attempts.length - 1) + '_http_' + (attempts[attempts.length - 2]?.status || 'network')
        /* 022 实际成本入单日累计: 按 usage 算, 无 usage/无价标未知不冒充.
           Chat 直写路径已在 res.end 前经 onUsage 记录, 这里幂等补记 collect 路径. */
        const usage = outcome.completion?.usage
        recordActual(usage ? { inputTokens: usage.prompt_tokens ?? usage.input_tokens, outputTokens: usage.completion_tokens ?? usage.output_tokens } : null)
        if (!outcome.interrupted) rememberSticky(stickyKey, candidate.id)
        else if (stickyKey && stickyStore.get(stickyKey)?.candidateId === candidate.id) stickyStore.delete(stickyKey)
        return { ok: true, candidate, completion: outcome.completion ?? null, attempts, interrupted: outcome.interrupted === true, message: outcome.message ?? '' }
      }
      last = outcome
      candidateCache.invalidate()
      if (!outcome.retryable) break
    }
    state.stats.failed += 1
    const errorCode = last?.errorClass ?? (last?.status === 429 ? 'rate_limit_exceeded' : 'upstream_error')
    trace.errorCode = errorCode
    trace.errorClass = errorCode
    trace.outcomeUnknown = last?.outcomeUnknown === true
    if (attempts.length > 1) trace.fallbackReason = 'all_attempts_failed'
    if (stickyKey && stickyCandidateId && attempts.some((a) => a.model === stickyCandidateId && !a.ok)) stickyStore.delete(stickyKey)
    const status = Number.isInteger(last?.status) && [400, 401, 403, 404, 408, 413, 422, 429].includes(last.status)
      ? last.status : 502
    return { ok: false, attempts, error: { code: errorCode, status, errorClass: errorCode,
      outcomeUnknown: last?.outcomeUnknown === true, retryAfterMs: last?.retryAfterMs ?? null,
      message: 'xiom/' + alias + ' 已尝试 ' + attempts.length + ' 个候选仍失败：' + String(last?.message ?? '全部尝试失败')
        + (last?.outcomeUnknown === true ? '；上游可能已接受请求，本次不会自动重放。' : '。请检查错误类别并选择合适的模型或稍后重试。') } }
  }

  async function handleAliasChat(req, res, body, alias, identity) {
    const outcome = await executeAlias({ res, body, alias, identity, session: { user: body.user ?? '' }, sink: { mode: 'chat' } })
    if (outcome.ok) return
    if (!res.headersSent && !res.destroyed) {
      if (ALIAS_ERROR_META[outcome.error.code]) return aliasError(res, 'openai', outcome.error.code, outcome.error.message)
      if (outcome.error.retryAfterMs !== null && outcome.error.retryAfterMs !== undefined) {
        res.setHeader('retry-after', String(Math.ceil(outcome.error.retryAfterMs / 1000)))
      }
      const requestId = requestIdOf(res)
      return openaiError(res, outcome.error.status, outcome.error.message + (requestId ? '（requestId: ' + requestId + '）' : ''), outcome.error.code, outcome.error.code)
    }
  }

  async function handleModels(req, res) {
    if (req.method !== 'GET') return openaiError(res, 405, 'method not allowed', 'invalid_request_error')
    const asked = new URL(req.url ?? '/v1/models', 'http://127.0.0.1')
    const healthyOnly = ['1', 'true', 'yes'].includes(String(asked.searchParams.get('healthy') ?? '').toLowerCase())
    const target = new URL(upstreamBaseOf())
    const headers = { host: target.host, accept: 'application/json' }
    const upstreamKey = options.upstreamKey?.() ?? ''
    if (upstreamKey !== '') headers.authorization = 'Bearer ' + upstreamKey
    const answer = await new Promise((resolve) => {
      const call = httpRequest({ hostname: target.hostname, port: target.port, path: '/v1/models', method: 'GET', headers }, (up) => {
        const chunks = []
        let received = 0
        up.on('data', (c) => {
          if (received === -1) return
          received += c.length
          /* 4 万行模型表也只有几 MB；超过这个数就是上游坏了，不要跟着吃内存。 */
          if (received > MAX_MODELS_BYTES) {
            received = -1
            try { up.destroy(new Error('model list is over ' + Math.round(MAX_MODELS_BYTES / 1048576) + ' MiB')) } catch { /* gone */ }
            return
          }
          chunks.push(c)
        })
        up.on('end', () => resolve({ code: up.statusCode ?? 502, payload: Buffer.concat(chunks) }))
        up.on('error', (e) => resolve({ code: 502, payload: Buffer.from(JSON.stringify({ error: { message: String(e?.message ?? e) } })) }))
      })
      call.on('error', (e) => resolve({ code: 502, payload: Buffer.from(JSON.stringify({ error: { message: String(e?.message ?? e) } })) }))
      call.setTimeout(TOTAL_TIMEOUT_MS, () => call.destroy(new Error('upstream idle timeout')))
      call.end()
    })
    /* A direct-only install has no pool to ask. The pool's refusal is not the gateway's answer,
       so it degrades to an empty list instead of failing a request the direct upstream can serve. */
    const directModels = Array.isArray(options.directModels?.()) ? options.directModels() : []
    let parsed = null
    if (answer.code >= 400) {
      state.stats.failed += 1
      if (directModels.length === 0) {
        res.writeHead(answer.code, { 'content-type': 'application/json' })
        return res.end(answer.payload)
      }
      parsed = { object: 'list', data: [], xiomPoolError: reasonText(answer.payload.toString('utf8')) || ('HTTP ' + answer.code) }
    } else {
      try { parsed = JSON.parse(answer.payload.toString('utf8')) } catch {
        if (directModels.length === 0) {
          res.writeHead(answer.code, { 'content-type': 'application/json' })
          return res.end(answer.payload)
        }
        parsed = { object: 'list', data: [] }
      }
    }
    const list = Array.isArray(parsed?.data) ? parsed.data : []
    const showAll = ['1', 'true', 'yes'].includes(String(asked.searchParams.get('all') ?? '').toLowerCase())
    /* A channel whose every credential has expired cannot answer, yet the pool keeps listing its
       models for a while. Saying so here is what turns "models vanished" into "this one is logged
       out" — and it keeps ?healthy=1 from recommending a channel that cannot work. */
    const deadCredential = options.deadProviders?.() ?? new Set()
    const identityRows = typeof options.catalog?.list === 'function' ? options.catalog.list() : []
    const identityById = new Map(identityRows.map((row) => [String(row?.id ?? ''), row]))
    const identityGroups = new Map()
    for (const row of identityRows) {
      const canonical = String(row?.canonicalId ?? '')
      if (canonical === '') continue
      if (!identityGroups.has(canonical)) identityGroups.set(canonical, [])
      identityGroups.get(canonical).push(String(row.id))
    }
    const identityFields = (id) => {
      const row = identityById.get(String(id ?? ''))
      const ids = row?.canonicalId ? identityGroups.get(String(row.canonicalId)) ?? [String(id ?? '')] : [String(id ?? '')]
      return { canonical_id: row?.canonicalId ?? null, legacy_ids: [...ids], route_count: ids[0] === '' ? 0 : ids.length }
    }
    const annotated = list.map((entry) => {
      const id = typeof entry?.id === 'string' ? entry.id : ''
      const h = id === '' ? undefined : modelHealth.get(id)
      const channel = channelOf(id)
      const channelLeftMs = channelLeft(channel)
      const left = Math.max(coolingLeft(id), channelLeftMs)
      /* A closed channel outranks the model's own record: nothing it serves can answer. */
      const credentialDead = deadCredential.has(channel)
      /* Endpoint-level refusal: the account is fine, this upstream surface is not. */
      const endpointRejected = channel === '' ? false : channelHealth.get(channel)?.rejected === true
      const state = credentialDead ? 'dead' : (channelLeftMs > 0 ? 'cooling' : (coolingLeft(id) > 0 ? 'cooling' : (h === undefined ? 'unknown' : (h.fails > 0 ? 'failing' : 'ok'))))
      /* What we measured ourselves (catalog.mjs) outranks the bare pool listing: it knows the
         rolling first-byte time, whether the model ever answered, and whether the user hid it. */
      const meta = options.catalog?.get(id) ?? null
      return { ...entry, ...identityFields(id), xiom: {
        state,
        coolingForMs: left,
        channel,
        channelCoolingForMs: channelLeftMs,
        credential: credentialDead ? 'expired' : 'ok',
        rejected: endpointRejected,
        lastTtfbMs: h?.ttfb ?? meta?.ttfbMs ?? null,
        failures: h?.fails ?? meta?.failCount ?? 0,
        alias: meta?.alias ?? '',
        favorite: meta?.favorite === true,
        hidden: meta?.hidden === true,
        supportsTools: meta?.supportsTools ?? null,
        reasoningOnly: meta?.reasoningOnly === true,
        toolHistory: toolHistoryBlind(channel) ? 'flattened' : 'native',
        lastOkAt: meta?.lastOkAt ?? 0,
      } }
    })
    /* The pool keeps its cached catalogue after a logout, so /v1/models used to keep advertising
       a platform the user no longer has and to miss one they just logged in. A channel that is
       in the pool's roster but has no account row is not servable here — drop those rows and
       name the channels, so "models vanished" always comes with a reason. */
    const liveChannels = options.liveProviders?.() ?? null
    const roster = options.poolChannels?.() ?? null
    const loggedOut = new Set()
    const served = (liveChannels instanceof Set && roster instanceof Set && roster.size > 0)
      ? annotated.filter((entry) => {
          const channel = entry.xiom.channel
          if (channel !== '' && roster.has(channel) && !liveChannels.has(channel)) { loggedOut.add(channel); return false }
          return true
        })
      : annotated
    /* Direct upstreams list their models as `别名/模型`; their state is our own measurement. */
    for (const entry of directModels) {
      const id = typeof entry?.id === 'string' ? entry.id : ''
      const h = id === '' ? undefined : modelHealth.get(id)
      const meta = options.catalog?.get(id) ?? null
      served.push({ ...entry, ...identityFields(id), xiom: {
        state: h === undefined ? 'unknown' : (h.fails > 0 ? 'failing' : 'ok'),
        coolingForMs: coolingLeft(id), channel: '', channelCoolingForMs: 0, credential: 'ok',
        lastTtfbMs: h?.ttfb ?? meta?.ttfbMs ?? null, failures: h?.fails ?? meta?.failCount ?? 0,
        alias: meta?.alias ?? '', favorite: meta?.favorite === true, hidden: meta?.hidden === true,
        supportsTools: meta?.supportsTools ?? null, reasoningOnly: meta?.reasoningOnly === true,
        lastOkAt: meta?.lastOkAt ?? 0, direct: true,
      } })
    }
    /* A channel whose credentials are all expired cannot answer, and the user asked for it to
       leave the list instead of sitting there marked "dead". It still exists under ?all=1 (and
       is named in xiom.deadProviders) so a client debugging "models vanished" gets the reason. */
    /* A rejected surface is dropped like an expired credential: the caller cannot use it, and
       leaving it on the list is what makes "the model list is wrong" look like the gateway's fault.
       ?all=1 still shows the rows, with xiom.rejected on each one. */
    const visible = showAll ? served : served.filter((e) => e.xiom.hidden !== true && e.xiom.credential !== 'expired' && e.xiom.rejected !== true)
    const explicitData = healthyOnly ? visible.filter((e) => e.xiom.state !== 'cooling' && e.xiom.state !== 'failing' && e.xiom.state !== 'dead') : visible
    /* 014: 六别名置顶, owned_by=xiom, 注明虚拟模型实际以账本/响应头为准; 开关关闭的别名不列. */
    const switches = aliasSwitches()
    const aliasEntries = !switches.global ? [] : INTENT_ALIASES
      .filter((name) => switches.doc?.aliases?.['xiom/' + name]?.enabled !== false)
      .map((name) => ({
        id: 'xiom/' + name, object: 'model', created: 0, owned_by: 'xiom',
        description: 'XIOM 意图别名（虚拟模型），实际选中模型以响应头 x-xiom-selected-model 与账本为准',
        xiom: { virtual: true, alias: name, state: 'ok', description: '虚拟模型，实际选中模型以账本为准' },
      }))
    const data = [...aliasEntries, ...explicitData]
    return json(res, 200, { ...parsed, data, xiom: {
      total: served.length + aliasEntries.length,
      explicitTotal: served.length,
      aliases: aliasEntries.length,
      shown: data.length,
      hidden: served.filter((e) => e.xiom.hidden === true).length,
      cooling: served.filter((e) => e.xiom.state === 'cooling').length,
      failing: served.filter((e) => e.xiom.state === 'failing').length,
      dead: served.filter((e) => e.xiom.state === 'dead').length,
      deadProviders: [...deadCredential],
      deadModels: served.filter((e) => e.xiom.credential === 'expired').length,
      rejectedProviders: [...new Set(served.filter((e) => e.xiom.rejected === true).map((e) => e.xiom.channel))],
      rejected: served.filter((e) => e.xiom.rejected === true).length,
      loggedOut: [...loggedOut],
      dropped: annotated.length - served.length,
      filter: healthyOnly ? 'healthy' : 'all',
      direct: directModels.length,
      channels: channelReport(),
    } })
  }
  /** Ask the relay what it knows. The probe needs the same menu the gateway serves. */
  async function listModels() {
    const target = new URL(upstreamBaseOf())
    const headers = { host: target.host, accept: 'application/json' }
    const upstreamKey = options.upstreamKey?.() ?? ''
    if (upstreamKey !== '') headers.authorization = 'Bearer ' + upstreamKey
    const answer = await new Promise((resolve) => {
      const call = httpRequest({ hostname: target.hostname, port: target.port, path: '/v1/models', method: 'GET', headers }, (up) => {
        const chunks = []
        let received = 0
        up.on('data', (c) => {
          if (received === -1) return
          received += c.length
          if (received > MAX_MODELS_BYTES) {
            received = -1
            try { up.destroy(new Error('model list is over ' + Math.round(MAX_MODELS_BYTES / 1048576) + ' MiB')) } catch { /* gone */ }
            return
          }
          chunks.push(c)
        })
        up.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      })
      call.on('error', () => resolve(''))
      call.setTimeout(TOTAL_TIMEOUT_MS, () => call.destroy(new Error('upstream idle timeout')))
      call.end()
    })
    try {
      const parsed = JSON.parse(answer)
      const ids = (Array.isArray(parsed?.data) ? parsed.data : []).map((entry) => String(entry?.id ?? '')).filter((id) => id !== '')
      return ids.concat((options.directModels?.() ?? []).map((entry) => String(entry?.id ?? '')).filter((id) => id !== ''))
    } catch { return (options.directModels?.() ?? []).map((entry) => String(entry?.id ?? '')).filter((id) => id !== '') }
  }

  /**
   * One deliberate measurement of one model: a two-token prompt, a short ceiling.
   *
   * This is what the 体检 button runs. It answers the question the pool cannot — is this model
   * usable *today* — and it is also the only way to tell "only reasoning" from "empty answer".
   */
  function probeOne(model, timeoutMs, level = 'minimal_request') {
    return new Promise((resolve) => {
      const started = Date.now()
      const probeRoute = routeFor(model)
      const body = { model: probeRoute.model, messages: [{ role: 'user', content: 'ping' }], temperature: 0 }
      if (level === 'tool_call') {
        body.max_tokens = 64
        body.stream = false
        body.tools = [{ type: 'function', function: { name: 'xiom_ping', description: 'Reply by calling this tool.', parameters: { type: 'object', properties: {} } } }]
        body.tool_choice = { type: 'function', function: { name: 'xiom_ping' } }
      } else if (level === 'streaming') {
        body.max_tokens = 8
        body.stream = true
      } else {
        body.max_tokens = 8
        body.stream = false
      }
      const payload = JSON.stringify(body)
      const url = new URL(probeRoute.base + '/v1/chat/completions')
      const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
        accept: level === 'streaming' ? 'text/event-stream' : 'application/json' }
      if (probeRoute.key !== '') headers.authorization = 'Bearer ' + probeRoute.key
      let settled = false
      let ttfbMs = null
      const finish = (ok, error, status = undefined, extra = {}) => {
        if (settled) return
        settled = true
        resolve({ model, level, ok, ms: Date.now() - started, ttfbMs, error: String(error ?? '').slice(0, 160),
          status: Number.isInteger(status) ? status : null, ...extra })
      }
      const call = httpRequest({ hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers }, (up) => {
        const chunks = []
        let received = 0
        up.on('data', (c) => {
          if (received === -1) return
          if (ttfbMs === null) ttfbMs = Date.now() - started
          received += c.length
          /* 体检只要两个 token；超过 8 MiB 的「答案」不值得留在内存里。 */
          if (received > MAX_MODELS_BYTES) {
            received = -1
            try { up.destroy(new Error('probe answer is over ' + Math.round(MAX_MODELS_BYTES / 1048576) + ' MiB')) } catch { /* gone */ }
            return
          }
          chunks.push(c)
        })
        up.on('error', (error) => finish(false, String(error?.message ?? error)))
        up.on('aborted', () => finish(false, 'upstream aborted the answer'))
        up.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          const usage = usageOf(raw)
          const tokens = { inputTokens: usage?.input ?? 0, outputTokens: usage?.output ?? 0 }
          if ((up.statusCode ?? 500) >= 400) return finish(false, upstreamErrorText(raw) || 'HTTP ' + up.statusCode, up.statusCode ?? 500, tokens)
          let spoken = ''
          let reasoning = ''
          let tools = 0
          const isSse = raw.includes('data:')
          if (isSse) {
            for (const line of raw.split('\n')) {
              const row = line.trim()
              if (!row.startsWith('data:')) continue
              const data = row.slice(5).trim()
              if (data === '[DONE]') break
              let event = null
              try { event = JSON.parse(data) } catch { continue }
              const delta = event?.choices?.[0]?.delta
              if (delta === undefined) continue
              if (typeof delta.content === 'string') spoken += delta.content
              if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
              if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) tools += 1
            }
          } else {
            try {
              const parsed = JSON.parse(raw)
              const message = parsed?.choices?.[0]?.message ?? {}
              spoken = typeof message.content === 'string' ? message.content : ''
              reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : ''
              tools = Array.isArray(message.tool_calls) ? message.tool_calls.length : 0
            } catch { return finish(false, 'could not read the answer', undefined, tokens) }
          }
          const spoke = spoken.trim() !== '' || reasoning.trim() !== '' || tools > 0
          /* 037 分级语义: tool_call 只认真实 tool_calls, streaming 只认 SSE 帧,
             其余级别回答了空消息就是失败. 未验证与验证失败由此区分. */
          if (level === 'tool_call') return finish(tools > 0, tools > 0 ? '' : 'answered without a tool call', undefined, tokens)
          if (level === 'streaming') return finish(isSse && spoke, isSse ? (spoke ? '' : 'stream carried no content') : 'answered without streaming', undefined, tokens)
          finish(spoke, spoke ? '' : 'answered with an empty message', undefined, tokens)
        })
      })
      const limit = Math.max(3000, Number(timeoutMs) || 12000)
      call.setTimeout(limit, () => call.destroy(new Error('no answer within ' + Math.round(limit / 1000) + 's')))
      call.on('error', (error) => finish(false, String(error?.message ?? error)))
      call.end(payload)
    })
  }

  /**
   * 037/040 分级验证: model_list / minimal_request / tool_call / streaming.
   * 默认只跑 minimal_request (旧体检行为不变). 每个真实验证请求记账标
   * purpose=verify (token 与预估成本可见, 价格未知记未知不编造), 能力结果
   * 写 channelMeta.capabilities + lastVerifiedAt/verifyMethod; 只有
   * minimal_request 的成败动模型健康/冷却, 工具或流式失败不停车.
   */
  async function probe({ models = [], concurrency = 6, timeoutMs = 12000, levels = ['minimal_request'] } = {}) {
    const began = Date.now()
    const wanted = [...new Set((Array.isArray(levels) ? levels : []).filter((l) => VERIFY_LEVELS.includes(l)))]
    const runLevels = wanted.length > 0 ? wanted : ['minimal_request']
    let ids = Array.isArray(models) ? models.filter((m) => typeof m === 'string' && m.trim() !== '') : []
    const listed = runLevels.includes('model_list') || ids.length === 0 ? await listModels() : null
    if (ids.length === 0) ids = listed ?? []
    const listedSet = listed === null ? null : new Set(listed)
    const results = []
    let cursor = 0
    const recordVerify = (outcome) => {
      try {
        if (!options.usage) return
        const channel = channelOf(outcome.model)
          || (outcome.model.includes('/') ? outcome.model.slice(0, outcome.model.indexOf('/')) : '')
        const bare = outcome.model.includes(':') ? outcome.model.slice(outcome.model.indexOf(':') + 1)
          : outcome.model.includes('/') ? outcome.model.slice(outcome.model.indexOf('/') + 1) : outcome.model
        const table = priceTableNow()
        const price = table.lookup(channel, bare) ?? table.lookup(channel, outcome.model)
        const est = estimateCost({ price, inputTokens: outcome.inputTokens ?? 0,
          maxOutputTokens: outcome.outputTokens ?? 0, costBasis: 'paid' })
        options.usage.record({
          t: Date.now(), path: '/xiom/verify/' + outcome.level, model: outcome.model, channel,
          status: outcome.status ?? (outcome.ok ? 200 : 502), ms: outcome.ms, ttfbMs: outcome.ttfbMs,
          inputTokens: outcome.inputTokens ?? 0, outputTokens: outcome.outputTokens ?? 0,
          error: outcome.error ?? '', purpose: 'verify',
          estimatedCost: est.costUnknown ? null : est.estimatedCost,
          actualCost: null, currency: est.currency ?? '', priceSource: est.priceSource ?? '',
        })
      } catch { /* verify bookkeeping must never break verification */ }
    }
    const workers = Array.from({ length: Math.max(1, Math.min(12, Number(concurrency) || 6)) }, async () => {
      while (cursor < ids.length) {
        const model = ids[cursor]
        cursor += 1
        const levelResults = {}
        for (const level of runLevels) {
          if (level === 'model_list') {
            const present = listedSet !== null && listedSet.has(model)
            levelResults[level] = { level, ok: present, status: present ? 'verified' : 'failed',
              error: present ? '' : 'model not in upstream model list', ms: 0, ttfbMs: null }
            continue
          }
          const outcome = await probeOne(model, timeoutMs, level)
          levelResults[level] = { ...outcome, status: outcome.ok ? 'verified' : 'failed' }
          recordVerify(outcome)
          if (level === 'minimal_request') {
            if (outcome.ok) markModelOk(model, outcome.ttfbMs ?? outcome.ms)
            else markModelFail(model, outcome.error, probeFailureParks(outcome.error, outcome.status), outcome.status ?? undefined)
          }
        }
        const minimal = levelResults.minimal_request ?? Object.values(levelResults)[0]
        const ok = runLevels.every((l) => levelResults[l]?.ok === true)
        const outcome = { model, ok, ms: minimal?.ms ?? 0, ttfbMs: minimal?.ttfbMs ?? null,
          error: ok ? '' : (Object.values(levelResults).find((r) => !r.ok)?.error ?? ''),
          status: minimal?.status ?? null, levels: levelResults }
        options.catalog?.probeResult({ model, ok: minimal?.ok === true, ms: minimal?.ttfbMs ?? minimal?.ms,
          error: minimal?.error ?? '',
          supportsTools: levelResults.tool_call ? levelResults.tool_call.ok === true : undefined })
        /* 037: 能力证据落 channelMeta; 任一级别通过才刷新 lastVerifiedAt. */
        try {
          const channel = channelOf(model) || (model.includes('/') ? model.slice(0, model.indexOf('/')) : '')
          const src = typeof options.routingConfig === 'function' ? options.routingConfig() : options.routingConfig
          if (channel !== '' && src && typeof src.noteVerified === 'function') {
            const capabilities = {}
            for (const level of runLevels) {
              capabilities[capabilityKeyOfLevel(level)] = { status: levelResults[level].ok ? 'verified' : 'failed' }
            }
            const passed = runLevels.filter((l) => levelResults[l].ok === true)
            src.noteVerified(channel, { capabilities, verifyMethod: passed,
              at: Date.now(), refresh: passed.length > 0 })
          }
        } catch { /* ditto */ }
        results.push(outcome)
      }
    })
    await Promise.all(workers)
    results.sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
    options.catalog?.flush?.()
    return { startedAt: began, finishedAt: Date.now(), total: ids.length, ok: results.filter((r) => r.ok === true).length,
      failed: results.filter((r) => r.ok !== true).length, levels: runLevels, results }
  }

  const handler = async (req, res) => {
    state.stats.requests += 1
    const startedAt = Date.now()
    /* 023 requestId: 每请求一个, 头与错误体/账本共用. */
    res.xiomRequestId = 'req_' + randomUUID().replace(/-/g, '').slice(0, 24)
    res.setHeader('x-request-id', res.xiomRequestId)
    res.setHeader('x-xiom-request-id', res.xiomRequestId)
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    /* The caller can disappear at any moment (Esc in a client, app killed); a write to the
       closed socket must not turn into an uncaught exception. */
    res.on('error', () => {})
    /* One ledger row per finished call. The identity is only known a few lines down, so the
       writer reads it when the response closes rather than when it starts. */
    let ledgerIdentity = null
    const billable = path === '/v1/chat/completions' || path.startsWith('/v1/responses/') || RESPONSES_PATHS.has(path)
      || MESSAGES_PATHS.has(path) || EMBEDDINGS_PATHS.has(path)
    if (options.usage !== undefined && billable) {
      let written = false
      const write = () => {
        if (written) return
        written = true
        const trace = res.xiomTrace ?? {}
        try {
          options.usage.record({
            t: startedAt,
            path,
            model: trace.model ?? '',
            channel: trace.channel ?? '',
            keyId: ledgerIdentity?.id ?? '',
            keyLabel: ledgerIdentity?.label ?? '',
            status: res.statusCode,
            ms: Date.now() - startedAt,
            ttfbMs: trace.ttfbMs ?? null,
            inputTokens: trace.inputTokens ?? 0,
            outputTokens: trace.outputTokens ?? 0,
            cachedTokens: trace.cachedTokens ?? 0,
            reasoningTokens: trace.reasoningTokens ?? 0,
            stream: trace.stream === true,
            aborted: trace.aborted === true,
            /* Derived at write time so every existing failure path is covered without touching
               each one: the tag lives inside the error string the upstream sent. */
            account: trace.account !== undefined && trace.account !== '' ? trace.account : accountTag(trace.error),
            error: trace.error ?? '',
            requestId: trace.requestId ?? res.xiomRequestId ?? '',
            alias: trace.alias ?? '',
            selectedModel: trace.selectedModel ?? '',
            estimatedCost: trace.estimatedCost ?? null,
            actualCost: trace.actualCost ?? null,
            currency: trace.currency ?? '',
            costBasis: trace.costBasis ?? '',
            priceSource: trace.priceSource ?? '',
            degraded: trace.degraded === true,
            /* 026 routeTrace 一对一落账; usage.shape 白名单塑形+脱敏, 这里只组装. */
            routeTrace: {
              requestId: trace.requestId ?? res.xiomRequestId ?? '',
              timestamp: startedAt,
              alias: trace.alias ? 'xiom/' + trace.alias : null,
              selectedChannel: trace.selectedChannel ?? trace.channel ?? '',
              selectedModel: trace.selectedModel ?? trace.model ?? '',
              candidateCount: trace.candidateCount ?? (trace.alias ? 0 : 1),
              candidateSnapshotAt: trace.candidateSnapshotAt ?? null,
              skipped: trace.skipped ?? [],
              skippedReasons: undefined,
              routeSummary: routeSummaryOf(trace),
              attempts: trace.attempts ?? [{ model: trace.model ?? '', channel: trace.channel ?? '', status: res.statusCode, ok: res.statusCode < 400, ms: Date.now() - startedAt }],
              fallbackReason: trace.fallbackReason ?? null,
              errorCode: trace.errorCode ?? null,
              errorClass: trace.errorClass ?? null,
              outcomeUnknown: trace.outcomeUnknown === true,
              estimatedCost: trace.estimatedCost ?? null,
              actualCost: trace.actualCost ?? null,
              currency: trace.currency ?? '',
              priceSource: trace.priceSource ?? null,
              costBasis: trace.costBasis ?? '',
              costUnknown: trace.costUnknown === true,
              overEstimate: trace.overEstimate === true,
              latencyMs: Date.now() - startedAt,
              ttftMs: trace.ttfbMs ?? null,
              inputTokens: trace.inputTokens ?? null,
              outputTokens: trace.outputTokens ?? null,
              degraded: trace.degraded === true,
              degradeReason: trace.degradeReason ?? null,
              streamInterrupted: trace.streamInterrupted === true,
              quotaUnknown: trace.quotaUnknown ?? null,
              score: trace.score ?? null,
              scoreBreakdown: trace.scoreBreakdown ?? null,
              guardrail: { ...(trace.guardrail ? guardrailSummary(trace.guardrail) : {}),
                blocked: trace.guardrailBlocked === true, blockReason: trace.guardrailBlockReason ?? null },
            },
          })
        } catch { /* the ledger must never break a model call */ }
      }
      res.once('finish', write)
      res.once('close', write)
    }
    /* 路由统计独立于账本：即使没传 options.usage，别名请求也会被计数。finish/close 只记一次。 */
    let routeRecorded = false
    const recordRoute = () => {
      if (routeRecorded) return
      routeRecorded = true
      try { recordRoutingDecision(routeStats, res.xiomTrace, Date.now()) } catch { /* 统计失败不能影响响应收尾 */ }
    }
    res.once('finish', recordRoute)
    res.once('close', recordRoute)
    if (applyCors(req, res)) return
    if (path === '/health') return json(res, 200, { ok: true, models: '/v1/models', responses: '/v1/responses', messages: '/v1/messages', store: '/v1/responses/{id}', embeddings: '/v1/embeddings', modelHealth: '/v1/models?healthy=1', timeouts: { firstByteMs: FIRST_BYTE_TIMEOUT_MS, streamIdleMs: STREAM_IDLE_TIMEOUT_MS, nonStreamMs: NONSTREAM_TIMEOUT_MS, totalMs: TOTAL_TIMEOUT_MS },
      channels: channelReport(), breakerEvents: breakerEvents.slice(0, 10), channelLimits: { failLimit: CHANNEL_FAIL_LIMIT, cooldownMs: CHANNEL_COOLDOWN_MS, perChannel: channelLimits.perChannel, inFlight: channelLoad() },
      /* 最近一次意图路由决策统计：各虚拟模型命中分布、跳过原因频次、免费/订阅利用率。 */
      routingStats: routingStatsSummary(routeStats),
      contextWindows: typeof options.contextSource === 'function' ? (options.contextSource() === 'none' ? 'unknown' : 'context.json') : (typeof options.contextWindow === 'function' ? 'configured (context.json)' : 'unknown'),
      direct: options.directSummary?.() ?? null,
      routing: (() => { const sw = aliasSwitches(); return { intentAliasesEnabled: sw.global, responseHeaders: sw.responseHeaders,
        aliases: Object.fromEntries(INTENT_ALIASES.map((n) => ['xiom/' + n, sw.global && sw.doc?.aliases?.['xiom/' + n]?.enabled !== false])),
        /* 042: 聚合计数/护栏摘要/最近验证, 旧字段不变, 不带渠道明细与账号密钥标识. */
        ...healthRoutingSummary({ doc: sw.doc, channels: [...new Set((options.catalog?.list?.() ?? [])
          .map((e) => e.channel || channelOf(e.id)).filter((c) => c !== ''))] }) } })(),
      listen: { host: state.host, port: state.port }, lan: state.host === '0.0.0.0' ? (options.lanAddresses?.() ?? []) : [], limits: { keys: keyring().filter((k) => k?.enabled !== false).length + (state.key === '' ? 0 : 1), maxConcurrent: limits.maxConcurrent, inFlight: inflightTotal(), maxBodyBytes: MAX_BODY_BYTES } })
    if (!state.enabled) { state.stats.failed += 1; return openaiError(res, 503, 'the XIOM gateway is switched off', 'service_unavailable') }
    const identity = identify(req)
    ledgerIdentity = identity
    if (identity === null) { state.stats.failed += 1; return openaiError(res, 401, 'a valid XIOM gateway key is required', 'invalid_api_key') }
    const limited = limitProblem(identity)
    if (limited !== null) {
      state.stats.failed += 1
      /* Deliberately not counted as a failure of that key: being throttled is our own
         decision, and counting it would make an honest client look broken in the panel. */
      res.setHeader('retry-after', String(limited.retryAfter))
      return openaiError(res, limited.status, limited.message, limited.type)
    }
    enterFlight(identity, res)
    try {
      if (path === '/v1/chat/completions' && req.method === 'POST') {
        const raw = await readBodyOr(req, res, openaiError)
        if (raw === null) return
        let body
        try { body = JSON.parse(raw === '' ? '{}' : raw) } catch { state.stats.failed += 1; return openaiError(res, 400, 'body is not JSON', 'invalid_request_error') }
        const problem = chatBodyProblem(body)
        if (problem !== '') { state.stats.failed += 1; return openaiError(res, 400, problem, 'invalid_request_error') }
        /* Intent aliases are intercepted before routeFor/upstreams.resolve so
           xiom/* can never be shadowed by a direct upstream named "xiom". */
        const aliasName = resolveIntentAlias(typeof body.model === 'string' ? body.model : '')
        if (aliasName !== null) {
          const withTools = dualTools(flattenToolHistory(body))
          const withStream = withTools.stream === undefined ? { ...withTools, stream: false } : withTools
          return await handleAliasChat(req, res, withStream, aliasName, identity)
        }
        if (typeof body.model === 'string' && body.model.startsWith('xiom/')) {
          state.stats.failed += 1
          return openaiError(res, 404, 'unknown intent alias ' + body.model + '; use xiom/auto, xiom/coding, xiom/fast, xiom/cheap, xiom/subscription or xiom/free', 'model_not_found')
        }
        /* Too big for the model: refuse or trim here, while the answer is still a sentence. */
        const chatFit = contextFit(body, typeof body.model === 'string' ? body.model : '', 'max_tokens')
        if (chatFit !== null && chatFit.problem !== undefined) { state.stats.failed += 1; return openaiError(res, 400, chatFit.problem, 'invalid_request_error') }
        if (chatFit !== null && chatFit.clamp !== undefined) {
          body = { ...body, max_tokens: chatFit.clamp }
          res.setHeader('x-xiom-max-tokens-clamped', String(chatFit.clamp))
          log(chatFit.note)
        }
        /* A closed channel is the bigger fact: everything it serves is unreachable, so say that
           before blaming the one model the caller happened to pick. */
        const chatChannel = channelReply(typeof body.model === 'string' ? body.model : '')
        if (chatChannel !== '') { state.stats.failed += 1; return openaiError(res, 503, chatChannel, 'channel_cooling_down') }
        const chatCooling = cooldownReply(typeof body.model === 'string' ? body.model : '')
        if (chatCooling !== '') { state.stats.failed += 1; return openaiError(res, 503, chatCooling, 'model_cooling_down') }
        const chatBusy = await enterChannel(typeof body.model === 'string' ? body.model : '', res)
        if (chatBusy !== null) {
          state.stats.failed += 1
          if (chatBusy.disconnected === true) return
          res.setHeader('retry-after', String(chatBusy.retryAfter))
          return openaiError(res, chatBusy.status, chatBusy.message, chatBusy.type)
        }
        /* xdpoolDualTools: rewrite tools[] so every channel adapter can read the function name. */
        const withTools = dualTools(flattenToolHistory(body))
        /* The pool relay streams unless it is told otherwise, so a request that simply leaves
           "stream" out — which OpenAI defines as false — would come back as text/event-stream
           and break every plain JSON client. Say it explicitly. */
        const withStream = withTools.stream === undefined ? { ...withTools, stream: false } : withTools
        return proxy(req, res, withStream === body ? raw : JSON.stringify(withStream))
      }
      if (EMBEDDINGS_PATHS.has(path)) return handleEmbeddings(req, res)
      /* Anthropic Messages: translated, never proxied — the relay speaks chat/completions only. */
      if (MESSAGES_PATHS.has(path) || COUNT_TOKENS_PATHS.has(path)) {
        if (req.method !== 'POST') return anthropicError(res, 405, 'method not allowed')
        const raw = await readBodyOr(req, res, anthropicError)
        if (raw === null) return
        let body = {}
        try { body = JSON.parse(raw === '' ? '{}' : raw) } catch {
          state.stats.failed += 1
          return anthropicError(res, 400, 'body is not JSON')
        }
        if (COUNT_TOKENS_PATHS.has(path)) return json(res, 200, { input_tokens: estimateTokens(body) })
        if (typeof body.model === 'string' && body.model.startsWith('xiom/')) return await handleMessages(res, body, identity)
        const msgFit = contextFit(body, typeof body.model === 'string' ? body.model : '', 'max_tokens')
        if (msgFit !== null && msgFit.problem !== undefined) { state.stats.failed += 1; return anthropicError(res, 400, msgFit.problem) }
        if (msgFit !== null && msgFit.clamp !== undefined) {
          body = { ...body, max_tokens: msgFit.clamp }
          res.setHeader('x-xiom-max-tokens-clamped', String(msgFit.clamp))
          log(msgFit.note)
        }
        const msgChannel = channelReply(typeof body.model === 'string' ? body.model : '')
        if (msgChannel !== '') { state.stats.failed += 1; return anthropicError(res, 503, msgChannel, 'api_error') }
        const msgCooling = cooldownReply(typeof body.model === 'string' ? body.model : '')
        if (msgCooling !== '') { state.stats.failed += 1; return anthropicError(res, 503, msgCooling, 'api_error') }
        const msgBusy = await enterChannel(typeof body.model === 'string' ? body.model : '', res)
        if (msgBusy !== null) {
          state.stats.failed += 1
          if (msgBusy.disconnected === true) return
          res.setHeader('retry-after', String(msgBusy.retryAfter))
          return anthropicError(res, msgBusy.status, msgBusy.message, 'rate_limit_error')
        }
        return await handleMessages(res, body, identity)
      }
      if (path === '/v1/models' || path === '/v1/models/') return await handleModels(req, res)
      if (PROXIED.has(path)) return proxy(req, res)
      if (RESPONSES_PATHS.has(path)) {
        if (req.method !== 'POST') return openaiError(res, 405, 'method not allowed')
        const raw = await readBodyOr(req, res, openaiError)
        if (raw === null) return
        let body
        try { body = JSON.parse(raw === '' ? '{}' : raw) } catch { return openaiError(res, 400, 'body is not JSON') }
        if (typeof body.model === 'string' && body.model.startsWith('xiom/')) return await handleResponses(req, res, body, identity)
        /* /v1/responses carries the prompt in input (string or item array) and its own budget field. */
        const respText = JSON.stringify(body.input ?? body.messages ?? '')
        const respFit = contextFit(body, typeof body.model === 'string' ? body.model : '', 'max_output_tokens', Math.max(1, Math.ceil(respText.length / 4)))
        if (respFit !== null && respFit.problem !== undefined) { state.stats.failed += 1; return openaiError(res, 400, respFit.problem, 'invalid_request_error') }
        if (respFit !== null && respFit.clamp !== undefined) {
          body = { ...body, max_output_tokens: respFit.clamp }
          res.setHeader('x-xiom-max-tokens-clamped', String(respFit.clamp))
          log(respFit.note)
        }
        const respChannel = channelReply(typeof body.model === 'string' ? body.model : '')
        if (respChannel !== '') { state.stats.failed += 1; return openaiError(res, 503, respChannel, 'channel_cooling_down') }
        const respCooling = cooldownReply(typeof body.model === 'string' ? body.model : '')
        if (respCooling !== '') { state.stats.failed += 1; return openaiError(res, 503, respCooling, 'model_cooling_down') }
        const respBusy = await enterChannel(typeof body.model === 'string' ? body.model : '', res)
        if (respBusy !== null) {
          state.stats.failed += 1
          if (respBusy.disconnected === true) return
          res.setHeader('retry-after', String(respBusy.retryAfter))
          return openaiError(res, respBusy.status, respBusy.message, respBusy.type)
        }
        return await handleResponses(req, res, body, identity)
      }
      /* Read back or drop a stored response, so a previous_response_id chain is inspectable. */
      if (path.startsWith('/v1/responses/')) {
        const rest = decodeURIComponent(path.slice('/v1/responses/'.length)).replace(/\/+$/, '')
        const wantsItems = rest.endsWith('/input_items')
        const storeId = wantsItems ? rest.slice(0, -'/input_items'.length) : rest
        if (req.method === 'GET') {
          const known = storeGet(storeId)
          if (known === null) return openaiError(res, 404, 'no stored response with id ' + storeId, 'not_found')
          if (wantsItems) return json(res, 200, { object: 'list', data: known.items, has_more: false,
            first_id: known.items[0]?.id ?? null, last_id: known.items[known.items.length - 1]?.id ?? null })
          return json(res, 200, known.response)
        }
        if (req.method === 'DELETE') {
          if (!responseStore.delete(storeId)) return openaiError(res, 404, 'no stored response with id ' + storeId, 'not_found')
          return json(res, 200, { id: storeId, object: 'response.deleted', deleted: true })
        }
        return openaiError(res, 405, 'method not allowed')
      }
      return openaiError(res, 404, 'no such route: ' + req.method + ' ' + path, 'not_found')
    } catch (error) {
      state.stats.failed += 1
      state.error = String(error?.message ?? error)
      if (!res.headersSent) {
        /* An upstream refusal is the pool's problem, not a bug in the router: say so. */
        const upstreamStatus = error?.upstreamStatus
        const explicit = Number.isInteger(error?.xiomStatus) ? error.xiomStatus : null
        const code = explicit ?? (upstreamStatus === 429 ? 429 : (upstreamStatus !== undefined ? 502 : 500))
        const type = error?.xiomType ?? (upstreamStatus !== undefined ? 'upstream_error' : 'internal_error')
        openaiError(res, code, state.error, type)
      } else res.end()
    }
  }

  return {
    state,
    probe,
    listModels,
    /** Advisory UI summary only: the same hard filters and budget guardrails as live alias routing. */
    async taskCardSummary() {
      const doc = routingDoc() ?? {}
      const globallyEnabled = doc.features?.intentAliases !== false
      const candidates = await enumerateCandidates()
      return INTENT_ALIASES.map((alias) => {
        const aliasId = 'xiom/' + alias
        const config = doc.aliases?.[aliasId] ?? {}
        if (!globallyEnabled || config.enabled === false) {
          return { alias: aliasId, enabled: false, routeCount: 0, health: 'disabled', lastSuccessAt: null }
        }
        const plan = planAliasCandidates(candidates, {
          alias, guardrails: guardrailsFor(alias, ''), aliasConfig: config,
          needsTools: alias === 'coding', needsVision: alias === 'vision',
        })
        const ranked = plan.ranked
        const successes = ranked.map((candidate) => Number(candidate.lastOkAt ?? 0)).filter((at) => Number.isFinite(at) && at > 0)
        const health = ranked.length === 0 ? 'unavailable'
          : ranked.some((candidate) => candidate.healthState === 'ok') ? 'healthy'
            : ranked.some((candidate) => candidate.healthState === 'failing') ? 'degraded' : 'unknown'
        return { alias: aliasId, enabled: true, routeCount: ranked.length, health,
          lastSuccessAt: successes.length > 0 ? Math.max(...successes) : null }
      })
    },
    /* 最近熔断事件（新的在前），诊断排查报告读取。 */
    breakerEvents: () => breakerEvents.map((e) => ({ ...e })),
    /* 意图路由决策统计（/health 与自检面板读取同一份进程内累计）。 */
    routingStats: () => routingStatsSummary(routeStats),
    /* Nothing is claimed until the kernel agrees. The old order recorded the requested host and
       port *before* listening, so a refused port left the host believing it owned 8326: the card
       printed a dead endpoint, a retry on "the same port" was skipped as a no-op, and the reason
       was one console.warn away from invisible. The old listener is also kept until the new one
       binds, so a failed move (busy port) no longer kills a gateway that was working. */
    async start({ host = state.host, port = state.port } = {}) {
      const bind = (bindHost, bindPort) => new Promise((resolve) => {
        const next = createServer((req, res) => { void handler(req, res) })
        const failed = (error) => {
          try { next.close(() => {}) } catch { /* never listened */ }
          resolve({ opened: null, error })
        }
        next.once('error', failed)
        next.listen(bindPort, bindHost, () => { next.removeListener('error', failed); resolve({ opened: next, error: null }) })
      })
      let attempt = await bind(host, port)
      /* Same port as the one we already hold: the first bind cannot succeed, so let go and retry. */
      if (attempt.opened === null && server !== null) {
        await this.stop()
        attempt = await bind(host, port)
      }
      if (attempt.opened === null) {
        state.error = String(attempt.error?.message ?? attempt.error)
        state.errorCode = String(attempt.error?.code ?? '')
        const error = new Error(state.error)
        error.code = state.errorCode
        throw error
      }
      const previous = server
      server = attempt.opened
      state.host = host
      state.port = server.address().port
      state.error = ''
      state.errorCode = ''
      if (previous !== null) await new Promise((resolve) => previous.close(() => resolve()))
      log('gateway listening on ' + host + ':' + state.port)
      return state
    },
    async stop() {
      if (server === null) return
      const closing = server
      server = null
      await new Promise((resolve) => closing.close(() => resolve()))
    },
    setEnabled(enabled) { state.enabled = enabled },
    setKey(key) { state.key = key },
    /** Live counters per key, for the 密钥 panel: the host stores no plain text to compare. */
    keysReport() {
      const rows = []
      for (const [id, entry] of keyStats) rows.push({ id, ...entry, inFlight: inFlight.get(id) ?? 0 })
      return rows
    },
    setLimits(patch = {}) {
      if (Number.isFinite(Number(patch.maxConcurrent)) && Number(patch.maxConcurrent) >= 0) limits.maxConcurrent = Number(patch.maxConcurrent)
      if (Number.isFinite(Number(patch.perChannel)) && Number(patch.perChannel) >= 0) channelLimits.perChannel = Math.trunc(Number(patch.perChannel))
      return { maxConcurrent: limits.maxConcurrent, perChannel: channelLimits.perChannel }
    },
    limits() { return { maxConcurrent: limits.maxConcurrent, inFlight: inflightTotal(), perChannel: channelLimits.perChannel, channels: channelLoad() } },
    endpoint() { return 'http://' + state.host + ':' + state.port + '/v1' },
  }
}
