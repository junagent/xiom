/**
 * 通用上游稳定性：空模型列表不能显示为“已连通”，HTTP 200 里的错误/非 JSON 不能当成功，
 * 支持总是回 SSE 的兼容端点；失败的 update 不能留下半截修改。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUpstreams } from '../upstreams.mjs'

const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    if (req.url.startsWith('/empty/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ object: 'list', data: [] }))
    }
    if (req.url.startsWith('/autherror/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: 'invalid token' } }))
    }
    if (req.url.startsWith('/badbody/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1' }] }))
    }
    if (req.url.startsWith('/badbody/v1/chat/completions')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: 'bad key' } }))
    }
    /* Answer with a model list far past the reply ceiling: the old code buffered all of it. */
    if (req.url.startsWith('/huge/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"object":"list","data":[')
      const row = JSON.stringify({ id: 'x'.repeat(2000) })
      for (let i = 0; i < 1200; i++) res.write(row + ',')
      return res.end(']}')
    }
    if (req.url.startsWith('/sse/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1' }] }))
    }
    if (req.url.startsWith('/sse/v1/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'pong-' } }] }) + '\n\n')
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'sse' } }] }) + '\n\n')
      res.write('data: [DONE]\n\n')
      return res.end()
    }
    res.writeHead(404)
    res.end('{}')
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port
const dir = mkdtempSync(join(tmpdir(), 'xiom-up-res-'))
const file = join(dir, 'upstreams.json')
const seal = (plain) => Buffer.from(plain, 'utf8').toString('base64')
const unseal = (b64) => Buffer.from(b64, 'base64').toString('utf8')
const make = (extra = {}) => createUpstreams({ file, seal, unseal, log: () => {}, ...extra })

test.after(async () => {
  rmSync(dir, { recursive: true, force: true })
  await new Promise((resolve) => server.close(resolve))
})

test('空模型列表标为失败，而不是绿色已连通', async () => {
  const store = make()
  const entry = await store.add({ alias: 'empty', baseUrl: origin + '/empty/v1' })
  assert.equal(entry.lastCheck.ok, false)
  assert.match(entry.lastCheck.error, /没有列出任何模型/u)
  assert.equal(store.summary().usable, 0)
  store.remove(entry.id)
  const authed = await store.add({ alias: 'autherror', baseUrl: origin + '/autherror/v1' })
  assert.equal(authed.lastCheck.ok, false)
  assert.match(authed.lastCheck.error, /invalid token/u)
  store.remove(authed.id)
})

test('HTTP 200 的 error 体不算成功；总回 SSE 的兼容端点仍算成功', async () => {
  const store = make()
  const bad = await store.add({ alias: 'badbody', baseUrl: origin + '/badbody', models: ['m1'] })
  assert.equal(bad.lastCheck.ok, false)
  assert.match(bad.lastCheck.error, /bad key/u)

  const sse = await store.add({ alias: 'sse', baseUrl: origin + '/sse', models: ['m1'] })
  assert.equal(sse.lastCheck.ok, true)
  const checked = await store.check(sse.id)
  assert.equal(checked.detail.ok, true)
  assert.equal(checked.detail.sample, 'pong-sse')
  store.remove(bad.id)
  store.remove(sse.id)
})

test('超大回包被封顶成「响应过大」，不把整个文件读进内存', async () => {
  const store = make()
  const huge = await store.add({ alias: 'huge', baseUrl: origin + '/huge/v1' })
  assert.equal(huge.lastCheck.ok, false)
  assert.match(huge.lastCheck.error, /响应过大/u)
  assert.equal(store.summary().usable, 0)
  store.remove(huge.id)
})

test('失败的 update 不留下半截修改（内存与磁盘都不变）', async () => {
  const store = make()
  const entry = await store.add({ alias: 'stable', baseUrl: origin + '/badbody', models: ['m1'] })
  await assert.rejects(() => store.update(entry.id, { name: '改坏了', alias: 'Bad Alias' }), /别名只能用/u)
  assert.equal(store.view(entry.id).name, 'stable')
  assert.equal(store.view(entry.id).alias, 'stable')
  await assert.rejects(() => store.update(entry.id, { alias: 'changed', baseUrl: 'ftp://bad' }), /http/u)
  assert.equal(store.view(entry.id).alias, 'stable')
  store.remove(entry.id)

  const noSeal = createUpstreams({ file: join(dir, 'no-seal.json'), seal: () => '', unseal: () => '', log: () => {} })
  const sealed = await noSeal.add({ alias: 'noseal', baseUrl: origin + '/badbody', models: ['m1'] })
  await assert.rejects(() => noSeal.update(sealed.id, { name: '不该生效', key: 'secret' }), /无法加密/u)
  assert.equal(noSeal.view(sealed.id).name, 'noseal', 'a rejected key change must not keep the new name')
  assert.equal(noSeal.view(sealed.id).hasKey, false)
  rmSync(join(dir, 'no-seal.json'), { force: true })
})
