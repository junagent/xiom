/**
 * 网关韧性：上游中途断开、假死超时、流式 400 与排队时客户端取消。
 *
 * 这些故障以前不会报错，只会让调用方一直等：
 *   - 上游回了响应头或半段正文后把连接掐断，六条协议入口全部挂住；
 *   - /v1/responses 与 /v1/messages 的翻译路径不遵守配置的首字节/非流式超时，
 *     超时后还分别落成 500 / 502 而不是 504；
 *   - 流式 400 把坏模型记成 ok；
 *   - 在渠道并发队列里等待的客户端断开后，槽位永远不归还。
 *
 * 环境变量必须在 import gateway.mjs 之前设置：超时常量在模块加载时求值。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'

process.env.XIOM_GATEWAY_NONSTREAM_MS = '1200'
process.env.XIOM_GATEWAY_FIRST_BYTE_MS = '5000'
process.env.XIOM_GATEWAY_STREAM_IDLE_MS = '20000'
process.env.XIOM_GATEWAY_TOTAL_MS = '30000'
const { createGateway } = await import('../gateway.mjs')

const KEY = 'resilience-master-key'
const MODELS = [
  'cutchatstream:one', 'cutchatjson:one', 'cutrespstream:one', 'cutrespjson:one', 'cutmsgstream:one', 'cutmsgjson:one',
  'hangheadchat:one', 'hangheadresp:one', 'hangheadmsg:one', 'hangbodyresp:one', 'hangbodymsg:one',
  'miststream:one', 'mistjson:one', 'slot:one', 'slowjson:one', 'crlfstream:one', 'utf8split:one',
]
const frame = (payload) => 'data: ' + JSON.stringify(payload) + '\n\n'
const frameCRLF = (payload) => 'data: ' + JSON.stringify(payload) + '\r\n\r\n'
const frameCR = (payload) => 'data: ' + JSON.stringify(payload) + '\r\r'
const chunk = (delta, finish = null) => ({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', model: 'stub',
  choices: [{ index: 0, delta, finish_reason: finish }] })
const tail = () => frame({ id: 'chatcmpl-stub', object: 'chat.completion.chunk', model: 'stub',
  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } })

async function startStub() {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      const body = JSON.stringify({ object: 'list', data: MODELS.map((id) => ({ id, object: 'model', owned_by: 'stub' })) })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      return res.end(body)
    }
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(raw === '' ? '{}' : raw) } catch {}
      const model = String(body.model ?? '')
      const channel = model.includes(':') ? model.slice(0, model.indexOf(':')) : model
      const streaming = body.stream === true
      if (channel.startsWith('cut')) {
        if (streaming) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(frame(chunk({ content: '一半', finish_reason: null })))
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.write('{"id":"cut","choices":[')
        }
        setTimeout(() => { try { res.socket.destroy(new Error('stub cut')) } catch {} }, 40)
        return
      }
      if (channel.startsWith('hanghead')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.flushHeaders()
        return
      }
      if (channel.startsWith('hangbody')) return
      if (channel.startsWith('mist')) {
        const payload = JSON.stringify({ error: { error: { message: 'model [' + model + '] service info not found' } } })
        res.writeHead(400, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
        return res.end(payload)
      }
      if (channel === 'slot') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(frame(chunk({ content: 'slot-ok', finish_reason: null })))
        setTimeout(() => {
          try {
            if (!res.writableEnded) {
              res.write(tail())
              res.write('data: [DONE]\n\n')
              res.end()
            }
          } catch {}
        }, 600)
        return
      }
      if (channel === 'slowjson') {
        setTimeout(() => {
          try {
            if (res.writableEnded) return
            const payload = JSON.stringify({ id: 'slow', object: 'chat.completion', created: 1700000000, model,
              choices: [{ index: 0, message: { role: 'assistant', content: '慢但成功' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } })
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
            res.end(payload)
          } catch {}
        }, 600)
        return
      }
      if (channel === 'crlfstream') {
        /* 合规但用 CRLF / 裸 CR 作行分隔的上游（WHATWG SSE 明文允许）。每帧隔 120ms 再写：
           若折叠器只认 LF 空行，这些帧会全部压进 buf 直到 end，firstByte≈total；修好后
           第一帧应当在 ~150ms 内到达客户端。 */
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(frameCRLF(chunk({ content: '甲', finish_reason: null })))
        setTimeout(() => { try { res.write(frameCR(chunk({ content: '乙', finish_reason: null }))) } catch {} }, 120)
        setTimeout(() => {
          try {
            res.write(frameCRLF(chunk({ content: '含\r\n转义文本', finish_reason: null })))
            res.write(frame(tail()))
            res.write('data: [DONE]\r\n\r\n')
          } catch {}
        }, 240)
        /* end 单独压后：若折叠器不认识 CRLF/CR，客户端要到 ~950ms 才见到第一字节，
           首帧阈值就能真正抓住回归（修好时 firstByte≈0ms）。 */
        setTimeout(() => { try { if (!res.writableEnded) res.end() } catch {} }, 950)
        return
      }
      if (channel === 'utf8split') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const payload = Buffer.from(frame(chunk({ content: '汉字流式', finish_reason: null })), 'utf8')
        /* 在第一个 3 字节汉字的中间切开：逐块 toString('utf8') 会把两半各解成 U+FFFD。 */
        const at = payload.indexOf(Buffer.from('汉')) + 1
        res.write(payload.subarray(0, at))
        setTimeout(() => {
          try {
            res.write(payload.subarray(at))
            res.write(frame(tail()))
            res.write('data: [DONE]\n\n')
            res.end()
          } catch {}
        }, 60)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'ok', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(() => resolve())) }
}

const stub = await startStub()
const gateway = createGateway({
  upstreamBase: 'http://127.0.0.1:' + stub.port,
  upstreamKey: () => 'relay-secret', getKey: () => '', keys: () => [], maxConcurrent: 16, log: () => {},
})
await gateway.start({ host: '127.0.0.1', port: 0 })
gateway.setKey(KEY)
const base = 'http://127.0.0.1:' + gateway.state.port

/* 单槽位网关：只用于验证排队客户端断开后槽位不会泄漏。 */
const slotGateway = createGateway({
  upstreamBase: 'http://127.0.0.1:' + stub.port,
  upstreamKey: () => 'relay-secret', getKey: () => '', keys: () => [], maxConcurrent: 8,
  perChannelConcurrent: 1, channelWaitMs: 2000, log: () => {},
})
await slotGateway.start({ host: '127.0.0.1', port: 0 })
slotGateway.setKey(KEY)
const slotBase = 'http://127.0.0.1:' + slotGateway.state.port

test.after(async () => {
  await gateway.stop()
  await slotGateway.stop()
  await stub.close()
})

function send(target, path, { method = 'GET', body, key = KEY, timeoutMs = 4000, abortAfter = 0 } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body)
  const headers = {}
  if (payload !== null) {
    headers['content-type'] = 'application/json'
    headers['content-length'] = Buffer.byteLength(payload)
  }
  if (key !== null && key !== '') headers.authorization = 'Bearer ' + key
  const started = Date.now()
  return new Promise((resolve) => {
    let done = false
    let timer = null
    let buf = ''
    const finish = (result) => {
      if (done) return
      done = true
      if (timer !== null) clearTimeout(timer)
      resolve({ ms: Date.now() - started, status: 0, text: buf, json: null, error: '', ...result })
    }
    const call = httpRequest(target + path, { method, headers }, (res) => {
      res.on('data', (c) => { buf += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(buf) } catch {}
        finish({ status: res.statusCode, text: buf, json })
      })
      res.on('error', (e) => finish({ error: e.code || e.message }))
    })
    call.on('error', (e) => finish({ error: e.code || e.message }))
    timer = setTimeout(() => {
      try { call.destroy() } catch {}
      finish({ error: 'probe_timeout' })
    }, timeoutMs)
    if (abortAfter > 0) setTimeout(() => { try { call.destroy() } catch {} }, abortAfter)
    if (payload !== null) call.write(payload)
    call.end()
  })
}

test('多字节字符被 TCP 块切开时不会变成替换符', async () => {
  const r = await send(base, '/v1/chat/completions', { method: 'POST', timeoutMs: 4000,
    body: { model: 'utf8split:one', stream: true, messages: [{ role: 'user', content: 'hi' }] } })
  assert.equal(r.status, 200, JSON.stringify(r))
  assert.ok(r.text.includes('汉字流式'), '中文必须原样到达：' + r.text)
  assert.ok(!r.text.includes('\uFFFD'), '不应出现 U+FFFD：' + r.text)
})

async function modelState(id) {
  const list = await send(base, '/v1/models')
  return list.json.data.find((entry) => entry.id === id)?.xiom ?? null
}

test('上游中途断开：六条协议入口都在 1 秒内结束并报告错误', async () => {
  const user = [{ role: 'user', content: 'hi' }]
  const [chatStream, chatJson, respStream, respJson, msgStream, msgJson] = await Promise.all([
    send(base, '/v1/chat/completions', { method: 'POST', timeoutMs: 2500, body: { model: 'cutchatstream:one', stream: true, messages: user } }),
    send(base, '/v1/chat/completions', { method: 'POST', timeoutMs: 2500, body: { model: 'cutchatjson:one', messages: user } }),
    send(base, '/v1/responses', { method: 'POST', timeoutMs: 2500, body: { model: 'cutrespstream:one', stream: true, input: 'hi' } }),
    send(base, '/v1/responses', { method: 'POST', timeoutMs: 2500, body: { model: 'cutrespjson:one', input: 'hi' } }),
    send(base, '/v1/messages', { method: 'POST', timeoutMs: 2500, body: { model: 'cutmsgstream:one', stream: true, max_tokens: 16, messages: user } }),
    send(base, '/v1/messages', { method: 'POST', timeoutMs: 2500, body: { model: 'cutmsgjson:one', max_tokens: 16, messages: user } }),
  ])
  for (const [name, r] of Object.entries({ chatStream, chatJson, respStream, respJson, msgStream, msgJson })) {
    assert.notEqual(r.error, 'probe_timeout', name + ' must not hang')
    assert.ok(r.status > 0, name + ' must get a response, got ' + JSON.stringify(r))
    assert.ok(r.ms < 1200, name + ' should fail promptly, took ' + r.ms + 'ms')
  }
  assert.equal(chatStream.status, 200)
  assert.match(chatStream.text, /"type":"upstream_aborted"/u)
  assert.equal(chatJson.status, 502)
  assert.match(chatJson.json.error.message, /aborted/u)
  assert.equal(respStream.status, 200)
  assert.match(respStream.text, /event: response\.failed/u)
  assert.equal(respJson.status, 502)
  assert.match(respJson.json.error.message, /aborted/u)
  assert.equal(msgStream.status, 200)
  assert.match(msgStream.text, /event: error/u)
  assert.equal(msgJson.status, 502)
  assert.equal(msgJson.json.type, 'error')
  assert.match(msgJson.json.error.message, /aborted/u)
})

test('上游挂起：翻译入口与 chat 流式同样按首字节/非流式期限以 504 结束', async () => {
  const user = [{ role: 'user', content: 'hi' }]
  const [respJson, msgJson, chatStream, respStream, msgStream] = await Promise.all([
    send(base, '/v1/responses', { method: 'POST', timeoutMs: 4000, body: { model: 'hangbodyresp:one', input: 'hi' } }),
    send(base, '/v1/messages', { method: 'POST', timeoutMs: 4000, body: { model: 'hangbodymsg:one', max_tokens: 16, messages: user } }),
    send(base, '/v1/chat/completions', { method: 'POST', timeoutMs: 9000, body: { model: 'hangheadchat:one', stream: true, messages: user } }),
    send(base, '/v1/responses', { method: 'POST', timeoutMs: 9000, body: { model: 'hangheadresp:one', stream: true, input: 'hi' } }),
    send(base, '/v1/messages', { method: 'POST', timeoutMs: 9000, body: { model: 'hangheadmsg:one', stream: true, max_tokens: 16, messages: user } }),
  ])
  assert.equal(respJson.status, 504, JSON.stringify(respJson))
  assert.equal(respJson.json.error.type, 'upstream_slow')
  assert.match(respJson.json.error.message, /sent nothing in 1s/u)
  assert.equal(msgJson.status, 504, JSON.stringify(msgJson))
  assert.equal(msgJson.json.type, 'error')
  assert.match(msgJson.json.error.message, /sent nothing in 1s/u)
  for (const [name, r, marker] of [
    ['chatStream', chatStream, /"type":"upstream_slow"/u],
    ['respStream', respStream, /event: response\.failed/u],
    ['msgStream', msgStream, /event: error/u],
  ]) {
    assert.equal(r.status, 200, name + ': ' + JSON.stringify(r))
    assert.notEqual(r.error, 'probe_timeout', name + ' must not hang')
    assert.ok(r.ms >= 4500 && r.ms < 8500, name + ' should stop near the 5s first-byte deadline, took ' + r.ms + 'ms')
    assert.match(r.text, marker, name + ' should end with a protocol-visible error')
  }
})

test('流式 400 不再把坏模型记成 ok（与非流式一致）', async () => {
  const user = [{ role: 'user', content: 'hi' }]
  const streamed = await send(base, '/v1/chat/completions', { method: 'POST', body: { model: 'miststream:one', stream: true, messages: user } })
  const json = await send(base, '/v1/chat/completions', { method: 'POST', body: { model: 'mistjson:one', messages: user } })
  assert.equal(streamed.status, 400)
  assert.equal(json.status, 400)
  assert.equal((await modelState('miststream:one')).state, 'failing')
  assert.equal((await modelState('mistjson:one')).state, 'failing')
})

test('排队等待渠道槽位时客户端断开，槽位不会泄漏', async () => {
  const body = { model: 'slot:one', stream: true, messages: [{ role: 'user', content: 'hi' }] }
  const first = send(slotBase, '/v1/chat/completions', { method: 'POST', timeoutMs: 4000, body })
  await new Promise((resolve) => setTimeout(resolve, 150))
  const second = await send(slotBase, '/v1/chat/completions', { method: 'POST', timeoutMs: 3000, abortAfter: 100, body })
  assert.equal(second.status, 0, 'the queued caller was deliberately disconnected')
  const firstResult = await first
  assert.equal(firstResult.status, 200)
  await new Promise((resolve) => setTimeout(resolve, 250))
  const health = await send(slotBase, '/health', { key: null })
  assert.equal(health.json.channelLimits.inFlight.slot ?? 0, 0, 'no slot may leak after a queued caller leaves')
  const third = await send(slotBase, '/v1/chat/completions', { method: 'POST', timeoutMs: 4000, body })
  assert.equal(third.status, 200, 'the channel must remain usable after the queued caller left')
})

test('客户端断开不会把健康模型记成 failing（翻译非流式路径）', async () => {
  const body = { model: 'slowjson:one', input: 'hi' }
  const aborted = await send(base, '/v1/responses', { method: 'POST', timeoutMs: 3000, abortAfter: 100, body })
  assert.equal(aborted.status, 0)
  await new Promise((resolve) => setTimeout(resolve, 700))
  const state = await modelState('slowjson:one')
  assert.notEqual(state.state, 'failing', 'a caller who leaves is not a sick channel')
})

test('CRLF / 裸 CR 分隔的 SSE 依旧逐帧流出，不再压到上游结束才吐', async () => {
  /* 2026-12-15 基线实测：折叠器只认 '\n\n' 时，CRLF 上游 firstByte==total≈1520ms，流式退化
     成一次性返回。修好后首帧应在 ~150ms 内到达（stub 第一帧即刻写、第二帧 120ms 后写），
     且三帧正文 + [DONE] 全部完整送达。 */
  const started = Date.now()
  let firstByte = -1
  let text = ''
  const r = await new Promise((resolve, reject) => {
    const call = httpRequest(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY,
        'content-length': Buffer.byteLength(JSON.stringify({ model: 'crlfstream:one', stream: true, messages: [{ role: 'user', content: 'hi' }] })) },
    }, (res) => {
      res.on('data', (c) => {
        if (firstByte < 0) firstByte = Date.now() - started
        text += c
      })
      res.on('end', () => resolve(res.statusCode))
      res.on('error', reject)
    })
    call.on('error', reject)
    call.write(JSON.stringify({ model: 'crlfstream:one', stream: true, messages: [{ role: 'user', content: 'hi' }] }))
    call.end()
  })
  assert.equal(r, 200)
  assert.ok(firstByte >= 0 && firstByte < 400, 'first frame should arrive early, took ' + firstByte + 'ms (held-until-end ≈ 1500ms)')
  assert.ok(text.includes('甲') && text.includes('乙') && text.includes('含\\r\\n转义文本'), 'all frames must pass through: ' + text)
  assert.match(text, /\[DONE\]/u)
  assert.ok(Date.now() - started - firstByte > 150, 'the stream must still span its frames, not arrive in one lump')
})
