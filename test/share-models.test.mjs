/**
 * 池子的共享清单（Gateway 选择器）同步。
 *
 * 现场：buddy 有账号、有积分，43 个模型在目录里，可中继一个都不服务 —— 它不在 relay.models
 * 里，每个请求都回 403 model_not_shared，而同一个渠道走 combo 却好使。XIOM 是这条中继唯一的
 * 用户，所以这份清单必须按「有账号、凭据没过期」自动对齐，而且不能每 60 秒重写一次。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { sharePoolModels } from '../backend.mjs'

/** A pool relay document, in memory, with the real route's shape. */
async function startPoolStub(doc) {
  const state = { posts: [], doc }
  const server = createServer((req, res) => {
    const url = req.url ?? '/'
    if (url !== '/plugins/dsh-xdpool/relay') {
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end('{"error":"no such route"}')
    }
    if (req.method === 'GET') {
      const body = JSON.stringify(state.doc)
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      return res.end(body)
    }
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const patch = JSON.parse(raw === '' ? '{}' : raw)
      state.posts.push(patch)
      state.doc = { ...state.doc, ...(Array.isArray(patch.models) ? { shared: patch.models } : {}), ...(patch.modelsMode === undefined ? {} : { modelsMode: patch.modelsMode }) }
      const body = JSON.stringify(state.doc)
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      res.end(body)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { root: { webServer: { port: server.address().port } }, state, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('共享清单：有账号的模型写进去，没账号的拿掉，其余原样保留', async () => {
  const stub = await startPoolStub({
    modelsMode: 'custom',
    shared: ['trae:deepseek-v4.1-flash-1214', 'opencode/deepseek-v4.1-flash-free', 'buddy:old'],
  })
  const answer = await sharePoolModels(stub.root, ['buddy:new', 'raccoon:sn-x', 'opencode/deepseek-v4.1-flash-free'],
    { mode: 'custom', shared: stub.state.doc.shared })
  assert.equal(answer.changed, true)
  assert.deepEqual(answer.added.sort(), ['buddy:new', 'raccoon:sn-x'])
  assert.deepEqual(answer.removed.sort(), ['buddy:old', 'trae:deepseek-v4.1-flash-1214'])
  assert.equal(stub.state.posts.length, 1)
  assert.equal(stub.state.posts[0].modelsMode, 'custom')
  assert.deepEqual(stub.state.doc.shared, ['buddy:new', 'raccoon:sn-x', 'opencode/deepseek-v4.1-flash-free'])
  await stub.close()
})

test('共享清单：内容没变就不写，重复调用不发请求', async () => {
  const stub = await startPoolStub({ modelsMode: 'custom', shared: ['a:1', 'b:2'] })
  const answer = await sharePoolModels(stub.root, ['b:2', 'a:1'], { mode: 'custom', shared: ['b:2', 'a:1'] })
  assert.equal(answer.changed, false)
  assert.equal(stub.state.posts.length, 0)
  await stub.close()
})

test('共享清单：池子设成「共享全部模型」时一个字都不写', async () => {
  const stub = await startPoolStub({ modelsMode: 'pool' })
  const answer = await sharePoolModels(stub.root, ['buddy:new'], { mode: 'pool', shared: null })
  assert.equal(answer.skipped, 'pool-shares-everything')
  assert.equal(stub.state.posts.length, 0)
  await stub.close()
})

test('池子目录：只取有账号且没过期的渠道，其余一律不要', async () => {
  const { modelsForLiveChannels } = await import('../backend.mjs')
  const candidates = [
    { id: 'loomy:deepseek-v4.1-flash-1214' },
    { id: 'buddy:auto' },
    { id: 'raccoon:sn-x' },
    { id: 'trae:glm-5.4' },
    { id: 'combo:主力' },
    { id: 'opencode/deepseek-v4.1-flash-free' },
    { id: 'loomy:deepseek-v4.1-flash-1214' },
  ]
  const ids = modelsForLiveChannels(candidates, {
    channels: new Set(['loomy', 'buddy', 'raccoon', 'trae', 'combo']),
    live: new Set(['loomy', 'raccoon']),
    dead: new Set(['raccoon']),
    usable: (id) => !id.includes('\uFFFD'),
  })
  assert.deepEqual(ids, ['loomy:deepseek-v4.1-flash-1214'], '没账号、过期、聚合、别家 provider 都不进')
  assert.deepEqual(modelsForLiveChannels(undefined, { channels: new Set(['loomy']), live: new Set(['loomy']) }), [])
})
