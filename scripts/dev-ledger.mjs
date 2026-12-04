import { startStubRelay } from '../test/stub-relay.mjs'
import { createGateway } from '../gateway.mjs'
import { createUsage } from '../usage.mjs'
import { createCatalog } from '../catalog.mjs'
import { request } from 'node:http'
import { rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2]
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })

const send = (port, path, { method = 'GET', body, key = 'k' } = {}) => new Promise((resolve) => {
  const payload = body === undefined ? null : JSON.stringify(body)
  const headers = {}
  if (payload !== null) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(payload) }
  if (key !== null) headers.authorization = 'Bearer ' + key
  const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
    const chunks = []
    res.on('data', (c) => chunks.push(c))
    res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
  })
  req.on('error', (e) => resolve({ status: 0, text: String(e.message) }))
  if (payload !== null) req.write(payload)
  req.end()
})

const stub = await startStubRelay()
const usage = createUsage({ dir: join(root, 'usage'), keepDays: 30 })
const catalog = createCatalog({ file: join(root, 'catalog.json') })
const gw = createGateway({ upstreamBase: 'http://127.0.0.1:' + stub.port, upstreamKey: () => 'relay-secret', getKey: () => '', usage, catalog, log: () => {} })
await gw.start({ host: '127.0.0.1', port: 0 })
gw.setKey('k')
const port = gw.state.port

const chat = await send(port, '/v1/chat/completions', { method: 'POST', body: { model: 'stub:chat', messages: [{ role: 'user', content: 'hi' }] } })
console.log('chat', chat.status, chat.text.slice(0, 80))
const stream = await send(port, '/v1/chat/completions', { method: 'POST', body: { model: 'stub:chat', messages: [{ role: 'user', content: 'hi' }], stream: true } })
console.log('chat stream', stream.status, 'frames', stream.text.split('\n\n').length)
const tools = await send(port, '/v1/chat/completions', { method: 'POST', body: { model: 'stub:tools', messages: [{ role: 'user', content: 'read' }], tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }] } })
console.log('tools', tools.status, tools.text.includes('read_file'))
const resp = await send(port, '/v1/responses', { method: 'POST', body: { model: 'stub:chat', input: 'hi' } })
console.log('responses', resp.status, JSON.parse(resp.text).output_text)
const msg = await send(port, '/v1/messages', { method: 'POST', body: { model: 'stub:chat', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] } })
console.log('messages', msg.status, JSON.parse(msg.text).stop_reason)
const bad = await send(port, '/v1/chat/completions', { method: 'POST', body: { model: 'stub:missing', messages: [{ role: 'user', content: 'x' }] } })
console.log('missing model', bad.status, bad.text.slice(0, 90))
const denied = await send(port, '/v1/models', { key: 'wrong' })
console.log('wrong key', denied.status)
const health = await send(port, '/health', { key: null })
console.log('health', health.status)

await new Promise((r) => setTimeout(r, 300))
const rows = usage.perDay(1)
console.log('LEDGER perDay', JSON.stringify(rows[rows.length - 1]))
console.log('LEDGER breakdown model', JSON.stringify(usage.breakdown(1, 'model')))
console.log('LEDGER breakdown key', JSON.stringify(usage.breakdown(1, 'key')))
console.log('LEDGER recent', usage.recent(3).map((r) => r.path + ' ' + r.model + ' ' + r.status + ' ' + r.inputTokens + '/' + r.outputTokens + ' ttfb=' + r.ttfbMs).join(' | '))
console.log('LEDGER stats', JSON.stringify(usage.stats()))
console.log('LEDGER csv head', usage.csv(1).split('\n').slice(0, 3).join(' // '))

const models = await send(port, '/v1/models')
const parsed = JSON.parse(models.text)
console.log('models', parsed.data.length, 'xiom', JSON.stringify(parsed.xiom), 'first', JSON.stringify(parsed.data[0].xiom))

const probed = await gw.probe({ concurrency: 4, timeoutMs: 5000 })
console.log('PROBE', probed.total, 'ok', probed.ok, 'failed', probed.failed)
console.log('PROBE detail', probed.results.map((r) => r.model + '=' + (r.ok ? 'ok' : 'fail') + '/' + r.ms + 'ms/' + (r.error || '-')).join(' | '))
console.log('CATALOG summary', JSON.stringify(catalog.summary()))
catalog.close()
const afterModels = JSON.parse((await send(port, '/v1/models')).text)
console.log('AFTER PROBE cooling', afterModels.xiom.cooling, 'failing', afterModels.xiom.failing, 'healthyOnly', JSON.parse((await send(port, '/v1/models?healthy=1')).text).xiom.shown)
console.log('CATALOG file', (await import('node:fs')).readFileSync(join(root, 'catalog.json'), 'utf8').length, 'bytes')
await gw.stop()
await stub.close()
