/** Anthropic Messages ⇄ OpenAI Chat Completions.
 *
 *  Split out of gateway.mjs: this translation layer changes on its own schedule (Claude Code and
 *  Cline ship new fields far more often than the proxy core does), and the gateway file is already
 *  long enough that nobody reads it end to end.
 */
import { randomUUID } from 'node:crypto'
import { createToolCallTracker } from './tool-calls.mjs'

/* Anthropic's SSE error event carries the same type taxonomy as its JSON errors; a relay that
   answers 429 or 529 mid-stream must not be flattened to api_error, or SDK retry/backoff logic
   never triggers. */
const ANTHROPIC_ERROR_TYPES = new Map([
  [400, 'invalid_request_error'], [401, 'authentication_error'], [403, 'permission_error'],
  [404, 'not_found_error'], [413, 'request_too_large'], [429, 'rate_limit_error'],
  [503, 'overloaded_error'], [529, 'overloaded_error'],
])
export function anthropicErrorTypeOf(status) {
  return ANTHROPIC_ERROR_TYPES.get(Number(status)) ?? 'api_error'
}

/* Everything this layer touches in the host gateway is passed in, explicitly: no hidden closure
   state, so a change here can only break the protocol it owns. */
export function createAnthropicTranslator(deps) {
  const { anthropicError, json, chatOnce, chatStream, dualTool, mergeFragment, anthropicThinkingEffort, state, executeAlias, resolveIntentAlias, aliasError, setAliasHeaders } = deps
  /*
   * Anthropic's wire differs from OpenAI's in four places that matter here: system is a
   * top-level field, content is always a block array, tools carry input_schema instead of
   * parameters, and tool results travel as user-side blocks rather than tool messages. Claude
   * Code and Cline speak exactly this, so XIOM translates instead of making users install a
   * proxy shim (claude-code-router / LiteLLM) in between.
   */

  function anthropicResultText(content) {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return String(content ?? '')
    return content.map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join('\n')
  }

  function anthropicImage(block) {
    const source = block?.source
    if (source == null || typeof source !== 'object') return undefined
    if (source.type === 'base64' && typeof source.data === 'string') {
      const media = typeof source.media_type === 'string' ? source.media_type : 'image/png'
      return { type: 'image_url', image_url: { url: 'data:' + media + ';base64,' + source.data } }
    }
    if (source.type === 'url' && typeof source.url === 'string') return { type: 'image_url', image_url: { url: source.url } }
    return undefined
  }

  function anthropicToolsToChat(tools) {
    if (!Array.isArray(tools)) return undefined
    const out = tools.filter((tool) => typeof tool?.name === 'string' && tool.name !== '').map((tool) => dualTool({
      type: 'function',
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      parameters: tool.input_schema != null && typeof tool.input_schema === 'object' ? tool.input_schema : { type: 'object', properties: {} },
    }))
    return out.length === 0 ? undefined : out
  }

  function anthropicToolChoice(choice) {
    if (choice == null) return undefined
    if (typeof choice === 'string') return choice
    if (choice.type === 'auto') return 'auto'
    if (choice.type === 'any') return 'required'
    if (choice.type === 'none') return 'none'
    if (choice.type === 'tool' && typeof choice.name === 'string') return { type: 'function', function: { name: choice.name } }
    return undefined
  }

  function requestFromAnthropic(body) {
    const messages = []
    const system = typeof body.system === 'string'
      ? body.system
      : Array.isArray(body.system)
        ? body.system.map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).filter((text) => text !== '').join('\n\n')
        : ''
    if (system !== '') messages.push({ role: 'system', content: system })
    for (const message of Array.isArray(body.messages) ? body.messages : []) {
      const role = message?.role === 'assistant' ? 'assistant' : 'user'
      const content = message?.content
      if (typeof content === 'string') { messages.push({ role, content }); continue }
      if (!Array.isArray(content)) continue
      const parts = []
      const calls = []
      const results = []
      for (const block of content) {
        if (typeof block === 'string') { parts.push({ type: 'text', text: block }); continue }
        if (block?.type === 'text' && typeof block.text === 'string') { parts.push({ type: 'text', text: block.text }); continue }
        if (block?.type === 'image') { const image = anthropicImage(block); if (image !== undefined) parts.push(image); continue }
        if (block?.type === 'tool_use') {
          calls.push({ id: block.id != null ? String(block.id) : 'call_' + randomUUID().replace(/-/g, '').slice(0, 24), type: 'function',
            function: { name: typeof block.name === 'string' ? block.name : '', arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}) } })
          continue
        }
        if (block?.type === 'tool_result') { results.push({ role: 'tool', tool_call_id: block.tool_use_id != null ? String(block.tool_use_id) : '', content: anthropicResultText(block.content) }); continue }
        /* thinking / redacted_thinking / document: nothing the chat wire can carry. */
      }
      if (role === 'assistant') {
        const text = parts.filter((part) => part.type === 'text').map((part) => part.text).join('')
        if (text === '' && calls.length === 0) continue
        const composed = { role: 'assistant', content: text }
        if (calls.length > 0) composed.tool_calls = calls
        messages.push(composed)
        continue
      }
      /* A user turn mixes tool results with fresh words; chat wants the results first, and the
         model must see them in that order. */
      for (const result of results) messages.push(result)
      if (parts.length > 0) messages.push({ role: 'user', content: parts })
    }
    const chat = { model: body.model, messages }
    if (typeof body.max_tokens === 'number') chat.max_tokens = body.max_tokens
    if (typeof body.temperature === 'number') chat.temperature = body.temperature
    if (typeof body.top_p === 'number') chat.top_p = body.top_p
    /* top_k has no chat/completions equivalent; dropping it is the only lossless-ish option. */
    if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) chat.stop = body.stop_sequences
    if (typeof body.metadata?.user_id === 'string') chat.user = body.metadata.user_id
    const tools = anthropicToolsToChat(body.tools)
    if (tools !== undefined) chat.tools = tools
    const choice = anthropicToolChoice(body.tool_choice)
    if (choice !== undefined) chat.tool_choice = choice
    if (body.disable_parallel_tool_use === true) chat.parallel_tool_calls = false
    /* Claude Code asks for thinking with budget_tokens; the pool speaks reasoning_effort. */
    const effort = anthropicThinkingEffort(body.thinking)
    if (effort !== undefined) chat.reasoning_effort = effort
    return chat
  }

  function anthropicStopReason(finish, sawTool) {
    if (sawTool === true) return 'tool_use'
    if (finish === 'length') return 'max_tokens'
    if (finish === 'stop_sequence') return 'stop_sequence'
    return 'end_turn'
  }

  function anthropicCallId(id) {
    const text = typeof id === 'string' ? id : ''
    return text.startsWith('toolu_') ? text : 'toolu_' + (text !== '' ? text.replace(/[^A-Za-z0-9]/g, '').slice(0, 24) : randomUUID().replace(/-/g, '').slice(0, 24))
  }

  function anthropicArguments(raw) {
    if (raw == null || raw === '') return {}
    if (typeof raw === 'object') return raw
    try { const parsed = JSON.parse(String(raw)); return parsed != null && typeof parsed === 'object' ? parsed : {} } catch { return {} }
  }

  /* Anthropic 客户端按 cache_read_input_tokens / cache_creation_input_tokens 统计 Prompt Caching 命中；
     上游 chat/completions 把它们放在 prompt_tokens_details.cached_tokens 或顶层同名字段里，这里统一映射，
     不把缓存命中悄悄算成「全部新输入」。 */
  function anthropicUsage(raw) {
    const u = raw && typeof raw === 'object' ? raw : {}
    const details = (u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object') ? u.prompt_tokens_details : {}
    const cached = Number(details.cached_tokens ?? u.cache_read_input_tokens ?? u.prompt_cache_hit_tokens ?? 0)
    const created = Number(u.cache_creation_input_tokens ?? details.cache_creation_tokens ?? 0)
    return {
      input_tokens: Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0,
      output_tokens: Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0,
      cache_read_input_tokens: Number.isFinite(cached) && cached > 0 ? Math.round(cached) : 0,
      cache_creation_input_tokens: Number.isFinite(created) && created > 0 ? Math.round(created) : 0,
    }
  }
  function responseFromChat(completion, body, id, selectedModel = null) {
    const choice = completion?.choices?.[0]
    const message = choice?.message ?? {}
    let text = typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content) ? message.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('') : ''
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
    /* Reasoning-only channels leave content empty; hand the reasoning back rather than "". */
    if (text === '' && calls.length === 0 && typeof message.reasoning_content === 'string') text = message.reasoning_content
    const content = []
    if (text !== '') content.push({ type: 'text', text })
    for (const call of calls) {
      content.push({ type: 'tool_use', id: anthropicCallId(call?.id), name: typeof call?.function?.name === 'string' ? call.function.name : '', input: anthropicArguments(call?.function?.arguments) })
    }
    /* Anthropic always returns at least one block; an empty answer becomes empty text. */
    if (content.length === 0) content.push({ type: 'text', text: '' })
    return {
      id, type: 'message', role: 'assistant', model: selectedModel ?? body.model, content,
      stop_reason: anthropicStopReason(choice?.finish_reason, calls.length > 0),
      stop_sequence: null,
      usage: anthropicUsage(completion?.usage),
    }
  }

  /*
   * Streaming. Anthropic's SSE is event-typed and index-based: every content block is opened,
   * streamed with deltas and closed by index, then one message_delta carries stop_reason and
   * usage. Clients (and the official SDKs) refuse a stream that skips the close or the stop.
   */
  function streamController(res, body, id) {
    let started = false
    let selectedModel = body.model
    const send = (event, payload) => { try { res.write('event: ' + event + '\ndata: ' + JSON.stringify({ type: event, ...payload }) + '\n\n') } catch { /* client gone */ } }
    let beat = null
    const start = (model = body.model) => {
      if (started) return
      started = true
      selectedModel = model
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' })
      /* A silent slow channel otherwise looks like a dropped connection mid-tool-call. */
      beat = setInterval(() => send('ping', {}), 15000)
      send('message_start', { message: { id, type: 'message', role: 'assistant', model: selectedModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })
    }
    let nextIndex = 0
    let emitted = 0
    let textBlock = null
    /* Keyed by tracker slot object, not by upstream index: relays that stamp every parallel
       call with index:0 would otherwise merge two tool_use blocks into one (see tool-calls.mjs). */
    const tracker = createToolCallTracker()
    const toolBlocks = new Map()
    let sawTool = false
    let finishReason
    let usage = null
    let reasoning = ''
    const closeText = () => { if (textBlock !== null) { send('content_block_stop', { index: textBlock.index }); textBlock = null } }
    const openText = () => {
      if (textBlock !== null) return textBlock
      closeText()
      textBlock = { index: nextIndex++ }
      emitted += 1
      send('content_block_start', { index: textBlock.index, content_block: { type: 'text', text: '' } })
      return textBlock
    }
    let settled = false
    const settle = (error, status = undefined) => {
      /* finish and fail can both arrive from a relay that sends [DONE] and then errors; a second
         settle would append a message_stop or error frame after the stream already closed. */
      if (settled) return
      settled = true
      start(selectedModel)
      if (beat !== null) clearInterval(beat)
      if (error !== undefined) {
        const code = Number.isInteger(status) ? status : (error?.xiomStatus ?? error?.upstreamStatus)
        send('error', { error: { type: anthropicErrorTypeOf(code), message: String(error?.message ?? error), code: 'upstream_error', requestId: String(res.xiomRequestId ?? '') } })
        res.end()
        return
      }
      closeText()
      /* A model can burn its whole budget on reasoning and never emit text; Anthropic clients still
         expect a well-formed message, so give them one empty text block rather than none. */
      if (emitted === 0) {
        /* Reasoning-only channels stream nothing but reasoning_content; return it as text
           instead of handing the client an empty assistant turn. */
        const index = nextIndex++
        send('content_block_start', { index, content_block: { type: 'text', text: '' } })
        if (reasoning !== '') send('content_block_delta', { index, delta: { type: 'text_delta', text: reasoning } })
        send('content_block_stop', { index })
      }
      const open = [...toolBlocks.values()].filter((state) => state.started).sort((left, right) => left.index - right.index)
      for (const state of open) send('content_block_stop', { index: state.index })
      send('message_delta', {
        delta: { stop_reason: anthropicStopReason(finishReason, sawTool), stop_sequence: null },
        usage: anthropicUsage(usage),
      })
      send('message_stop', {})
      res.end()
    }
    const onEvent = (event) => {
      if (settled) return
      if (event?.usage) usage = event.usage
      const choice = event?.choices?.[0]
      if (choice?.finish_reason != null) finishReason = choice.finish_reason
      const delta = choice?.delta
      if (delta === undefined) return
      const piece = typeof delta.content === 'string' ? delta.content : ''
      if (piece !== '') {
        const target = openText()
        send('content_block_delta', { index: target.index, delta: { type: 'text_delta', text: piece } })
      }
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
      if (Array.isArray(delta.tool_calls)) {
        for (const incoming of delta.tool_calls) {
          const { slot, fresh } = tracker.absorb(incoming)
          let state = toolBlocks.get(slot)
          if (state === undefined) {
            state = { index: -1, id: anthropicCallId(slot.id), name: '', arguments: '', started: false }
            toolBlocks.set(slot, state)
          }
          if (state.started === false && slot.id !== '') state.id = anthropicCallId(slot.id)
          state.name = slot.name
          /* content_block_start must carry the name, so the block opens on the first named chunk. */
          if (state.started === false && state.name !== '') {
            closeText()
            state.started = true
            sawTool = true
            state.index = nextIndex++
            emitted += 1
            send('content_block_start', { index: state.index, content_block: { type: 'tool_use', id: state.id, name: state.name, input: {} } })
            /* Whatever arguments the tracker already holds ride along with the opening frame; the
               per-frame delta below only carries what is genuinely new after the block is open. */
            state.arguments = slot.arguments
            if (state.arguments !== '') send('content_block_delta', { index: state.index, delta: { type: 'input_json_delta', partial_json: state.arguments } })
          } else if (state.started === true && fresh !== '') {
            state.arguments = slot.arguments
            send('content_block_delta', { index: state.index, delta: { type: 'input_json_delta', partial_json: fresh } })
          }
        }
      }
    }
    return { start, onEvent, finish: () => settle(), fail: (error, status) => settle(error, status), get started() { return started } }
  }
  function streamFromChat(res, chat, body, id) {
    const controller = streamController(res, body, id)
    controller.start(body.model)
    chatStream(chat, controller.onEvent, controller.finish, controller.fail, res)
  }

  async function handleMessages(res, body, identity = null) {
    if (!Array.isArray(body?.messages) || body.messages.length === 0) {
      state.stats.failed += 1
      return anthropicError(res, 400, 'body.messages must be a non-empty array of { role, content }')
    }
    if (typeof body.model !== 'string' || body.model === '') {
      state.stats.failed += 1
      return anthropicError(res, 400, 'body.model is required')
    }
    const chat = requestFromAnthropic(body)
    const id = 'msg_' + randomUUID().replace(/-/g, '').slice(0, 24)
    const aliasName = typeof resolveIntentAlias === 'function' ? resolveIntentAlias(body.model) : null
    if (typeof body.model === 'string' && body.model.startsWith('xiom/') && aliasName === null) {
      state.stats.failed += 1
      return anthropicError(res, 404, 'unknown intent alias ' + body.model + '; use xiom/auto, xiom/coding, xiom/fast, xiom/cheap, xiom/subscription or xiom/free', 'not_found_error', 'model_not_found')
    }
    if (aliasName !== null && typeof executeAlias === 'function') {
      const session = { user: typeof body.metadata?.user_id === 'string' ? body.metadata.user_id : '' }
      if (body.stream !== true) {
        const outcome = await executeAlias({ res, body: { ...chat, stream: false }, alias: aliasName, identity, session, sink: { mode: 'collect' } })
        if (!outcome.ok) {
          if (typeof aliasError === 'function' && ['no_candidate','budget_exceeded','quota_unavailable','risk_excluded','all_cooling_down','price_unknown','alias_disabled'].includes(outcome.error.code)) {
            return aliasError(res, 'anthropic', outcome.error.code, outcome.error.message)
          }
          return anthropicError(res, outcome.error.status, outcome.error.message, outcome.error.status === 429 ? 'rate_limit_error' : 'api_error', outcome.error.code)
        }
        setAliasHeaders?.(res, outcome.candidate)
        return json(res, 200, responseFromChat(outcome.completion, body, id, outcome.candidate.id))
      }
      const controller = streamController(res, body, id)
      const outcome = await executeAlias({ res, body: { ...chat, stream: true }, alias: aliasName, identity, session,
        sink: { mode: 'collect', onCommit: (candidate) => controller.start(candidate.id), onEvent: controller.onEvent } })
      if (!outcome.ok) {
        if (!controller.started) {
          if (typeof aliasError === 'function' && ['no_candidate','budget_exceeded','quota_unavailable','risk_excluded','all_cooling_down','price_unknown','alias_disabled'].includes(outcome.error.code)) {
            return aliasError(res, 'anthropic', outcome.error.code, outcome.error.message)
          }
          return anthropicError(res, outcome.error.status, outcome.error.message, outcome.error.status === 429 ? 'rate_limit_error' : 'api_error', outcome.error.code)
        }
        return controller.fail(new Error(outcome.error.message), outcome.error.status)
      }
      if (!controller.started) controller.start(outcome.candidate.id)
      if (outcome.interrupted) return controller.fail(new Error(outcome.message || 'stream interrupted'))
      return controller.finish()
    }
    if (body.stream !== true) {
      let completion
      try { completion = await chatOnce(chat, res) } catch (error) {
        state.stats.failed += 1
        state.error = String(error?.message ?? error)
        const explicit = Number.isInteger(error?.xiomStatus) ? error.xiomStatus : null
        const status = explicit ?? (error?.upstreamStatus === 429 ? 429 : 502)
        return anthropicError(res, status, state.error, anthropicErrorTypeOf(status))
      }
      return json(res, 200, responseFromChat(completion, body, id))
    }
    streamFromChat(res, chat, body, id)
    return undefined
  }
  return { handleMessages, requestFromAnthropic, responseFromChat, streamFromChat }
}
