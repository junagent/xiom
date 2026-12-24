/**
 * 请求体上限：一个超大 POST 不能把进程顶住。
 *
 * 以前 readBody 无上限，chunk 全部堆在内存里；一个 4 GB 的 "messages" 就能让整个网关卡死，
 * 其它调用排在后面一起等。现在超限立刻回 413，并说清上限是多少、怎么调。
 *
 * 环境变量必须在 import gateway.mjs 之前设置：上限在模块加载时求值。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'

process.env.XIOM_GATEWAY_MAX_BODY_MB = '0.01' // 10,485 字节，刚好够把这些用例压小
const { createGateway } = await import('../gateway.mjs')

const KEY = 'body-limit-key'

let upstreamCalls = 0
const upstream = createServer((req, res) => {
  upstreamCalls += 1
  req.resume()
  req.on('end', () => {
    const body = JSON.stringify({ id: 'ok', object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) })
    res.end(body)
  })
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))

const gateway = createGateway({
  upstreamBase: 'http://127.0.0.1:' + upstream.address().port,
  upstreamKey: () => 'relay-secret', getKey: () => '', keys: () => [], maxConcurrent: 8, log: () => {},
})
await gateway.start({ host: '127.0.0.1', port: 0 })
gateway.setKey(KEY)
const base = 'http://127.0.0.1:' + gateway.state.port

test.after(async () => {
  await gateway.stop()
  await new Promise((resolve) => upstream.close(() => resolve()))
})

/** POST 一段原始文本；declaredLength 为 false 时走 chunked，不给上游看长度。 */
function post(path, text, { declaredLength = true, key = KEY } = {}) {
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + key }
  if (declaredLength) headers['content-length'] = String(Buffer.byteLength(text))
  return new Promise((resolve) => {
    const call = httpRequest(base + path, { method: 'POST', headers }, (res) => {
      let buf = ''
      res.on('data', (c) => { buf += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(buf) } catch {}
        resolve({ status: res.statusCode, text: buf, json })
      })
    })
    call.on('error', (error) => resolve({ status: 0, text: String(error?.message ?? error), json: null }))
    call.end(text)
  })
}

const padded = (bytes) => JSON.stringify({ model: 'stub:one', messages: [{ role: 'user', content: 'x'.repeat(bytes) }] })

test('小请求照常通过，上限不影响正常调用', async () => {
  const answer = await post('/v1/chat/completions', padded(100))
  assert.equal(answer.status, 200)
  assert.equal(answer.json?.choices?.[0]?.message?.content, 'ok')
})

test('超过上限的 chat 请求立刻回 413，不转发上游', async () => {
  const before = upstreamCalls
  const answer = await post('/v1/chat/completions', padded(20000))
  assert.equal(answer.status, 413)
  assert.match(answer.json?.error?.message ?? '', /larger than/)
  assert.match(answer.json?.error?.message ?? '', /XIOM_GATEWAY_MAX_BODY_MB/)
  assert.equal(upstreamCalls, before, 'a body we never accept must not reach the upstream')
})

test('不带 content-length 的 chunked 超大请求同样回 413', async () => {
  const answer = await post('/v1/chat/completions', padded(20000), { declaredLength: false })
  assert.equal(answer.status, 413)
  assert.match(answer.json?.error?.message ?? '', /larger than/)
})

test('/v1/messages 超限回 Anthropic 形状的错误', async () => {
  const text = JSON.stringify({ model: 'stub:one', max_tokens: 8, messages: [{ role: 'user', content: 'y'.repeat(20000) }] })
  const answer = await post('/v1/messages', text)
  assert.equal(answer.status, 413)
  assert.equal(answer.json?.type, 'error')
  assert.match(answer.json?.error?.message ?? '', /larger than/)
})

test('/v1/responses 超限同样回 413', async () => {
  const text = JSON.stringify({ model: 'stub:one', input: 'z'.repeat(20000) })
  const answer = await post('/v1/responses', text)
  assert.equal(answer.status, 413)
  assert.match(answer.json?.error?.message ?? '', /larger than/)
})

test('/health 公布当前请求体上限', async () => {
  const answer = await new Promise((resolve) => {
    httpRequest(base + '/health', { method: 'GET' }, (res) => {
      let buf = ''
      res.on('data', (c) => { buf += c })
      res.on('end', () => resolve(JSON.parse(buf)))
    }).end()
  })
  assert.equal(answer.limits?.maxBodyBytes, 10486)
})
