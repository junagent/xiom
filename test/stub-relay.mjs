/* 一个「假账号池 relay」：只做契约测试需要的那几种行为，但刻意保留真实的怪癖——
   工具调用的每一帧都重复发完整 name、只回推理内容的渠道、上游把错误套成两层 JSON。
   另外它遵守 stream 开关：stream:true 回 SSE，stream:false 回一份 JSON。 */
import { createServer } from 'node:http'

const frame = (payload) => 'data: ' + JSON.stringify(payload) + '\n\n'
const chunk = (delta, finish = null) => ({
  id: 'chatcmpl-stub', object: 'chat.completion.chunk', model: 'stub',
  choices: [{ index: 0, delta, finish_reason: finish }],
})
const tail = (finish = 'stop') => frame({
  id: 'chatcmpl-stub', object: 'chat.completion.chunk', model: 'stub',
  choices: [{ index: 0, delta: {}, finish_reason: finish }],
  usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
})
/* 有些渠道会把「缓存命中」与「推理 token」放在嵌套对象里，账本要能把它们取出来。 */
const detailUsage = {
  prompt_tokens: 7, completion_tokens: 3, total_tokens: 10,
  prompt_tokens_details: { cached_tokens: 4 },
  completion_tokens_details: { reasoning_tokens: 2 },
}
const completion = (message, finish = 'stop') => ({
  id: 'chatcmpl-stub', object: 'chat.completion', created: 1700000000, model: 'stub',
  choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }],
  usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
})

/* M5 044: 可选 script 与 channel-stub 同口径 (状态序列/延迟/usage:null/
   流式分块/首块后断流/hang/toolCalls), 默认无 script 时行为与旧版一致。
   state.calls[model] 计数供负向断言。 */
export async function startStubRelay({ script = {}, models: extraModels = [] } = {}) {
  const state = { hits: 0, aborted: 0, bodies: [], calls: {}, hanging: new Set(), models: ['stub:chat', 'stub:tools', 'stub:parallel', 'stub:think', 'stub:slow', 'stub:cached', ...extraModels, ...Object.keys(script)] }
  const cursors = {}
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      const body = JSON.stringify({ object: 'list', data: state.models.map((id) => ({ id, object: 'model', owned_by: 'stub' })) })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      return res.end(body)
    }
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', async () => {
      if (req.url !== '/v1/chat/completions') {
        const body = JSON.stringify({ error: { message: req.url + ' is not a path this relay forwards', type: 'relay_no_route', code: 'relay_no_route' } })
        res.writeHead(404, { 'content-type': 'application/json' })
        return res.end(body)
      }
      state.hits += 1
      let body = {}
      try { body = JSON.parse(raw === '' ? '{}' : raw) } catch { body = {} }
      const model = String(body.model ?? '')
      state.calls[model] = (state.calls[model] ?? 0) + 1
      state.bodies.push(body)
      if (script[model] !== undefined) {
        const list = Array.isArray(script[model]) ? script[model] : [script[model]]
        const at = Math.min(cursors[model] ?? 0, list.length - 1)
        cursors[model] = (cursors[model] ?? 0) + 1
        const step = list[at] ?? {}
        const run = async () => {
          if (step.hang === true) { state.hanging.add(res.socket); return }
          if (Number(step.status) >= 400) {
            const payload = JSON.stringify({ error: { message: step.message ?? ('scripted ' + step.status + ' on ' + model), type: step.errorType ?? 'upstream_error', code: step.errorCode ?? 'upstream_error' } })
            res.writeHead(Number(step.status), { 'content-type': 'application/json', ...(step.headers ?? {}) })
            return res.end(payload)
          }
          const usage = step.usage === null ? null : (step.usage ?? { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 })
          const finish = step.finishReason ?? (Array.isArray(step.toolCalls) ? 'tool_calls' : 'stop')
          if (body.stream !== true) {
            const payload = JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion', created: 1700000000, model,
              choices: [{ index: 0, message: { role: 'assistant', content: step.content ?? '契约测试通过',
                ...(Array.isArray(step.toolCalls) ? { tool_calls: step.toolCalls } : {}) }, finish_reason: finish }],
              ...(usage === null ? {} : { usage }) })
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
            return res.end(payload)
          }
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
          const pieces = Array.isArray(step.chunks) && step.chunks.length > 0 ? step.chunks : [step.content ?? '契约测试通过']
          for (let i = 0; i < pieces.length; i += 1) {
            const delta = Array.isArray(step.toolCalls) && i === 0
              ? { content: pieces[i], tool_calls: step.toolCalls } : { content: pieces[i], tool_calls: [] }
            res.write(frame({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: null }] }))
            const cutAfter = step.disconnectAfterFirst === true ? 1 : Number(step.disconnectAfterChunks)
            if (Number.isFinite(cutAfter) && cutAfter > 0 && i + 1 >= cutAfter) {
              setTimeout(() => res.socket?.destroy(), 40); return
            }
            if (Number(step.chunkDelayMs) > 0) await new Promise((r) => setTimeout(r, Number(step.chunkDelayMs)))
          }
          res.write(frame({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', model,
            choices: [{ index: 0, delta: {}, finish_reason: finish }], ...(usage === null ? {} : { usage }) }))
          res.write('data: [DONE]\n\n')
          res.end()
        }
        if (Number(step.delayMs) > 0) setTimeout(run, Number(step.delayMs)); else run()
        return
      }
      const streaming = body.stream === true
      res.on('close', () => { if (!res.writableEnded) state.aborted += 1 })

      if (model === 'stub:missing') {
        /* 上游就是这样套两层 JSON 的：网关必须剥成一句人话。 */
        const body400 = JSON.stringify({ error: { error: { message: 'model [stub:missing] service info not found' } } })
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(body400)
      }

      if (model === 'stub:tagged') {
        /* 上游只在错误串里点名「是哪个账号坏的」，这是唯一的账号级归因，账本要把它留下来。 */
        const payload = JSON.stringify({ error: { message: 'buddy upstream client (http 400) after 1 account(s) [wjx1640@example.com#aa11bb22]: quota exhausted' } })
        res.writeHead(400, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
        return res.end(payload)
      }

      if (model === 'stub:toolong') {
        /* 超窗的错误只写在 error.message 里，而且各家措辞不同——网关要翻成人话，原文留着。 */
        const payload = JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens. However, your messages resulted in 12000 tokens." } })
        res.writeHead(400, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
        return res.end(payload)
      }
      const toolCalls = [{ index: 0, id: 'chatcmpl-tool-abc', type: 'function', function: { name: 'read_file', arguments: '{"path":"C:/tmp/h.txt"}' } }]
      /* trae 与 minimax 的中转给并行调用的每一帧都盖 index:0（只有 id 不同），重复发完整 name；
         网关必须按 id 拆成两个调用，不能被 index 骗着拼成一个。 */
      const parallelCalls = [
        { index: 0, id: 'call_00_pw', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } },
        { index: 0, id: 'call_01_tm', type: 'function', function: { name: 'get_time', arguments: '{"city":"北京"}' } },
      ]
      if (!streaming) {
        if (model === 'stub:cached') {
          const payload = JSON.stringify({ id: 'chatcmpl-stub', object: 'chat.completion', created: 1700000000, model: 'stub',
            choices: [{ index: 0, message: { role: 'assistant', content: '缓存与推理都上报了' }, finish_reason: 'stop' }], usage: detailUsage })
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
          return res.end(payload)
        }
        const answer = model === 'stub:tools'
          ? completion({ content: '', tool_calls: toolCalls }, 'tool_calls')
          : model === 'stub:parallel'
            ? completion({ content: '', tool_calls: parallelCalls }, 'tool_calls')
          : model === 'stub:think'
            ? completion({ content: '', reasoning_content: '先想一想，答案是四十二' })
            : completion({ content: '契约测试通过' })
        const payload = JSON.stringify(answer)
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
        return res.end(payload)
      }

      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const write = (s) => { if (!res.writableEnded) res.write(s) }
      const wait = (ms) => new Promise((r) => setTimeout(r, ms))

      if (model === 'stub:tools') {
        /* 三帧，每帧都把完整 name 再发一遍（trae 就是这样），不修就会拼成 read_fileread_file。 */
        write(frame(chunk({ tool_calls: [{ index: 0, id: 'chatcmpl-tool-abc', type: 'function', function: { name: 'read_file', arguments: '' } }] })))
        await wait(30)
        write(frame(chunk({ tool_calls: [{ index: 0, type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] })))
        await wait(30)
        write(frame(chunk({ tool_calls: [{ index: 0, type: 'function', function: { name: 'read_file', arguments: '{"path":"C:/tmp/h.txt"}' } }] })))
        await wait(30)
        write(tail('tool_calls'))
        write('data: [DONE]\n\n')
        return res.end()
      }
      if (model === 'stub:parallel') {
        const call = (id, name, args) => frame(chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] }))
        write(call('call_00_pw', 'get_weather', ''))
        await wait(15)
        write(call('call_00_pw', 'get_weather', '{"city":'))
        await wait(15)
        write(call('call_01_tm', 'get_time', ''))
        await wait(15)
        write(call('call_01_tm', 'get_time', '{"city":'))
        await wait(15)
        write(call('call_00_pw', 'get_weather', '{"city":"北京"}'))
        write(call('call_01_tm', 'get_time', '{"city":"北京"}'))
        await wait(15)
        write(tail('tool_calls'))
        write('data: [DONE]\n\n')
        return res.end()
      }
      if (model === 'stub:think') {
        write(frame(chunk({ reasoning_content: '先想一想', tool_calls: [] })))
        await wait(20)
        write(frame(chunk({ reasoning_content: '，答案是四十二', tool_calls: [] })))
        await wait(20)
        write(tail('stop'))
        write('data: [DONE]\n\n')
        return res.end()
      }
      if (model === 'stub:cached') {
        write(frame(chunk({ content: '缓存与推理都上报了', tool_calls: [] })))
        await wait(20)
        write(frame({
          id: 'chatcmpl-stub', object: 'chat.completion.chunk', model: 'stub',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: detailUsage,
        }))
        write('data: [DONE]\n\n')
        return res.end()
      }
      if (model === 'stub:slow') {
        for (const piece of ['慢', '慢', '地', '回', '答']) {
          write(frame(chunk({ content: piece, tool_calls: [] })))
          await wait(200)
        }
        write(tail('stop'))
        write('data: [DONE]\n\n')
        return res.end()
      }
      write(frame(chunk({ content: '契约', tool_calls: [] })))
      await wait(20)
      write(frame(chunk({ content: '测试通过', tool_calls: [] })))
      await wait(20)
      write(tail('stop'))
      write('data: [DONE]\n\n')
      res.end()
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
