/* 一个「只有渠道故障」的假 relay：用来固化渠道熔断与非流式看门狗这两件事。
   每个模型前缀就是一个渠道（池子的真实约定：':' 之前是渠道名），所以
   dead / bad / hang / sdead 四个渠道可以各自演一种病。 */
import { createServer } from 'node:http'

const frame = (payload) => 'data: ' + JSON.stringify(payload) + '\n\n'

export const MODELS = ['fine:chat', 'dead:one', 'dead:two', 'bad:only', 'hang:one', 'sdead:one']

export async function startChannelStub() {
  const state = { hits: 0, hanging: new Set() }
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      const body = JSON.stringify({ object: 'list', data: MODELS.map((id) => ({ id, object: 'model', owned_by: 'stub' })) })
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
      const channel = model.includes(':') ? model.slice(0, model.indexOf(':')) : model

      /* 死渠道：整个 5xx。 */
      if (channel === 'dead' || channel === 'bad' || channel === 'sdead') {
        const payload = JSON.stringify({ error: { error: { message: 'upstream boom on ' + channel } } })
        res.writeHead(500, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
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
