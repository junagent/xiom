/* 池子渠道的自动风险标签：没有这一步，六个 xiom/* 别名在这台机器上没有一个候选
   （实测 xiom/auto 恒 503 risk_excluded）。这里固化四条：新渠道补标、重复调用不写盘、
   用户自己改过的标签不动、已有依据的标签不动。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRoutingConfig } from '../routing-config.mjs'

const temp = mkdtempSync(join(tmpdir(), 'xiom-login-tags-'))
test.after(() => rmSync(temp, { recursive: true, force: true }))

const make = () => createRoutingConfig({ dataDir: join(temp, 'd' + Math.random().toString(36).slice(2)), log: () => {} })

test('第一次见到的登录渠道自动标为 subscription_login（可进自动路由）', () => {
  const config = make()
  assert.equal(config.channelMetaOf('buddy').riskTag, 'terms_unverified')
  const tagged = config.ensureLoginTags(['buddy', 'raccoon'])
  assert.deepEqual(tagged, ['buddy', 'raccoon'])
  const meta = config.channelMetaOf('buddy')
  assert.equal(meta.riskTag, 'subscription_login')
  assert.notEqual(meta.riskBasis, '')
  const audit = config.auditLog().filter((e) => e.channel === 'buddy' && e.field === 'riskTag')
  assert.equal(audit.length, 1)
  assert.equal(audit[0].actor, 'system')
  assert.equal(audit[0].from, 'terms_unverified')
  assert.equal(audit[0].to, 'subscription_login')
})

test('同一个渠道重复调用不再写盘，也不重复记审计', () => {
  const config = make()
  config.ensureLoginTags(['buddy'])
  assert.deepEqual(config.ensureLoginTags(['buddy', '']), [])
  assert.equal(config.auditLog().filter((e) => e.channel === 'buddy').length, 1)
})

test('用户自己改过的标签不被覆盖', () => {
  const config = make()
  config.setChannelMeta('trae', { riskTag: 'avoid_auto' }, { actor: 'user' })
  assert.deepEqual(config.ensureLoginTags(['trae']), [])
  assert.equal(config.channelMetaOf('trae').riskTag, 'avoid_auto')
})

test('已有风险依据的渠道不被覆盖', () => {
  const config = make()
  config.setChannelMeta('loomy', { riskTag: 'terms_unverified', riskBasis: '待核实服务条款' }, { actor: 'system' })
  assert.deepEqual(config.ensureLoginTags(['loomy']), [])
  assert.equal(config.channelMetaOf('loomy').riskBasis, '待核实服务条款')
})

test('验证记录不被标签补写抹掉', () => {
  const config = make()
  config.noteVerified('buddy', { capabilities: { streaming: { status: 'verified' } }, verifyMethod: ['minimal_request'] })
  config.ensureLoginTags(['buddy'])
  const meta = config.channelMetaOf('buddy')
  assert.equal(meta.riskTag, 'subscription_login')
  assert.deepEqual(meta.verifyMethod, ['minimal_request'])
  assert.equal(meta.capabilities.streaming.status, 'verified')
})
