/* 一个「只有渠道故障」的假 relay：用来固化渠道熔断与非流式看门狗这两件事。
   每个模型前缀就是一个渠道（池子的真实约定：':' 之前是渠道名），所以
   dead / bad / hang / sdead 四个渠道可以各自演一种病。 */
import { createServer } from 'node:http'

const frame = (payload) => 'data: ' + JSON.stringify(payload) + '\n\n'

export const MODELS = ['fine:chat', 'dead:one', 'dead:two', 'bad:only', 'hang:one', 'sdead:one', 'reject:one', 'reject:two',
  /* 瞬时故障：第一次 5xx，之后正常 —— 用来固化「客户端不该看见一次闪烁的 502」。 */
  'flaky:one', 'sflaky:one']

/* M2 扩展 + M5 044 补齐: script 按模型给可编程行为序列, 每调用消费一步,
   最后一步重复。step: {status, message, errorCode, errorType, headers,
   content, chunks:[..], chunkDelayMs, disconnectAfterFirst,
   disconnectAfterChunks, delayMs, hang, usage (null=不回 usage),
   toolCalls, finishReason}。state.calls[model] 计数供负向断言
   (付费 stub 调用=0); callsFor/noCalls 是同一计数的读法, 不另记一份。 */
export const callsFor = (state, model) => state?.calls?.[model] ?? 0
export const noCalls = (state, models) => (Array.isArray(models) ? models : [models])
  .filter((m) => callsFor(state, m) !== 0)
export async function startChannelStub({ models = MODELS, script = {} } = {}) {
  const state = { hits: 0, hanging: new Set(), calls: {}, bodies: [], resetCalls() { state.calls = {}; state.bodies = []; state.hits = 0 } }
  const cursors = {}
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      const body = JSON.stringify({ object: 'list', data: models.map((id) => ({ id, object: 'model', owned_by: 'stub' })) })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      return res.end(body)
    }
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      state.hits += 1
      let body = {}
      try { body = JSON.parse(raw === '' ? '{}' : raw) } catch { body = {} }
      const model = String(body.model ?? '')
      state.calls[model] = (state.calls[model] ?? 0) + 1
      state.bodies.push(body)
      const steps = script[model]
      if (steps !== undefined) {
        const list = Array.isArray(steps) ? steps : [steps]
        const at = Math.min(cursors[model] ?? 0, list.length - 1)
        cursors[model] = (cursors[model] ?? 0) + 1
        const step = list[at] ?? {}
        const run = () => {
          if (step.hang === true) { state.hanging.add(res.socket); return }
          if (Number(step.status) >= 400) {
            const payload = JSON.stringify({ error: { message: step.message ?? ('scripted ' + step.status + ' on ' + model), type: step.errorType ?? 'upstream_error', code: step.errorCode ?? 'upstream_error' } })
            res.writeHead(Number(step.status), { 'content-type': 'application/json', ...(step.headers ?? {}) })
            return res.end(payload)
          }
          if (body.stream === true) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
            const pieces = Array.isArray(step.chunks) && step.chunks.length > 0 ? step.chunks : [step.content ?? '好的']
            let i = 0
            const writeNext = () => {
              if (res.writableEnded || res.destroyed) return
              if (i < pieces.length) {
                const delta = Array.isArray(step.toolCalls) && i === 0
                  ? { content: pieces[i], tool_calls: step.toolCalls } : { content: pieces[i] }
                res.write(frame({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: null }] }))
                i += 1
                const cutAfter = step.disconnectAfterFirst === true ? 1 : Number(step.disconnectAfterChunks)
                if (Number.isFinite(cutAfter) && cutAfter > 0 && i >= cutAfter) { setTimeout(() => res.socket?.destroy(), 40); return }
                setTimeout(writeNext, Number(step.chunkDelayMs ?? 5))
                return
              }
              res.write(frame({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: step.finishReason ?? (Array.isArray(step.toolCalls) ? 'tool_calls' : 'stop') }],
                ...(step.usage === null ? {} : { usage: step.usage ?? { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }) }))
              res.write('data: [DONE]\n\n')
              res.end()
            }
            return writeNext()
          }
          const payload = JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion', created: 1700000000, model,
            choices: [{ index: 0, message: { role: 'assistant', content: step.content ?? '好的',
              ...(Array.isArray(step.toolCalls) ? { tool_calls: step.toolCalls } : {}) },
              finish_reason: step.finishReason ?? (Array.isArray(step.toolCalls) ? 'tool_calls' : 'stop') }],
            ...(step.usage === null ? {} : { usage: step.usage ?? { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }) })
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
          return res.end(payload)
        }
        if (Number(step.delayMs) > 0) setTimeout(run, Number(step.delayMs))
        else run()
        return
      }
      const channel = model.includes(':') ? model.slice(0, model.indexOf(':')) : model

      /* 死渠道：整个 5xx。 */
      if (channel === 'dead' || channel === 'bad' || channel === 'sdead') {
        const payload = JSON.stringify({ error: { error: { message: 'upstream boom on ' + channel } } })
        res.writeHead(500, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
        return res.end(payload)
      }
      /* 瞬时故障渠道：脚本没写时也先坏一次，之后正常（重发测试用）。 */
      if (channel === 'flaky' || channel === 'sflaky') {
        if ((cursors['__flaky_' + channel] ?? 0) === 0) {
          cursors['__flaky_' + channel] = 1
          const payload = JSON.stringify({ error: { message: 'upstream hiccup on ' + channel, type: 'upstream_error' } })
          res.writeHead(502, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
          return res.end(payload)
        }
      }
      /* 端点级拒绝：账号是好的，这层上游接口整片不服务（trae 的现场形态，48 字节 JSON）。 */
      if (channel === 'reject') {
        const payload = JSON.stringify({ code: 4011, message: 'access_rejected [U002]' })
        res.writeHead(403, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
        return res.end(payload)
      }
      /* 挂着不回的渠道：连响应头都不发，正是 loomy 那次的症状。 */
      if (channel === 'hang') {
        state.hanging.add(res.socket)
        return
      }
      if (body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        res.write(frame({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', model: 'stub', choices: [{ index: 0, delta: { content: '好的' }, finish_reason: null }] }))
        res.write(frame({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', model: 'stub', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }))
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      const payload = JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion', created: 1700000000, model: 'stub',
        choices: [{ index: 0, message: { role: 'assistant', content: '好的' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
      res.end(payload)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    state,
    close: () => new Promise((resolve) => {
      for (const socket of state.hanging) { try { socket.destroy() } catch { /* gone */ } }
      server.close(() => resolve())
    }),
  }
}
