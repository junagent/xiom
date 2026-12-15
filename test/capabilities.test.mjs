/* 模型清单里的「名字给人看、id 给机器用」：池子模型要带上人类可读名，通用上游不能把别名当名字，
   也不能因为模型重名就套用池子的上下文窗口与思考挡位。全部走本地假 backend，不联网。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCapabilities, displayName, splitServedId } from '../capabilities.mjs'

/* 假 backend：/api/channel-pack 冒充池子的 model.list，/plugins/dsh-xdpool/status 冒充泳道。 */
const startMock = async () => {
  const asked = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/api/channel-pack') {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        const envelope = JSON.parse(body === '' ? '{}' : body)
        const provider = envelope?.payload?.payload?.provider
        asked.push(provider)
        const models = provider === 'trae'
          ? [
              { id: 'glm-5.1', name: 'GLM-5.1 · x0.83', contextWindow: 200000, maxTokens: 32000, inputModalities: ['text'], reasoning: true },
              /* channel-pack said nothing about reasoning for this one; the lane knows the rungs. */
              { id: 'lane-effort', name: 'Lane Effort', contextWindow: 64000, maxTokens: 8000, inputModalities: ['text'], reasoning: false },
            ]
          : provider === 'buddy'
            ? [{ id: 'hy4flash-free', name: 'Hy4 flash · x0', contextWindow: 960000, maxTokens: 64000, inputModalities: ['text', 'image'], reasoning: true }]
            : []
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'client-response', rpcId: envelope.rpcId, result: { ok: true, value: { models } } }))
      })
      return
    }
    if (url.pathname === '/plugins/dsh-xdpool/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        models: [
          { id: 'glm-5.1', name: 'GLM lane', supportedEfforts: ['low', 'high'], contextWindow: 200000, maxOutputTokens: 32000 },
          /* 只有泳道知道的模型：池子那边没有镜像条目，名字该取自泳道。 */
          { id: 'only-lane', name: 'Only lane', supportedEfforts: ['medium'], contextWindow: 128000 },
          { id: 'lane-effort', name: 'Lane effort lane', supportedEfforts: ['low', 'high'], contextWindow: 64000, maxOutputTokens: 8000 },
        ],
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, asked, close: () => new Promise((resolve) => server.close(resolve)) }
}

const SERVED = ['buddy:hy4flash-free', 'trae:glm-5.1', 'trae:only-lane', 'trae:lane-effort', 'mock/mock-small', 'two/glm-5.1']

const build = async () => {
  const mock = await startMock()
  const dir = mkdtempSync(join(tmpdir(), 'xiom-cap-'))
  const stateFile = join(dir, 'state.json')
  writeFileSync(stateFile, JSON.stringify({ accounts: [{ id: 'a', provider: 'trae' }, { id: 'b', provider: 'buddy' }] }), 'utf8')
  const capabilities = createCapabilities({ base: 'http://127.0.0.1:' + mock.port, stateFile, exposed: async () => SERVED, log: () => {} })
  const built = await capabilities.snapshot({ force: true })
  const byId = new Map(built.models.map((model) => [model.id, model]))
  return { mock, dir, built, byId, close: async () => { await mock.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('id 拆成「路由前缀 + 模型名」：池子用冒号，通用上游用斜杠', () => {
  assert.deepEqual(splitServedId('trae:glm-5.1'), { channel: 'trae', alias: '', bare: 'glm-5.1' })
  assert.deepEqual(splitServedId('mock/mock-small'), { channel: '', alias: 'mock', bare: 'mock-small' })
  assert.deepEqual(splitServedId('bare-id'), { channel: '', alias: '', bare: 'bare-id' })
  /* 斜杠在冒号之后就属于模型自己，不再当别名。 */
  assert.deepEqual(splitServedId('trae:org/model'), { channel: 'trae', alias: '', bare: 'org/model' })
})

test('名字优先用来源自带的可读名，没有就退回模型名，前缀永远可见', () => {
  assert.equal(displayName({ packedName: 'GLM-5.1 · x0.83', laneName: 'GLM lane', bare: 'glm-5.1', prefix: 'trae' }), 'GLM-5.1 · x0.83 (trae)')
  assert.equal(displayName({ packedName: '', laneName: 'Hy4 flash', bare: 'hy4flash-free', prefix: 'buddy' }), 'Hy4 flash (buddy)')
  assert.equal(displayName({ packedName: '  ', laneName: undefined, bare: 'mock-small', prefix: 'mock' }), 'mock-small (mock)')
  assert.equal(displayName({ packedName: undefined, laneName: undefined, bare: 'bare-id', prefix: '' }), 'bare-id')
})

test('清单里池子模型带可读名与渠道，通用上游的别名只出现在括号里', async () => {
  const run = await build()
  try {
    assert.equal(run.built.served, SERVED.length)
    assert.deepEqual(run.mock.asked.sort(), ['buddy', 'trae'])

    const glm = run.byId.get('trae:glm-5.1')
    assert.equal(glm.name, 'GLM-5.1 · x0.83 (trae)')
    assert.equal(glm.channel, 'trae')
    assert.equal(glm.contextWindow, 200000)
    /* 名字不改路由：id 仍是渠道:模型。 */
    assert.equal(glm.id, 'trae:glm-5.1')
    assert.deepEqual(glm.efforts, ['low', 'high'])
    assert.equal(glm.unknown, false)

    const flash = run.byId.get('buddy:hy4flash-free')
    assert.equal(flash.name, 'Hy4 flash · x0 (buddy)')
    assert.deepEqual(flash.input, ['text', 'image'])

    /* 只有泳道知道的模型：名字取自泳道，不再是原始 id。 */
    const laneOnly = run.byId.get('trae:only-lane')
    assert.equal(laneOnly.name, 'Only lane (trae)')
    assert.equal(laneOnly.contextWindow, 128000)
    assert.deepEqual(laneOnly.efforts, ['medium'])
    assert.equal(laneOnly.unknown, false)

    /* pack 条目没有声明 reasoning，但泳道明确给了挡位：两边的知识要取并集。 */
    const laneEffort = run.byId.get('trae:lane-effort')
    assert.equal(laneEffort.reasoning, true)
    assert.deepEqual(laneEffort.efforts, ['low', 'high'])
    assert.equal(laneEffort.contextWindow, 64000)
  } finally { await run.close() }
})

test('通用上游的模型：别名不当名字，也不继承池子的窗口与挡位', async () => {
  const run = await build()
  try {
    const direct = run.byId.get('mock/mock-small')
    assert.equal(direct.name, 'mock-small (mock)')
    assert.equal(direct.channel, '')
    assert.equal(direct.contextWindow, null)
    assert.equal(direct.maxTokens, null)
    assert.equal(direct.reasoning, false)
    assert.deepEqual(direct.efforts, [])
    /* 上游元数据我们并不知道；报 unknown 比编一个数字诚实。 */
    assert.equal(direct.unknown, true)

    /* 重名陷阱：上游也有一个叫 glm-5.1 的模型，不许它借用池子 trae:glm-5.1 的数字。 */
    const homonym = run.byId.get('two/glm-5.1')
    assert.equal(homonym.name, 'glm-5.1 (two)')
    assert.equal(homonym.contextWindow, null)
    assert.equal(homonym.reasoning, false)
    assert.equal(homonym.unknown, true)
  } finally { await run.close() }
})
