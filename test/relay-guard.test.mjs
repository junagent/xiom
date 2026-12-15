/** 中继守护：判断「池子中继是不是 XIOM 要的那一个」，以及不该修、该修、修不动这三种情况。
 *
 *  This is the regression test for 2026-12-11 22:45 —— the relay document came back carrying
 *  8326 (XIOM's own gateway port), the relay stopped listening, and the only symptom anywhere
 *  was 自检「账号池连通」= connect ECONNREFUSED 127.0.0.1:8332. Nothing here touches a real
 *  port or the pool: `read` / `enable` / `findPort` are faked, which is the whole reason the
 *  policy lives in relay-guard.mjs instead of inline in main.mjs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { relayVerdict, ensureRelay, RELAY_RETRY_MS } from '../relay-guard.mjs'

const doc = (patch = {}) => ({
  enabled: true,
  listening: true,
  host: '127.0.0.1',
  port: 8332,
  endpoint: 'http://127.0.0.1:8332/v1',
  key: 'relay-key',
  error: '',
  ...patch,
})

test('中继正常时判绿：端口一致、在监听、开着', () => {
  assert.deepEqual(relayVerdict(doc(), 8332), { ok: true, why: '', port: 8332 })
})

test('没在监听是红，并且把池子给的原因带出来', () => {
  const verdict = relayVerdict(doc({ listening: false, endpoint: '', port: 8326, error: '端口 8326 已被占用（127.0.0.1）' }), 8332)
  assert.equal(verdict.ok, false)
  assert.match(verdict.why, /没在监听/u)
  assert.match(verdict.why, /8326 已被占用/u, '原始 errno 要留着，它是唯一能搜的东西')
})

test('跑在别的端口也是红：网关已经被告知了那个端口，换号等于断线', () => {
  const verdict = relayVerdict(doc({ port: 8333, endpoint: 'http://127.0.0.1:8333/v1' }), 8332)
  assert.equal(verdict.ok, false)
  assert.match(verdict.why, /8333/u)
})

test('关掉是红（这个版本里中继就是网关的上游，关掉等于网关没上游）', () => {
  assert.equal(relayVerdict(doc({ enabled: false }), 8332).ok, false)
})

test('文档读不出来不算绿', () => {
  for (const broken of [null, undefined, 'nope', []]) assert.equal(relayVerdict(broken, 8332).ok, false)
})

test('健康时一次写都不发', async () => {
  let writes = 0
  const answer = await ensureRelay({
    wanted: 8332,
    read: async () => doc(),
    enable: async () => { writes += 1; return doc() },
  })
  assert.equal(answer.ok, true)
  assert.equal(answer.repaired, false)
  assert.equal(answer.port, 8332)
  assert.equal(answer.key, 'relay-key', '网关要拿到中继的 key')
  assert.equal(writes, 0, '正常状态下不该惊动池子')
})

test('被改写成 8326 时，绑回 XIOM 认定的端口，而不是迁就那个号', async () => {
  const attempts = []
  const answer = await ensureRelay({
    wanted: 8332,
    read: async () => doc({ listening: false, endpoint: '', port: 8326, error: 'listen EADDRINUSE: address already in use 127.0.0.1:8326' }),
    enable: async (port) => {
      attempts.push(port)
      return doc({ port, endpoint: 'http://127.0.0.1:' + port + '/v1' })
    },
  })
  assert.deepEqual(attempts, [8332], '第一次就该试自己认定的端口')
  assert.equal(answer.ok, true)
  assert.equal(answer.repaired, true)
  assert.equal(answer.moved, false)
  assert.equal(answer.port, 8332)
  assert.equal(answer.endpoint, 'http://127.0.0.1:8332/v1')
})

test('端口真被别人占了才换号，而且跳过网关端口', async () => {
  const attempts = []
  const skipped = []
  const answer = await ensureRelay({
    wanted: 8332,
    avoid: [8326],
    read: async () => doc({ listening: false, endpoint: '', port: 8326 }),
    enable: async (port) => {
      attempts.push(port)
      if (port === 8332) throw new Error('中继没能在 127.0.0.1:8332 监听：EADDRINUSE')
      return doc({ port, endpoint: 'http://127.0.0.1:' + port + '/v1' })
    },
    findPort: async (from, options) => { skipped.push(...options.skip); return 8337 },
  })
  assert.deepEqual(attempts, [8332, 8337])
  assert.equal(answer.ok, true)
  assert.equal(answer.moved, true, '换号要写进结果，日志才说得出口')
  assert.equal(answer.port, 8337)
  assert.ok(skipped.includes(8326), '网关的端口永远不在候选里')
  assert.ok(skipped.includes(8332), '刚失败的那个也别再试')
})

test('修不动时如实说「哪两个端口、为什么」，不丢原始原因', async () => {
  const answer = await ensureRelay({
    wanted: 8332,
    read: async () => doc({ listening: false, endpoint: '', port: 8326 }),
    enable: async (port) => { throw new Error(port + ' EADDRINUSE') },
    findPort: async () => 8337,
  })
  assert.equal(answer.ok, false)
  assert.equal(answer.repaired, false)
  assert.match(answer.error, /8332.*EADDRINUSE/u)
  assert.match(answer.error, /8337.*EADDRINUSE/u)
})

test('没有可换的端口时，原始失败照样带出来', async () => {
  const answer = await ensureRelay({
    wanted: 8332,
    read: async () => doc({ listening: false, endpoint: '', port: 8326 }),
    enable: async () => { throw new Error('EADDRINUSE 8332') },
    findPort: async () => null,
  })
  assert.equal(answer.ok, false)
  assert.match(answer.error, /EADDRINUSE 8332/u)
})

test('读文档就失败时仍然尝试重绑（守护不能因为状态文档坏了就什么都不做）', async () => {
  const attempts = []
  const answer = await ensureRelay({
    wanted: 8332,
    read: async () => { throw new Error('ECONNREFUSED') },
    enable: async (port) => { attempts.push(port); return doc({ port }) },
  })
  assert.deepEqual(attempts, [8332])
  assert.equal(answer.ok, true)
  assert.equal(answer.repaired, true)
})

test('池子说「绑上了」但报的还是别的端口，不算修好', async () => {
  const answer = await ensureRelay({
    wanted: 8332,
    read: async () => doc({ listening: false, endpoint: '', port: 8326 }),
    enable: async () => doc({ port: 8326, endpoint: 'http://127.0.0.1:8326/v1' }),
    findPort: async () => null,
  })
  assert.equal(answer.ok, false, '信任池子的 200 而不管端口，正是 1.1.5 修过的那个错')
})

test('没有可用端口号时不乱绑（0 不是端口）', async () => {
  let writes = 0
  const answer = await ensureRelay({ wanted: 0, read: async () => doc(), enable: async () => { writes += 1; return doc() } })
  assert.equal(answer.ok, false)
  assert.equal(writes, 0)
})

test('冷却期是分钟级：不该每 20 秒重试同一个必然失败的绑定', () => {
  assert.ok(RELAY_RETRY_MS >= 60 * 1000, '至少一分钟，否则日志会被一行刷满')
  assert.ok(RELAY_RETRY_MS <= 15 * 60 * 1000, '也别久到用户以为按钮坏了')
})
