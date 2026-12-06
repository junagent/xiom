import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUpstreams } from '../upstreams.mjs'

/* 这一组测试守着一个很贵的教训：/xiom/upstreams 曾经把 OpenAI 习惯的字段名
   （apiKey / label / baseURL）当成未知字段静默丢掉，返回 200、hasKey:false、0 个模型。
   看起来配好了，其实什么都没存下来。那种「成功了但没生效」比报错难查十倍。 */

const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), 'xiom-up-'))
  return createUpstreams({
    file: join(dir, 'upstreams.json'),
    seal: (s) => 'test:' + Buffer.from(s, 'utf8').toString('base64'),
    unseal: (s) => Buffer.from(s, 'base64').toString('utf8'),
    log: () => {},
  })
}

test('add() accepts OpenAI-style apiKey and baseURL', async () => {
  const up = fresh()
  const made = await up.add({ alias: 'deepseek', baseURL: 'https://api.deepseek.com/v1', apiKey: 'sk-abc' })
  assert.equal(made.alias, 'deepseek')
  assert.equal(made.hasKey, true)
  assert.equal(made.baseUrl, 'https://api.deepseek.com')
})

test('add() accepts label as the alias', async () => {
  const up = fresh()
  const made = await up.add({ label: 'labelled', baseUrl: 'https://a.example.com/v1', key: 'k' })
  assert.equal(made.alias, 'labelled')
  assert.equal(made.hasKey, true)
})

test('add() still accepts the native field names', async () => {
  const up = fresh()
  const made = await up.add({ alias: 'native', baseUrl: 'https://api.example.com/v1', key: 'sk-xyz' })
  assert.equal(made.alias, 'native')
  assert.equal(made.hasKey, true)
})

test('add() without an alias says what it received', async () => {
  const up = fresh()
  await assert.rejects(
    () => up.add({ baseUrl: 'https://x.example.com/v1', key: 'k' }),
    /别名只能用/,
  )
})

test('update() accepts label and apiKey', async () => {
  const up = fresh()
  const made = await up.add({ alias: 'editme', baseUrl: 'https://a.example.com/v1', key: 'old' })
  const changed = await up.update(made.id, { label: 'renamed', apiKey: 'new-key' })
  assert.equal(changed.alias, 'renamed')
  assert.equal(changed.hasKey, true)
})

test('update() accepts baseURL just like add() does', async () => {
  const up = fresh()
  const made = await up.add({ alias: 'moves', baseUrl: 'https://a.example.com/v1', key: 'k' })
  const changed = await up.update(made.id, { baseURL: 'https://b.example.com/v1' })
  assert.equal(changed.baseUrl, 'https://b.example.com')
})

test('a stored key survives a reload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xiom-up-'))
  const opts = {
    file: join(dir, 'upstreams.json'),
    seal: (s) => 'test:' + Buffer.from(s, 'utf8').toString('base64'),
    unseal: (s) => Buffer.from(s, 'base64').toString('utf8'),
    log: () => {},
  }
  const first = createUpstreams(opts)
  const made = await first.add({ alias: 'persist', baseURL: 'https://p.example.com/v1', apiKey: 'sk-persist' })
  assert.equal(made.hasKey, true)
  const second = createUpstreams(opts)
  const again = second.list().find((u) => u.alias === 'persist')
  assert.ok(again, 'the upstream should still be there after a reload')
  assert.equal(again.hasKey, true)
})
