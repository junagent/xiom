/**
 * 网关转发层的字节边界：
 *   - 转发请求时不再把客户端的 accept-encoding 带给上游（否则上游可能回 gzip，
 *     而 SSE 折叠器按文本找帧，整条流会卡到上游结束）；
 *   - 重建过正文的流式应答不转发上游声明的 content-length / connection；
 *   - 非流式回包有上限，超了给一句 502，而不是把整包留在内存里。
 *
 * 环境变量必须在 import gateway.mjs 之前设置：上限在模块加载时求值。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'

process.env.XIOM_GATEWAY_MAX_REPLY_MB = '1'
process.env.XIOM_GATEWAY_NONSTREAM_MS = '5000'
const { createGateway } = await import('../gateway.mjs')

const KEY = 'frames-master-key'
const seen = {}
const frame = (payload) => 'data: ' + JSON.stringify(payload) + '\n\n'
const chunk = (delta, finish = null) => ({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', model: 'stub',
  choices: [{ index: 0, delta, finish_reason: finish }] })

async function startStub() {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      const body = JSON.stringify({ object: 'list', data: [{ id: 'hdrs:one', object: 'model' }, { id: 'big:one', object: 'model' }] })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      return res.end(body)
    }
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(raw === '' ? '{}' : raw) } catch { /* forwarded verbatim */ }
      const model = String(body.model ?? '')
      seen[model] = req.headers
      if (model === 'hdrs:one') {
        /* 只有推理内容的一帧：网关必须注入一段 content，正文因此与上游声明的长度不同。 */
        const payload = frame(chunk({ reasoning_content: '先想想：答案四十二', tool_calls: [] }))
          + frame(chunk({}, 'stop'))
          + 'data: [DONE]\n\n'
        res.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': Buffer.byteLength(payload), connection: 'keep-alive' })
        res.write(payload)
        return res.end()
      }
      /* 超过测试用的 1 MiB 上限：网关必须拒绝，而不是整包缓冲。 */
      const payload = JSON.stringify({ id: 'big', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'x'.repeat(1536 * 1024) }, finish_reason: 'stop' }] })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
      res.end(payload)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(() => resolve())) }
}

const stub = await startStub()
const gateway = createGateway({
  upstreamBase: 'http://127.0.0.1:' + stub.port,
  upstreamKey: () => 'relay-secret', getKey: () => '', keys: () => [], maxConcurrent: 8, log: () => {},
})
await gateway.start({ host: '127.0.0.1', port: 0 })
gateway.setKey(KEY)
const base = 'http://127.0.0.1:' + gateway.state.port

test.after(async () => {
  await gateway.stop()
  await stub.close()
})

function send(path, body) {
  const payload = JSON.stringify(body)
  return new Promise((resolve) => {
    const call = httpRequest(base + path, { method: 'POST', headers: {
      'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
      authorization: 'Bearer ' + KEY, 'accept-encoding': 'gzip, br' } }, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
    })
    call.on('error', (e) => resolve({ status: 0, headers: {}, text: '', error: e.code || e.message }))
    call.end(payload)
  })
}

test('转发请求不带 accept-encoding，重建的流式应答不转发 content-length', async () => {
  const r = await send('/v1/chat/completions', { model: 'hdrs:one', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(r.status, 200, JSON.stringify(r))
  assert.equal(seen['hdrs:one']?.['accept-encoding'], undefined, 'the client compression request must stop at this hop')
  assert.equal(r.headers['content-length'], undefined, 'a rebuilt stream has no honest length')
  assert.equal(r.headers['content-encoding'], undefined)
  assert.match(r.text, /先想想：答案四十二/u, 'the reasoning-only answer must still reach the caller')
  assert.match(r.text, /\[DONE\]/u)
})

test('非流式回包超过上限时以 502 结束，错误里带原因', async () => {
  const r = await send('/v1/chat/completions', { model: 'big:one', messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(r.status, 502, JSON.stringify({ status: r.status, error: r.error, text: r.text.slice(0, 200) }))
  const parsed = JSON.parse(r.text)
  assert.match(parsed.error.message, /larger than 1 MiB/u)
})
