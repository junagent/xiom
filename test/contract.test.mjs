/**
 * 协议契约测试：把验收时手点的那 10 项回归固化下来。
 *
 * 不碰账号池、不联网、不写用户目录：一个脚本化的假 relay（test/stub-relay.mjs）
 * 顶替上游，真 gateway 由本文件在 127.0.0.1:0 上起。跑 `npm test` 即可。
 *
 * 盯的是「我们这一层」的契约：协议形状、翻译、兜底，以及踩过的坑
 * （relay 每帧重复工具名、只回推理内容、客户端断开要中止上游）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { createHash } from 'node:crypto'
import { createGateway } from '../gateway.mjs'
import { startStubRelay } from './stub-relay.mjs'

const MASTER_KEY = 'contract-master-key'
const extraKeys = []

const stub = await startStubRelay()
const keys = extraKeys
const gateway = createGateway({
  upstreamBase: 'http://127.0.0.1:' + stub.port,
  upstreamKey: () => 'relay-secret',
  getKey: () => '',
  keys: () => keys,
  maxConcurrent: 16,
  lanAddresses: () => ['192.0.2.10'],
  log: () => {},
})
await gateway.start({ host: '127.0.0.1', port: 0 })
gateway.setKey(MASTER_KEY)
const base = 'http://127.0.0.1:' + gateway.state.port

test.after(async () => {
  await gateway.stop()
  await stub.close()
})

/** 发一个请求，收完再返回；streaming 也当整段文本收。 */
function send(path, { method = 'GET', body, key = MASTER_KEY, headers = {}, abortOnFirstChunk = false } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body)
  const head = { ...headers }
  if (payload !== null) {
    head['content-type'] = 'application/json'
    head['content-length'] = Buffer.byteLength(payload)
  }
  if (key !== null && key !== '') head.authorization = 'Bearer ' + key
  return new Promise((resolve, reject) => {
    const call = httpRequest(base + path, { method, headers: head }, (res) => {
      if (abortOnFirstChunk) {
        let killed = false
        res.on('data', () => {
          if (killed) return
          killed = true
          resolve({ status: res.statusCode, headers: res.headers, text: '(aborted)' })
          call.destroy()
        })
        res.on('end', () => { if (!killed) resolve({ status: res.statusCode, headers: res.headers, text: '' }) })
        return
      }
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed = null
        try { parsed = JSON.parse(text) } catch { parsed = null }
        resolve({ status: res.statusCode, headers: res.headers, text, json: parsed })
      })
    })
    call.on('error', reject)
    if (payload !== null) call.write(payload)
    call.end()
  })
}

/** 把 SSE 正文切成 { event, data } 序列。 */
function events(text) {
  const out = []
  for (const block of text.split('\n\n')) {
    const name = /^event:\s*(.+)$/m.exec(block)
    const payload = /^data:\s*(.+)$/m.exec(block)
    if (payload !== null) out.push({ event: name === null ? '' : name[1].trim(), data: payload[1].trim() })
  }
  return out
}
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---- 鉴权与形状 ---------------------------------------------------------------- */

test('五个协议入口在没有密钥时都是 401', async () => {
  const paths = ['/v1/models', '/v1/chat/completions', '/v1/responses', '/v1/messages', '/v1/embeddings']
  for (const path of paths) {
    const r = await send(path, { method: path === '/v1/models' ? 'GET' : 'POST', key: null, body: {} })
    assert.equal(r.status, 401, path + ' should reject a keyless call')
    assert.equal(r.json.error.type, 'invalid_api_key', path)
  }
})

test('/health 报出六个协议入口、超时与限额', async () => {
  const r = await send('/health', { key: null })
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.models, '/v1/models')
  assert.equal(r.json.responses, '/v1/responses')
  assert.equal(r.json.messages, '/v1/messages')
  assert.equal(r.json.embeddings, '/v1/embeddings')
  assert.ok(String(r.json.store).startsWith('/v1/responses/'), 'store path')
  assert.equal(typeof r.json.timeouts.firstByteMs, 'number')
  assert.equal(r.json.limits.maxConcurrent, 16)
})

test('/health 的 routingStats 记录意图路由决策：别名分布、跳过原因与错误码', async () => {
  const before = (await send('/health', { key: null })).json.routingStats
  assert.ok(before !== null && typeof before === 'object', 'routingStats 随 /health 返回')
  const t0 = before.total
  const explicit = await send('/v1/chat/completions', { method: 'POST', body: { model: 'stub:chat', messages: [{ role: 'user', content: 'hi' }] } })
  assert.equal(explicit.status, 200)
  assert.equal((await send('/health', { key: null })).json.routingStats.total, t0, '显式模型请求不计入意图路由统计')
  const alias = await send('/v1/chat/completions', { method: 'POST', body: { model: 'xiom/free', messages: [{ role: 'user', content: 'hi' }] } })
  assert.ok(alias.status === 200 || alias.status === 403 || alias.status === 503, 'alias status ' + alias.status)
  const after = (await send('/health', { key: null })).json.routingStats
  assert.equal(after.total, t0 + 1)
  const free = after.aliases.find((a) => a.alias === 'xiom/free')
  assert.ok(free !== undefined && free.requests >= 1, '按虚拟模型聚合命中次数')
  assert.equal(after.recent[0].alias, 'xiom/free')
  assert.equal(typeof after.recent[0].at, 'number')
  assert.ok(Array.isArray(after.recent[0].skipped))
  if (alias.status === 200) {
    assert.ok(after.recent[0].selectedModel !== '', '命中时记录选中模型')
    assert.equal(after.recent[0].costBasis, 'free')
  } else {
    assert.ok(after.recent[0].errorCode !== '', '拦截时记录错误码')
    assert.ok(after.recent[0].skipped.length > 0, '拦截时记录跳过原因')
    assert.ok(after.skipReasons.some((s) => s.reason !== '' && s.count >= 1), '跳过原因频次排行')
  }
  assert.ok(Array.isArray(after.topModels))
  assert.ok(Array.isArray(after.topChannels))
  assert.equal(typeof after.utilization.freeOrSubscription, 'number')
  assert.ok(after.utilization.freeOrSubscription >= 0 && after.utilization.freeOrSubscription <= 1)
  assert.equal(typeof after.since, 'number')
})

test('/v1/models 给每个模型打上健康标记', async () => {
  const all = await send('/v1/models')
  assert.equal(all.status, 200)
  assert.equal(all.json.data.length, 13) /* 6 显式 + 7 意图别名置顶 (014 + vision) */
  assert.equal(all.json.xiom.total, 13)
  assert.equal(all.json.xiom.explicitTotal, 6)
  for (const entry of all.json.data.slice(6)) assert.ok(['ok', 'unknown', 'failing', 'cooling'].includes(entry.xiom.state))
  const healthy = await send('/v1/models?healthy=1')
  assert.equal(healthy.status, 200)
  assert.ok(healthy.json.data.length >= 1)
})

/* ---- chat/completions ---------------------------------------------------------- */

test('非流式 chat 能把上游的 SSE 折叠成一个完整答复', async () => {
  const r = await send('/v1/chat/completions', { method: 'POST', body: { model: 'stub:chat', messages: [{ role: 'user', content: '你好' }] } })
  assert.equal(r.status, 200)
  assert.equal(r.json.choices[0].message.content, '契约测试通过')
  assert.equal(r.json.choices[0].finish_reason, 'stop')
  assert.ok(r.json.usage.total_tokens > 0)
})

test('流式 chat 逐帧转发并在末尾给出 [DONE]', async () => {
  const r = await send('/v1/chat/completions', { method: 'POST', body: { model: 'stub:chat', stream: true, messages: [{ role: 'user', content: '你好' }] } })
  assert.equal(r.status, 200)
  assert.match(String(r.headers['content-type']), /text\/event-stream/)
  const list = events(r.text)
  assert.ok(list.length >= 3, 'expected several frames, got ' + list.length)
  assert.equal(list[list.length - 1].data, '[DONE]')
  const text = list.map((e) => e.data).join('')
  assert.ok(text.includes('契约') && text.includes('测试通过'))
})

test('工具调用的名字不会因为上游每帧重复而拼坏', async () => {
  /* chat 这条是逐字转发，所以断言两件事：每帧的 name 都是原样一个 'read_file'（不叠加），
     以及最后那一帧的 arguments 仍是完整可解析的 JSON。 */
  const body = { model: 'stub:tools', stream: true, messages: [{ role: 'user', content: '读文件' }] }
  const r = await send('/v1/chat/completions', { method: 'POST', body })
  assert.equal(r.status, 200)
  const frames = events(r.text).filter((e) => e.data !== '[DONE]').map((e) => JSON.parse(e.data))
  /* 客户端就是这么拼的：同一 index 的 name 与 arguments 各自累加。网关现在只发增量，
     所以「每帧重复整段 name」不能再原样透出去（否则这里会拼成 read_fileread_file）。 */
  const folded = foldChatFrames(frames)
  assert.equal(folded.length, 1, 'expected exactly one tool call, got ' + JSON.stringify(folded))
  assert.equal(folded[0].name, 'read_file', '工具名不能被拼重复：' + folded[0].name)
  assert.deepEqual(JSON.parse(folded[0].arguments), { path: 'C:/tmp/h.txt' }, 'arguments：' + folded[0].arguments)
})

test('非流式工具调用（走 chatOnce 折叠）名字与参数都是干净的', async () => {
  const body = {
    model: 'stub:tools',
    input: '读 C:/tmp/h.txt',
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
  }
  const r = await send('/v1/responses', { method: 'POST', body })
  assert.equal(r.status, 200, r.text)
  const call = r.json.output.find((item) => item.type === 'function_call')
  assert.ok(call !== undefined, 'expected a function_call item in ' + r.text)
  assert.equal(call.name, 'read_file')
  assert.deepEqual(JSON.parse(call.arguments), { path: 'C:/tmp/h.txt' })
})

/* ---- 并行工具调用 ---------------------------------------------------------------
   trae 与 minimax 的中转给同一请求里的每个并行调用都盖 index:0，只有 id 不同，而且每帧重复完整
   name。按 index 归并就会把两个调用粘成一个（name 拼成 get_weatherget_time、arguments 拼成
   '{"city":"北京"}{"city":"北京"}'），客户端拿到名字不存在、参数不是 JSON 的调用，报「工具无法使用」。
   四条协议路径都要能拆成两个独立调用。 */

const PARALLEL_TOOLS_CHAT = [
  { type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } },
  { type: 'function', function: { name: 'get_time', parameters: { type: 'object', properties: { city: { type: 'string' } } } } },
]
const PARALLEL_TOOLS_ANTHROPIC = [
  { name: 'get_weather', description: '天气', input_schema: { type: 'object', properties: { city: { type: 'string' } } } },
  { name: 'get_time', description: '时间', input_schema: { type: 'object', properties: { city: { type: 'string' } } } },
]
const PARALLEL_PROMPT = '同时告诉我北京天气和时间'

/** 按 index 把流式帧拼回来：网关重新编号后一帧只带增量，客户端就是这么拼的。 */
function foldChatFrames(frames) {
  const calls = new Map()
  for (const f of frames) {
    for (const call of f.choices?.[0]?.delta?.tool_calls ?? []) {
      const slot = calls.get(call.index) ?? { id: '', name: '', arguments: '' }
      if (typeof call.id === 'string' && call.id !== '') slot.id = call.id
      if (typeof call.function?.name === 'string') slot.name += call.function.name
      if (typeof call.function?.arguments === 'string') slot.arguments += call.function.arguments
      calls.set(call.index, slot)
    }
  }
  return [...calls.entries()].sort((left, right) => left[0] - right[0]).map(([, slot]) => slot)
}

function assertTwoParallelCalls(calls, label) {
  assert.equal(calls.length, 2, label + '：期望两个独立调用，实际 ' + JSON.stringify(calls))
  const names = calls.map((c) => c.name).sort()
  assert.deepEqual(names, ['get_time', 'get_weather'], label + '：工具名被拼坏了 → ' + JSON.stringify(names))
  for (const call of calls) {
    assert.deepEqual(JSON.parse(call.arguments), { city: '北京' }, label + '：参数不是合法 JSON → ' + call.arguments)
    assert.ok(/^(call_|fc_|toolu_)/.test(String(call.id)), label + '：id 形状不对 → ' + call.id)
  }
  assert.notEqual(calls[0].id, calls[1].id, label + '：两个调用拿到了同一个 id')
  const callIds = calls.map((c) => c.call_id).filter((v) => typeof v === 'string' && v !== '')
  if (callIds.length > 0) assert.notEqual(callIds[0], callIds[1], label + '：两个调用的 call_id 相同 → ' + callIds.join('|'))
}

test('chat 流式：并行调用被中转盖成同一个 index 也要拆成两个', async () => {
  const body = { model: 'stub:parallel', stream: true, tools: PARALLEL_TOOLS_CHAT, messages: [{ role: 'user', content: PARALLEL_PROMPT }] }
  const r = await send('/v1/chat/completions', { method: 'POST', body })
  assert.equal(r.status, 200, r.text)
  const frames = events(r.text).filter((e) => e.data !== '[DONE]').map((e) => JSON.parse(e.data))
  assertTwoParallelCalls(foldChatFrames(frames), 'chat 流式')
})

test('responses 非流式：并行调用拆成两个 function_call', async () => {
  const body = { model: 'stub:parallel', input: PARALLEL_PROMPT, tools: PARALLEL_TOOLS_CHAT }
  const r = await send('/v1/responses', { method: 'POST', body })
  assert.equal(r.status, 200, r.text)
  const calls = r.json.output.filter((item) => item.type === 'function_call')
  assertTwoParallelCalls(calls, 'responses 非流式')
})

test('responses 流式：两个 output_item.added / done 各自成套', async () => {
  const body = { model: 'stub:parallel', stream: true, input: PARALLEL_PROMPT, tools: PARALLEL_TOOLS_CHAT }
  const r = await send('/v1/responses', { method: 'POST', body })
  assert.equal(r.status, 200, r.text)
  const list = events(r.text).map((e) => JSON.parse(e.data))
  const done = list.filter((e) => e.type === 'response.output_item.done' && e.item?.type === 'function_call')
  assertTwoParallelCalls(done.map((e) => e.item), 'responses 流式')
  const indices = new Set(done.map((e) => e.output_index))
  assert.equal(indices.size, 2, '两个调用占用了同一个 output_index：' + [...indices].join(','))
  const deltas = list.filter((e) => e.type === 'response.function_call_arguments.delta')
  const argumentDeltas = new Set(deltas.map((e) => e.item_id))
  assert.equal(argumentDeltas.size, 2, '参数增量只落在了一个 item 上：' + [...argumentDeltas].join(','))
})

test('messages 流式：两个 tool_use 块，input_json_delta 各归各的', async () => {
  const body = { model: 'stub:parallel', max_tokens: 64, stream: true, tools: PARALLEL_TOOLS_ANTHROPIC, messages: [{ role: 'user', content: PARALLEL_PROMPT }] }
  const r = await send('/v1/messages', { method: 'POST', body })
  assert.equal(r.status, 200, r.text)
  const blocks = new Map()
  for (const raw of events(r.text)) {
    let payload = null
    try { payload = JSON.parse(raw.data) } catch { continue }
    if (payload.type === 'content_block_start' && payload.content_block?.type === 'tool_use') {
      blocks.set(payload.index, { id: payload.content_block.id, name: payload.content_block.name, arguments: '', started: false })
    }
    const live = payload.content_block?.type === 'tool_use' ? blocks.get(payload.index) : undefined
    if (live !== undefined) live.started = true
    if (payload.type === 'content_block_delta' && payload.delta?.type === 'input_json_delta') {
      const held = blocks.get(payload.index)
      if (held !== undefined) held.arguments += payload.delta.partial_json
    }
  }
  const calls = [...blocks.values()]
  assert.equal(calls.length, 2, 'messages 流式：期望两个 tool_use 块，实际 ' + JSON.stringify(calls))
  assert.deepEqual(calls.map((c) => c.name).sort(), ['get_time', 'get_weather'], '工具名被拼坏了：' + JSON.stringify(calls.map((c) => c.name)))
  for (const call of calls) {
    assert.ok(String(call.id).startsWith('toolu_'), 'id 不是 Anthropic 形状：' + call.id)
    assert.deepEqual(JSON.parse(call.arguments), { city: '北京' }, '参数不是合法 JSON → ' + call.arguments)
  }
})

test('只回推理内容的渠道不会变成空答复', async () => {
  const r = await send('/v1/chat/completions', { method: 'POST', body: { model: 'stub:think', messages: [{ role: 'user', content: '42？' }] } })
  assert.equal(r.status, 200)
  assert.equal(r.json.choices[0].message.content, '先想一想，答案是四十二')
})

test('上游拒绝时给 502 和干净文案，不伪装成 500 内部错误', async () => {
  /* 走 responses（实现里用 chatOnce），chat 那条是逐字转发、上游的 400 会原样透出。 */
  const r = await send('/v1/responses', { method: 'POST', body: { model: 'stub:missing', input: 'x' } })
  assert.equal(r.status, 502, r.text)
  assert.equal(r.json.error.type, 'upstream_error')
  assert.ok(r.json.error.message.includes('service info not found'), 'message: ' + r.json.error.message)
  assert.ok(!r.json.error.message.includes('{"error"'), '嵌套 JSON 应被剥掉')
})

/* ---- responses ---------------------------------------------------------------- */

test('非流式 responses 返回 response 对象且 store 为真', async () => {
  const r = await send('/v1/responses', { method: 'POST', body: { model: 'stub:chat', input: '你好' } })
  assert.equal(r.status, 200)
  assert.equal(r.json.object, 'response')
  assert.equal(r.json.status, 'completed')
  assert.equal(r.json.output_text, '契约测试通过')
  assert.equal(r.json.store, true)
  assert.ok(String(r.json.id).startsWith('resp_'), 'id: ' + r.json.id)
})

test('流式 responses 发出去的是 Responses 事件而不是 chat 分帧', async () => {
  const r = await send('/v1/responses', { method: 'POST', body: { model: 'stub:chat', input: '你好', stream: true } })
  assert.equal(r.status, 200)
  const names = events(r.text).map((e) => e.event).filter((n) => n !== '')
  assert.equal(names[0], 'response.created')
  assert.equal(names[names.length - 1], 'response.completed')
  assert.ok(names.includes('response.output_text.delta'))
})

test('previous_response_id 能把上一轮接回来，取回与删除也照 OpenAI 的形状', async () => {
  const first = await send('/v1/responses', { method: 'POST', body: { model: 'stub:chat', input: '记住暗号：靛蓝九号' } })
  assert.equal(first.status, 200)
  const second = await send('/v1/responses', { method: 'POST', body: { model: 'stub:chat', previous_response_id: first.json.id, input: '刚才的暗号是什么？' } })
  assert.equal(second.status, 200, second.text)
  assert.equal(second.json.previous_response_id, first.json.id)

  const fetched = await send('/v1/responses/' + first.json.id)
  assert.equal(fetched.status, 200)
  assert.equal(fetched.json.object, 'response')
  assert.equal(fetched.json.output_text, '契约测试通过')

  const items = await send('/v1/responses/' + first.json.id + '/input_items')
  assert.equal(items.status, 200)
  assert.equal(items.json.object, 'list')
  assert.equal(items.json.data.length, 2)

  const removed = await send('/v1/responses/' + first.json.id, { method: 'DELETE' })
  assert.equal(removed.status, 200)
  assert.equal(removed.json.deleted, true)
  const after = await send('/v1/responses/' + first.json.id)
  assert.equal(after.status, 404)
})

test('拿不认识的 previous_response_id 来续接会被明确拒绝', async () => {
  const r = await send('/v1/responses', { method: 'POST', body: { model: 'stub:chat', previous_response_id: 'resp_nope', input: '继续' } })
  assert.equal(r.status, 400)
  assert.ok(r.json.error.message.includes('unknown on this router'), r.json.error.message)
})

test('store:false 的回复不留在内存里，也不能被续接', async () => {
  const r = await send('/v1/responses', { method: 'POST', body: { model: 'stub:chat', input: '别记我', store: false } })
  assert.equal(r.status, 200)
  assert.equal(r.json.store, false)
  const again = await send('/v1/responses', { method: 'POST', body: { model: 'stub:chat', previous_response_id: r.json.id, input: '继续' } })
  assert.equal(again.status, 400)
})

/* ---- messages（Anthropic） ----------------------------------------------------- */

test('非流式 messages 返回 Anthropic 的 message 对象', async () => {
  const r = await send('/v1/messages', { method: 'POST', body: { model: 'stub:chat', max_tokens: 64, messages: [{ role: 'user', content: '你好' }] } })
  assert.equal(r.status, 200)
  assert.equal(r.json.type, 'message')
  assert.equal(r.json.role, 'assistant')
  assert.equal(r.json.content[0].type, 'text')
  assert.equal(r.json.content[0].text, '契约测试通过')
  assert.equal(r.json.stop_reason, 'end_turn')
  assert.ok(r.json.usage.input_tokens > 0)
})

test('流式 messages 走 message_start … message_stop 六件套', async () => {
  const r = await send('/v1/messages', { method: 'POST', body: { model: 'stub:chat', max_tokens: 64, stream: true, messages: [{ role: 'user', content: '你好' }] } })
  assert.equal(r.status, 200)
  const names = events(r.text).map((e) => e.event).filter((n) => n !== '')
  for (const expected of ['message_start', 'content_block_start', 'content_block_stop', 'message_delta', 'message_stop']) {
    assert.ok(names.includes(expected), 'missing ' + expected + ' in ' + names.join(','))
  }
  assert.equal(names[0], 'message_start')
  assert.equal(names[names.length - 1], 'message_stop')
})

test('messages 的工具调用回成 tool_use 块，id 是 Anthropic 的形状', async () => {
  const body = {
    model: 'stub:tools', max_tokens: 64,
    messages: [{ role: 'user', content: '读 C:/tmp/h.txt' }],
    tools: [{ name: 'read_file', description: '读文件', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
  }
  const r = await send('/v1/messages', { method: 'POST', body })
  assert.equal(r.status, 200, r.text)
  const block = r.json.content.find((c) => c.type === 'tool_use')
  assert.ok(block !== undefined, 'expected a tool_use block in ' + r.text)
  assert.equal(block.name, 'read_file')
  assert.deepEqual(block.input, { path: 'C:/tmp/h.txt' })
  assert.ok(String(block.id).startsWith('toolu_'), 'id: ' + block.id)
  assert.equal(r.json.stop_reason, 'tool_use')
})

test('count_tokens 给一个可用的估算值', async () => {
  const r = await send('/v1/messages/count_tokens', { method: 'POST', body: { model: 'stub:chat', messages: [{ role: 'user', content: '你好，世界' }] } })
  assert.equal(r.status, 200)
  assert.ok(Number.isInteger(r.json.input_tokens) && r.json.input_tokens > 0, JSON.stringify(r.json))
})

test('messages 的错误面是 Anthropic 信封（400/405）', async () => {
  const empty = await send('/v1/messages', { method: 'POST', body: { model: 'stub:chat', messages: [] } })
  assert.equal(empty.status, 400)
  assert.equal(empty.json.type, 'error')
  assert.equal(empty.json.error.type, 'invalid_request_error')
  const badMethod = await send('/v1/messages', { method: 'GET' })
  assert.equal(badMethod.status, 405)
  assert.equal(badMethod.json.type, 'error')
})

/* ---- embeddings -------------------------------------------------------------- */

test('没有向量上游时 embeddings 诚实地 501，而不是编造向量', async () => {
  const r = await send('/v1/embeddings', { method: 'POST', body: { model: 'stub:chat', input: '你好' } })
  assert.equal(r.status, 501)
  assert.equal(r.json.error.type, 'not_implemented')
  assert.ok(r.json.error.message.includes('向量'), r.json.error.message)
})

test('embeddings 的参数校验先于上游转发', async () => {
  const noModel = await send('/v1/embeddings', { method: 'POST', body: { input: 'x' } })
  assert.equal(noModel.status, 400)
  assert.equal(noModel.json.error.message, 'model is required')
  const noInput = await send('/v1/embeddings', { method: 'POST', body: { model: 'stub:chat' } })
  assert.equal(noInput.status, 400)
  const badMethod = await send('/v1/embeddings', { method: 'GET' })
  assert.equal(badMethod.status, 405)
})

/* ---- 断连、密钥环、CORS -------------------------------------------------------- */

test('客户端断开后网关立刻收手，上游也跟着断', async () => {
  const before = { aborted: gateway.state.stats.aborted, upstream: stub.state.aborted }
  await send('/v1/chat/completions', { method: 'POST', body: { model: 'stub:slow', stream: true, messages: [{ role: 'user', content: '慢一点' }] }, abortOnFirstChunk: true })
  await sleep(700)
  assert.ok(gateway.state.stats.aborted > before.aborted, 'gateway should count the abort')
  assert.ok(stub.state.aborted > before.upstream, 'upstream should see the disconnect')
  const health = await send('/health', { key: null })
  assert.equal(health.json.ok, true)
})

test('附加密钥可用、停用即失效，超出 rpm 拿 429', async () => {
  const secret = 'xiom-contract-extra'
  extraKeys.push({ id: 'k1', label: '契约测试', hint: 'xiom…extra', hash: sha256(secret), enabled: true, rpm: 2, concurrent: 1 })
  const ok = await send('/v1/chat/completions', { method: 'POST', key: secret, body: { model: 'stub:chat', messages: [{ role: 'user', content: 'a' }] } })
  assert.equal(ok.status, 200)
  const ok2 = await send('/v1/chat/completions', { method: 'POST', key: secret, body: { model: 'stub:chat', messages: [{ role: 'user', content: 'b' }] } })
  assert.equal(ok2.status, 200)
  const limited = await send('/v1/chat/completions', { method: 'POST', key: secret, body: { model: 'stub:chat', messages: [{ role: 'user', content: 'c' }] } })
  assert.equal(limited.status, 429)
  assert.equal(limited.json.error.type, 'rate_limit_exceeded')
  assert.ok(Number(limited.headers['retry-after']) > 0, 'retry-after: ' + limited.headers['retry-after'])

  extraKeys[0].enabled = false
  const disabled = await send('/v1/chat/completions', { method: 'POST', key: secret, body: { model: 'stub:chat', messages: [{ role: 'user', content: 'd' }] } })
  assert.equal(disabled.status, 401)
  extraKeys.length = 0
})

test('浏览器预检能得到 CORS 应答（局域网客户端要用）', async () => {
  const r = await send('/v1/chat/completions', { method: 'OPTIONS', key: null, headers: { origin: 'http://example.test', 'access-control-request-method': 'POST' } })
  assert.equal(r.status, 204)
  assert.equal(r.headers['access-control-allow-origin'], 'http://example.test')
  assert.match(String(r.headers['access-control-allow-headers']), /x-api-key/)
})

test('主密钥走 x-api-key 也认（Claude Code 就是这么带的）', async () => {
  const r = await send('/v1/messages', { method: 'POST', key: null, headers: { 'x-api-key': MASTER_KEY, 'anthropic-version': '2023-06-01' }, body: { model: 'stub:chat', max_tokens: 32, messages: [{ role: 'user', content: '你好' }] } })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.type, 'message')
})

/* ── 工具结果对某些渠道是「看不见」的 ────────────────────────────────────────────
   实测（2026-12-05，38 个模型逐个探针）：minimax / qodercn / raccoon / trae 四个渠道把
   历史里的工具往来整段丢掉，模型以为结果没回来，于是把同一个调用再发一遍——用户看到的就是
   「工具无法使用」。网关的兜底是把已答过的调用与结果改写成两句话（assistant 说调用了什么、
   user 说工具返回了什么），工具定义照旧下发。这几个用例盯住那次改写。 */
const blindGateway = createGateway({
  upstreamBase: 'http://127.0.0.1:' + stub.port,
  upstreamKey: () => 'relay-secret',
  getKey: () => '',
  keys: () => [],
  maxConcurrent: 4,
  toolHistoryBlind: ['stub'],
  lanAddresses: () => [],
  log: () => {},
})
await blindGateway.start({ host: '127.0.0.1', port: 0 })
blindGateway.setKey(MASTER_KEY)
const blindBase = 'http://127.0.0.1:' + blindGateway.state.port
test.after(async () => { await blindGateway.stop() })

function sendTo(origin, path, body) {
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const call = httpRequest(origin + path, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), authorization: 'Bearer ' + MASTER_KEY } }, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    call.on('error', reject)
    call.end(payload)
  })
}
const lastBody = () => stub.state.bodies[stub.state.bodies.length - 1]

const answered = [
  { role: 'user', content: '北京天气如何？' },
  { role: 'assistant', content: '', tool_calls: [
    { id: 'call_h1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } },
    { id: 'call_h2', type: 'function', function: { name: 'get_time', arguments: '{"city":"北京"}' } },
  ] },
  { role: 'tool', tool_call_id: 'call_h1', content: '晴，18℃' },
  { role: 'tool', tool_call_id: 'call_h2', content: '21:30' },
]
const toolDefs = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: {} } } }]

test('blind channel: answered tool history is re-spelled as sentences upstream', async () => {
  const res = await sendTo(blindBase, '/v1/chat/completions', { model: 'stub:chat', messages: answered, tools: toolDefs, stream: false })
  assert.equal(res.status, 200)
  const sent = lastBody()
  assert.equal(sent.messages.some((m) => m.role === 'tool'), false, 'no role:tool may reach the channel')
  assert.equal(sent.messages.some((m) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0), false, 'no tool_calls may reach it either')
  const assistant = sent.messages.find((m) => m.role === 'assistant')
  assert.match(assistant.content, /调用了工具 get_weather/)
  const results = sent.messages.filter((m) => m.role === 'user' && /工具 .* 返回：/.test(String(m.content)))
  assert.equal(results.length, 2)
  assert.match(String(results[0].content), /晴，18℃/)
  assert.match(String(results[1].content), /21:30/)
  /* The nudge has to be there: without it the model happily calls the same tool again. */
  const nudge = sent.messages[sent.messages.length - 1]
  assert.equal(nudge.role, 'system')
  assert.match(String(nudge.content), /不要重复调用同一个工具/)
  /* Tool definitions still travel, so the NEXT round can call tools natively. */
  assert.equal(Array.isArray(sent.tools) && sent.tools.length, 1)
})

test('blind channel: a call with no answer yet stays a real tool call', async () => {
  const pending = [{ role: 'user', content: '北京天气如何？' }]
  const res = await sendTo(blindBase, '/v1/chat/completions', { model: 'stub:chat', messages: pending, tools: toolDefs, stream: false })
  assert.equal(res.status, 200)
  const sent = lastBody()
  assert.deepEqual(sent.messages, pending)
  assert.equal(Array.isArray(sent.tools) && sent.tools.length, 1)
})

test('native channel: answered tool history is forwarded untouched', async () => {
  const res = await sendTo(base, '/v1/chat/completions', { model: 'stub:chat', messages: answered, tools: toolDefs, stream: false })
  assert.equal(res.status, 200)
  const sent = lastBody()
  assert.equal(sent.messages.filter((m) => m.role === 'tool').length, 2)
  assert.equal(sent.messages.some((m) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0), true)
})

test('blind channel: the shim also reaches /v1/responses and /v1/messages', async () => {
  const responses = await sendTo(blindBase, '/v1/responses', {
    model: 'stub:chat',
    input: [
      { role: 'user', content: '北京天气如何？' },
      { type: 'function_call', call_id: 'call_r1', name: 'get_weather', arguments: '{"city":"北京"}' },
      { type: 'function_call_output', call_id: 'call_r1', output: '晴，18℃' },
    ],
    tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object', properties: {} } }],
    stream: false,
  })
  assert.equal(responses.status, 200)
  const fromResponses = lastBody()
  assert.equal(fromResponses.messages.some((m) => m.role === 'tool'), false)
  assert.match(String(fromResponses.messages.find((m) => m.role === 'user' && /返回：/.test(String(m.content)))?.content ?? ''), /晴，18℃/)

  const messages = await sendTo(blindBase, '/v1/messages', {
    model: 'stub:chat',
    max_tokens: 64,
    messages: [
      { role: 'user', content: '北京天气如何？' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_h1', name: 'get_weather', input: { city: '北京' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_h1', content: '晴，18℃' }] },
    ],
  })
  assert.equal(messages.status, 200)
  const fromMessages = lastBody()
  assert.equal(fromMessages.messages.some((m) => m.role === 'tool'), false)
  assert.match(String(fromMessages.messages.find((m) => m.role === 'user' && /返回：/.test(String(m.content)))?.content ?? ''), /晴，18℃/)
})
