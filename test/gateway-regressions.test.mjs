import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'

/* Keep the reply cap small enough that the regression tests are quick. */
process.env.XIOM_GATEWAY_MAX_REPLY_MB = '0.001'
process.env.XIOM_GATEWAY_NONSTREAM_MS = '5000'
const { createGateway } = await import('../gateway.mjs')

const KEY = 'gateway-regressions-key'
const candidate = { id: 'stub:one', channel: 'stub', riskTag: 'subscription_login', supportsTools: true, healthState: 'ok', ttfbMs: 10 }
const frame = (payload) => 'data: ' + JSON.stringify(payload) + '\n\n'
const completion = (content = 'ok') => JSON.stringify({ id: 'chatcmpl-regression', object: 'chat.completion', model: 'stub:one',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] })

const seenBodies = []
let oversizedConnections = 0
const upstream = createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', () => {
    let body = {}
    try { body = JSON.parse(raw) } catch {}
    seenBodies.push(body)
    if (body.stream === true && body.messages?.[0]?.content === 'hi') {
      oversizedConnections += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      /* No SSE delimiter: alias attemptChat must reject this while it is buffering. */
      res.write(Buffer.alloc(8 * 1024 * 1024 + 1, 'x'))
      return
    }
    if (body.messages?.some((message) => message.role === 'tool')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(completion())
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(Buffer.alloc(2048, 'x'))
  })
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))

const gateway = createGateway({
  upstreamBase: 'http://127.0.0.1:' + upstream.address().port,
  upstreamKey: () => 'relay-secret', getKey: () => '', keys: () => [],
  routingCandidates: () => [candidate],
  aliasAttemptTimeoutMs: 5000,
  aliasTotalTimeoutMs: 10000,
  log: () => {},
})
await gateway.start({ host: '127.0.0.1', port: 0 })
gateway.setKey(KEY)
const base = 'http://127.0.0.1:' + gateway.state.port

test.after(async () => {
  await gateway.stop()
  await new Promise((resolve) => upstream.close(() => resolve()))
})

function send(path, body, timeoutMs = 8000) {
  const payload = JSON.stringify(body)
  return new Promise((resolve) => {
    let text = ''
    let timer = setTimeout(() => {
      try { call.destroy() } catch {}
      resolve({ status: 0, text, timeout: true })
    }, timeoutMs)
    const call = httpRequest(base + path, { method: 'POST', headers: {
      'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), authorization: 'Bearer ' + KEY,
    } }, (res) => {
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, text }) })
    })
    call.on('error', () => { clearTimeout(timer); resolve({ status: 0, text }) })
    call.end(payload)
  })
}

test('alias 非流式响应超过 MAX_REPLY_BYTES 时拦截并销毁上游', async () => {
  const answer = await send('/v1/chat/completions', { model: 'xiom/auto', messages: [{ role: 'user', content: 'large' }] })
  assert.equal(answer.status, 502, answer.text.slice(0, 300))
  assert.match(answer.text, /larger than/)
})

test('alias 流式首个 SSE 分隔符前超过 MAX_SSE_BUFFER 时拦截', async () => {
  const answer = await send('/v1/chat/completions', { model: 'xiom/auto', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(answer.status, 502, answer.text.slice(0, 300))
  assert.match(answer.text, /without a single SSE frame/)
  assert.equal(oversizedConnections, 1)
})

test('Responses function_call_output 的对象和数组作为 JSON 内容传递', async () => {
  const answer = await send('/v1/responses', { model: 'plain:one', input: [
    { type: 'function_call_output', call_id: 'call_object', output: { ok: true, value: 7 } },
    { type: 'function_call_output', call_id: 'call_array', output: ['a', 2] },
  ] })
  assert.equal(answer.status, 200, answer.text)
  const request = seenBodies.find((body) => body.messages?.some((message) => message.role === 'tool'))
  assert.ok(request)
  assert.deepEqual(request.messages.filter((message) => message.role === 'tool').map((message) => message.content), [
    '{"ok":true,"value":7}', '["a",2]',
  ])
})
