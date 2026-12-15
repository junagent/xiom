/**
 * 用量归因：通用上游走翻译路径（/v1/responses、/v1/messages）时，渠道列也必须是别名，
 * 不能因为模型 id 是 alias/model（没有冒号）就在账本里写成空。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUsage } from '../usage.mjs'
import { createGateway } from '../gateway.mjs'

test('翻译路径里通用上游的用量行带别名渠道', async () => {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      let asked = ''
      try { asked = String(JSON.parse(raw).model ?? '') } catch {}
      const payload = JSON.stringify({ id: 'direct', object: 'chat.completion', created: 1700000000, model: asked,
        choices: [{ index: 0, message: { role: 'assistant', content: 'direct ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
      res.end(payload)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const dir = mkdtempSync(join(tmpdir(), 'xiom-usage-attr-'))
  const usage = createUsage({ dir })
  const gateway = createGateway({
    upstreamBase: 'http://127.0.0.1:1',
    upstreamKey: () => '',
    getKey: () => '',
    usage,
    directUpstream: (model) => model.startsWith('myalias/')
      ? { base: 'http://127.0.0.1:' + server.address().port, key: '', model: model.slice('myalias/'.length), alias: 'myalias' }
      : null,
    log: () => {},
  })
  await gateway.start({ host: '127.0.0.1', port: 0 })
  gateway.setKey('usage-key')
  try {
    const r = await fetch('http://127.0.0.1:' + gateway.state.port + '/v1/responses', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer usage-key' },
      body: JSON.stringify({ model: 'myalias/kmodel', input: 'hi' }),
    })
    const text = await r.text()
    assert.equal(r.status, 200, text)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const row = usage.recent(10).find((entry) => entry.model === 'myalias/kmodel')
    assert.ok(row !== undefined, 'usage row should exist')
    assert.equal(row.channel, 'myalias', 'the alias must be recorded as the channel')
  } finally {
    await gateway.stop()
    rmSync(dir, { recursive: true, force: true })
    await new Promise((resolve) => server.close(resolve))
  }
})
