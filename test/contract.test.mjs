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

test('/v1/models 给每个模型打上健康标记', async () => {
  const all = await send('/v1/models')
  assert.equal(all.status, 200)
  assert.equal(all.json.data.length, 5)
  assert.equal(all.json.xiom.total, 5)
  for (const entry of all.json.data) assert.ok(['ok', 'unknown', 'failing', 'cooling'].includes(entry.xiom.state))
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
  const names = new Set()
  let longest = ''
  for (const f of frames) {
    for (const call of f.choices?.[0]?.delta?.tool_calls ?? []) {
      if (typeof call.function?.name === 'string') names.add(call.function.name)
      if (typeof call.function?.arguments === 'string' && call.function.arguments.length > longest.length) longest = call.function.arguments
    }
  }
  assert.deepEqual([...names], ['read_file'], '工具名不能被拼重复：' + [...names].join('|'))
  assert.deepEqual(JSON.parse(longest), { path: 'C:/tmp/h.txt' }, 'arguments：' + longest)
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
