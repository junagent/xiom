/**
 * 凭据哨兵（accounts.mjs）的契约测试。
 *
 * 盯的是一件很具体的事：渠道的凭据过期之后，池子会把那个渠道的模型悄悄从 /v1/models 里摘掉，
 * 而没有任何地方说得出原因。这里验证「谁过期了」的判定、缓存与日志节流、以及网关据此怎么标记。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classify, createAccounts, refreshOutcome, waitForExpiry, SOON_MS } from '../accounts.mjs'

const HOUR = 3600000
const temp = () => mkdtempSync(join(tmpdir(), 'xiom-accounts-'))
const writeState = (file, accounts) => writeFileSync(file, JSON.stringify({ version: 3, accounts }))

test('凭据判定：过期 / 24 小时内 / 正常 / 没有有效期', () => {
  const now = 1800000000000
  assert.equal(classify(now, now).state, 'expired')
  assert.equal(classify(now + HOUR, now).state, 'expiring')
  assert.equal(classify(now + SOON_MS + HOUR, now).state, 'ok')
  assert.equal(classify(0, now).state, 'unknown', '没有 expiresAt 不是健康，也不是过期，是未知')
  assert.equal(classify(0, now).expiresInMs, null)
  assert.ok(classify(now + HOUR, now).expiresInMs > 0)
  assert.ok(classify(now - HOUR, now).expiresInMs < 0)
  assert.equal(classify(new Date(now + 2 * HOUR).toISOString(), now).state, 'expiring', 'ISO timestamps from fresh credentials mean the same thing')
  assert.equal(classify(new Date(now - HOUR).toISOString(), now).state, 'expired')
})

test('刷新结果：只认有效期真的后移；RPC 失败不等同于假成功', () => {
  const before = { expiresAt: 1000, state: 'expired', expiresInMs: -1 }
  const moved = refreshOutcome(before, { expiresAt: 2000, state: 'ok', expiresInMs: 1000 }, { success: true })
  assert.equal(moved.refreshed, true)
  assert.match(moved.note, /确实/u)

  const fake = refreshOutcome(before, { ...before }, { success: true })
  assert.equal(fake.refreshed, false)
  assert.match(fake.note, /假成功/u)

  const failed = refreshOutcome(before, { ...before }, null)
  assert.equal(failed.refreshed, false)
  assert.match(failed.note, /失败或超时/u)
  assert.ok(!/假成功/u.test(failed.note), 'a lost RPC is unknown, not proof of fake success')

  const unconfirmed = refreshOutcome(before, { ...before }, {})
  assert.equal(unconfirmed.refreshed, false)
  assert.match(unconfirmed.note, /没有确认/u)

  const unknown = refreshOutcome(null, { ...before }, { success: true })
  assert.equal(unknown.refreshed, false)
  assert.match(unknown.note, /没能读到/u)
})

test('凭据哨兵：按渠道汇总、全过期才算死、缓存与变更节流', () => {
  const dir = temp()
  const file = join(dir, 'state.json')
  const now = Date.now()
  writeState(file, [
    { id: 'cred-a', provider: 'buddy', nickname: '主号', expiresAt: now + 100 * HOUR },
    { id: 'cred-b', provider: 'buddy', expiresAt: now + 2 * HOUR },
    { id: 'cred-c', provider: 'loomy', nickname: 'loomy 号', expiresAt: now - 300 * HOUR },
    { id: 'cred-d', provider: 'doubao', expiresAt: 0 },
    { id: 'cred-e', provider: 'trae', refreshable: true, expiresAt: now + 900 * HOUR },
  ])
  const seen = []
  const accounts = createAccounts({ stateFile: file, log: (line) => seen.push(line) })

  const snap = accounts.read(now)
  assert.equal(snap.counts.total, 5)
  assert.equal(snap.counts.ok, 2)
  assert.equal(snap.counts.expiring, 1)
  assert.equal(snap.counts.expired, 1)
  assert.equal(snap.counts.unknown, 1)

  const buddy = snap.providers.find((row) => row.provider === 'buddy')
  assert.equal(buddy.state, 'warn', '一个渠道里只要有一个快过期，就该提醒，但不是死')
  assert.equal(buddy.accounts, 2)
  assert.equal(buddy.expiring, 1)
  assert.equal(snap.providers.find((row) => row.provider === 'loomy').state, 'dead')
  assert.deepEqual(snap.deadProviders, ['loomy'], '整个渠道的凭据都过期了，才摘它的模型')
  assert.deepEqual([...accounts.deadProviders()], ['loomy'])
  assert.equal(accounts.accountOf('cred-a').nickname, '主号')
  assert.equal(accounts.accountOf('nope'), null)

  /* 日志只在状态变化时写一行，不能每次读盘都刷一遍。 */
  const first = accounts.snapshot(now)
  assert.equal(first.counts.expired, 1)
  const logged = seen.length
  assert.ok(logged > 0, '第一次读到「已过期」应当留一条日志')
  accounts.snapshot(now)
  assert.equal(seen.length, logged, '状态没变就不重复记日志')

  /* 缓存：同一个 staleMs 窗口内不重新读文件。 */
  writeState(file, [])
  assert.equal(accounts.snapshot(now).counts.total, 5, '窗口内应当给缓存')
  assert.equal(accounts.read(now).counts.total, 0, 'read 永远读盘')

  const lines = accounts.lines(now)
  assert.ok(lines.some((line) => line.indexOf('已过期') !== -1))
  assert.ok(lines.some((line) => line.indexOf('小时后过期') !== -1))
  assert.equal(typeof accounts.watch({ everyMs: 60000 }), 'function', 'watch 返回停止函数')

  rmSync(dir, { recursive: true, force: true })
})

test('凭据哨兵：昵称控制字符被摊平，同 provider 重复 id 去重、跨 provider 同 id 保留', () => {
  const dir = temp()
  const file = join(dir, 'state.json')
  const now = Date.now()
  writeState(file, [
    /* A newline in a nickname used to split one log line into two and hide the next one. */
    { id: 'cred-a', provider: 'buddy', nickname: '主号\n[xiom] 伪装日志', expiresAt: now + 100 * HOUR },
    { id: 'cred-a', provider: 'buddy', nickname: '重复行', expiresAt: now - 100 * HOUR },
    { id: 'cred-a', provider: 'loomy', nickname: '另一平台账号', expiresAt: now + 100 * HOUR },
    { id: 'cred-b', provider: 'trae\t', expiresAt: now + 100 * HOUR },
  ])
  const snap = createAccounts({ stateFile: file }).read(now)
  assert.equal(snap.counts.total, 3, 'same provider/id is one account; the same id under another provider is distinct')
  const accounts = createAccounts({ stateFile: file })
  const a = accounts.accountOf('buddy', 'cred-a')
  assert.equal(a.nickname, '主号 [xiom] 伪装日志')
  assert.ok(!/[\u0000-\u001F]/.test(a.nickname))
  assert.equal(accounts.accountOf('loomy', 'cred-a').nickname, '另一平台账号')
  assert.equal(accounts.accountOf('cred-a'), null, 'legacy unqualified lookup fails closed when provider is ambiguous')
  assert.equal(snap.accounts.find((row) => row.id === 'cred-b').provider, 'trae')
  rmSync(dir, { recursive: true, force: true })
})

test('live provider 只包含 enabled 且 ok/expiring 账号；可信空集合与读取失败有区别', () => {
  const dir = temp()
  const file = join(dir, 'state.json')
  const now = Date.now()
  writeState(file, [
    { id: 'ok', provider: 'ok-provider', expiresAt: now + 100 * HOUR },
    { id: 'soon', provider: 'soon-provider', expiresAt: now + HOUR },
    { id: 'disabled', provider: 'disabled-provider', enabled: false, expiresAt: now + 100 * HOUR },
    { id: 'unknown', provider: 'unknown-provider', expiresAt: 0 },
    { id: 'expired', provider: 'expired-provider', expiresAt: now - HOUR },
  ])
  const accounts = createAccounts({ stateFile: file, staleMs: 0 })
  assert.deepEqual([...accounts.liveProviders()].sort(), ['ok-provider', 'soon-provider'])
  writeState(file, [])
  assert.deepEqual([...accounts.liveProviders()], [], 'valid empty account file is a trusted empty set')
  const missing = createAccounts({ stateFile: join(dir, 'missing.json') })
  assert.equal(missing.liveProviders(), null, 'missing file means unknown, not an empty live set')
  writeFileSync(file, '{ not json')
  assert.equal(accounts.liveProviders(), null, 'invalid JSON means unknown, not an empty live set')
  rmSync(dir, { recursive: true, force: true })
})

test('凭据哨兵：系统时间回拨后缓存不被永久钉住', () => {
  const dir = temp()
  const file = join(dir, 'state.json')
  const now = Date.now()
  writeState(file, [{ id: 'cred-a', provider: 'buddy', expiresAt: now + 100 * HOUR }])
  const accounts = createAccounts({ stateFile: file })
  assert.equal(accounts.snapshot(now).counts.total, 1)
  writeState(file, [])
  /* One hour earlier than the cached read: a machine waking from sleep can do exactly this. */
  assert.equal(accounts.snapshot(now - HOUR).counts.total, 0, 'a backwards clock must re-read, not serve the old cache')
  rmSync(dir, { recursive: true, force: true })
})

test('刷新回读：有效期后移就停，不后移就读到次数用完', async () => {
  const before = { expiresAt: 1000 }
  let value = { expiresAt: 1000 }
  let reads = 0
  const moving = await waitForExpiry(() => { reads += 1; if (reads === 3) value = { expiresAt: 2000 }; return value }, 'cred-a', before, { tries: 5, everyMs: 1 })
  assert.equal(moving.expiresAt, 2000)
  assert.ok(reads < 5, 'stops as soon as the expiry moved')

  const stuck = await waitForExpiry(() => ({ expiresAt: 1000 }), 'cred-a', before, { tries: 3, everyMs: 1 })
  assert.equal(stuck.expiresAt, 1000)

  /* No row before the refresh: there is nothing to compare, answer at once. */
  const none = await waitForExpiry(() => ({ expiresAt: 5000 }), 'cred-a', null, { tries: 5, everyMs: 1 })
  assert.equal(none.expiresAt, 5000)

  /* A disappearing row is an answer, not a crash. */
  const gone = await waitForExpiry(() => null, 'cred-a', before, { tries: 2, everyMs: 1 })
  assert.equal(gone, null)
})

test('凭据哨兵：文件缺失或坏 JSON 不抛异常，只报错', () => {
  const dir = temp()
  const missing = createAccounts({ stateFile: join(dir, 'nope.json') })
  const snap = missing.read()
  assert.equal(snap.counts.total, 0)
  assert.equal(snap.error, 'state.json is missing')
  assert.equal(snap.deadProviders.length, 0, '读不到不等于全都死了')
  assert.equal(missing.lines().length, 1)
  assert.ok(missing.lines()[0].indexOf('没有读到账号记录') !== -1)

  const broken = join(dir, 'broken.json')
  writeFileSync(broken, '{ not json')
  const bad = createAccounts({ stateFile: broken })
  assert.equal(bad.read().counts.total, 0)
  assert.ok(bad.read().error.indexOf('is not JSON') !== -1)
  assert.deepEqual([...bad.deadProviders()], [])

  /* 账号条目本身残缺（没有 id）要被跳过，不能变成一行空账号。 */
  const partial = join(dir, 'partial.json')
  writeState(partial, [{ provider: 'buddy', expiresAt: Date.now() + HOUR }, { id: 'cred-ok', provider: 'buddy', expiresAt: Date.now() + HOUR }])
  assert.equal(createAccounts({ stateFile: partial }).read().counts.total, 1)
  rmSync(dir, { recursive: true, force: true })
})

test('账号集合指纹：登录 / 登出会让指纹变，不变的一分钟不会', () => {
  const dir = temp()
  const file = join(dir, 'state.json')
  const now = Date.now()
  writeState(file, [{ id: 'cred-a', provider: 'trae', expiresAt: now + 100 * HOUR }])
  const accounts = createAccounts({ stateFile: file })
  assert.deepEqual([...accounts.liveProviders()], ['trae'], '有账号的渠道算活着')
  const before = accounts.signature()
  assert.equal(accounts.signature(), before, '同一份文件指纹稳定')
  writeState(file, [
    { id: 'cred-a', provider: 'trae', expiresAt: now + 100 * HOUR },
    { id: 'cred-b', provider: 'loomy', expiresAt: now + 100 * HOUR },
  ])
  accounts.snapshot(Date.now(), true)
  assert.notEqual(accounts.signature(), before, '多了一个登录渠道，指纹必须变')
  assert.equal(accounts.liveProviders().has('loomy'), true)
  writeState(file, [{ id: 'cred-a', provider: 'trae', expiresAt: now + 100 * HOUR }])
  accounts.snapshot(Date.now(), true)
  assert.equal(accounts.liveProviders().has('loomy'), false, '登出后渠道不再算活着')
  rmSync(dir, { recursive: true, force: true })
})

test('网关：没有账号的渠道不再出现在 /v1/models，池子缓存里的模型被摘掉', async () => {
  const { createGateway } = await import('../gateway.mjs')
  const { startStubRelay } = await import('./stub-relay.mjs')
  const stub = await startStubRelay({ models: ['gone:chat', 'keep:chat'] })
  const accounts = { liveProviders: () => new Set(['stub', 'keep']) }
  const gateway = createGateway({
    upstreamBase: 'http://127.0.0.1:' + stub.port,
    upstreamKey: () => 'relay-secret',
    getKey: () => '',
    liveProviders: () => accounts.liveProviders(),
    poolChannels: () => new Set(['stub', 'gone', 'keep']),
    log: () => {},
  })
  await gateway.start({ host: '127.0.0.1', port: 0 })
  gateway.setKey('accounts-master-key')
  const base = 'http://127.0.0.1:' + gateway.state.port
  try {
    const models = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer accounts-master-key' } }).then((r) => r.json())
    const ids = models.data.map((row) => row.id)
    assert.equal(ids.includes('gone:chat'), false, '没有登录的渠道不能继续出现在模型表里')
    assert.equal(ids.includes('stub:chat'), true)
    assert.equal(ids.includes('keep:chat'), true)
    assert.deepEqual(models.xiom.loggedOut, ['gone'])
    assert.equal(models.xiom.dropped, 1)
    assert.equal(models.xiom.explicitTotal, models.data.filter((row) => row.xiom?.virtual !== true).length)
  } finally {
    await gateway.stop()
    await stub.close()
  }
})

test('网关：整渠道凭据过期时 /v1/models 把它标成 dead 并从 healthy 列表里摘掉', async () => {
  const { createGateway } = await import('../gateway.mjs')
  const { startStubRelay } = await import('./stub-relay.mjs')
  const stub = await startStubRelay()
  const dir = temp()
  const stateFile = join(dir, 'state.json')
  writeState(stateFile, [
    { id: 'cred-stub', provider: 'stub', expiresAt: Date.now() - HOUR },
    { id: 'cred-keep', provider: 'other', expiresAt: Date.now() + 100 * HOUR },
  ])
  const accounts = createAccounts({ stateFile })
  const gateway = createGateway({
    upstreamBase: 'http://127.0.0.1:' + stub.port,
    upstreamKey: () => 'relay-secret',
    getKey: () => '',
    deadProviders: () => accounts.deadProviders(),
    log: () => {},
  })
  await gateway.start({ host: '127.0.0.1', port: 0 })
  gateway.setKey('accounts-master-key')
  const base = 'http://127.0.0.1:' + gateway.state.port
  try {
    const models = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer accounts-master-key' } }).then((r) => r.json())
    assert.equal(models.data.some((row) => row.id.indexOf('stub:') === 0), false, '凭据全过期的渠道默认不再列出')
    assert.equal(models.xiom.deadProviders.includes('stub'), true)
    assert.ok(models.xiom.deadModels >= 1, '摘掉多少行也要说清楚')
    /* 排查「模型怎么不见了」时仍能看到它们和原因：?all=1。 */
    const all = await fetch(base + '/v1/models?all=1', { headers: { authorization: 'Bearer accounts-master-key' } }).then((r) => r.json())
    const stubRow = all.data.find((row) => row.id.indexOf('stub:') === 0)
    assert.equal(stubRow.xiom.state, 'dead')
    assert.equal(stubRow.xiom.credential, 'expired')
    const healthy = await fetch(base + '/v1/models?healthy=1', { headers: { authorization: 'Bearer accounts-master-key' } }).then((r) => r.json())
    assert.equal(healthy.data.some((row) => row.id.indexOf('stub:') === 0), false, '凭据过期的渠道不能出现在 healthy 列表里')

    /* 凭据续上之后，下一次请求它就恢复正常。 */
    writeState(stateFile, [{ id: 'cred-stub', provider: 'stub', expiresAt: Date.now() + 100 * HOUR }])
    /* 重新授权之后要能立刻看到恢复：面板的「重新读取」拿的就是强制刷新。 */
    accounts.snapshot(Date.now(), true)
    const after = await fetch(base + '/v1/models', { headers: { authorization: 'Bearer accounts-master-key' } }).then((r) => r.json())
    const afterRow = after.data.find((row) => row.id.indexOf('stub:') === 0)
    assert.ok(afterRow !== undefined, '续上凭据后模型重新出现')
    assert.equal(afterRow.xiom.credential, 'ok')
    assert.notEqual(afterRow.xiom.state, 'dead', '续上凭据后不该再被当成死渠道')
  } finally {
    await gateway.stop()
    await stub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
