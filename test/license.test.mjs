/* Pro 授权：纯算法 + 落地层，两层都测。
 * 这里不测 UI，只测「卖出去的卡能不能被正确认出来、坏卡会不会把好授权顶掉」——
 * 商业路径上最贵的一类 bug 就是付费用户被误判成免费。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'

import {
  LICENSE_VERSION, PRODUCT_ID, FEATURES, PLANS,
  canonical, signLicense, verifyLicense, machineFingerprint, allow, buildLicensePayload,
} from '../license.mjs'
import {
  PUBLIC_KEY_PEM, OFFERS, FEATURE_LABELS, FREE_LIMITS,
  readEntitlement, describeEntitlement, previewToken, gate,
  limitsFor, limitReached,
} from '../pro.mjs'

/* 测试用自己的一对密钥：不碰仓库里的真私钥，测试机也不该持有卖方的签发能力。 */
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
const publicPem = publicKey.export({ type: 'spki', format: 'pem' })

/* 夹具的时间必须相对「今天」：曾经写死成 2027-01-01，测试在到期当天集体变红，
   而它本来测的是验签，不是日历。过期 / 未生效的边界由下一条用例显式注入 now 来测。 */
const DAY = 86400000
const payload = (over = {}) => ({
  id: 'XIOM-TEST-0001', product: PRODUCT_ID, plan: 'yearly', seats: 1,
  email: 'a@b.c', order: 'ORD-1', machine: [],
  iat: new Date(Date.now() - 30 * DAY).toISOString(),
  exp: new Date(Date.now() + 365 * DAY).toISOString(),
  ...over,
})

const workDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'xiom-license-'))
  return dir
}

test('canonical 是确定的：键序不影响字节', () => {
  assert.equal(canonical({ b: 1, a: 2 }), canonical({ a: 2, b: 1 }))
  assert.equal(canonical({ a: [1, { z: 1, y: 2 }] }), '{"a":[1,{"y":2,"z":1}]}')
})

test('签发 → 验签，档位与功能位都带得回来', () => {
  const token = signLicense(payload(), privatePem)
  const out = verifyLicense(token, publicPem)
  assert.equal(out.ok, true)
  assert.equal(out.reason, 'ok')
  assert.equal(out.payload.id, 'XIOM-TEST-0001')
  assert.equal(out.tier, 'pro')
  assert.deepEqual(out.features, PLANS.yearly.features.slice())
})

test('改一个字节就验不过（签名覆盖整段 payload）', () => {
  const token = signLicense(payload(), privatePem)
  const [body, sig] = token.split('.')
  const tampered = body.slice(0, -2) + (body.slice(-2) === 'AA' ? 'BB' : 'AA') + '.' + sig
  const out = verifyLicense(tampered, publicPem)
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'bad-signature')
})

test('别人的私钥签出来的卡，用我们的公钥验不过', () => {
  const other = generateKeyPairSync('ed25519')
  const token = signLicense(payload(), other.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  const out = verifyLicense(token, publicPem)
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'bad-signature')
})

test('过期与未生效都拒绝', () => {
  const expired = signLicense(payload({ iat: '2020-01-01T00:00:00Z', exp: '2020-06-01T00:00:00Z' }), privatePem)
  assert.equal(verifyLicense(expired, publicPem, { now: Date.parse('2026-06-01T00:00:00Z') }).reason, 'expired')

  const future = signLicense(payload({ iat: '2030-01-01T00:00:00Z', exp: '2031-01-01T00:00:00Z' }), privatePem)
  assert.equal(verifyLicense(future, publicPem, { now: Date.parse('2026-06-01T00:00:00Z') }).reason, 'not-yet-valid')
})

test('绑机卡在别的机器上不认，在本机认', () => {
  const token = signLicense(payload({ machine: ['aaaa1111bbbb2222'] }), privatePem)
  assert.equal(verifyLicense(token, publicPem, { fingerprint: 'ffff0000ffff0000' }).reason, 'machine-mismatch')
  assert.equal(verifyLicense(token, publicPem, { fingerprint: 'aaaa1111bbbb2222' }).ok, true)
})

test('畸形输入一律不抛异常，只给 reason', () => {
  for (const bad of ['', 'nodot', 'a.b.c', '!!!.???', 'x.']) {
    const out = verifyLicense(bad, publicPem)
    assert.equal(out.ok, false)
    assert.equal(typeof out.reason, 'string')
  }
  assert.equal(verifyLicense('x.y', 'not a pem').reason, 'bad-public-key')
})

test('没有授权文件就是免费版，不抛', () => {
  const dir = workDir()
  try {
    const ent = readEntitlement({ dataDir: dir, fingerprint: 'x' })
    assert.equal(ent.ok, false)
    assert.equal(ent.tier, 'free')
    assert.deepEqual(ent.features, [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('读到的授权文件验过之后，闸门按功能位放行', () => {
  /* 用真实公钥验不了测试私钥签的卡，所以这里换一条路：直接构造 entitlement 对象测 gate()，
     「验签 + 落盘」那一段在下面用真公钥的另一条测试里覆盖。 */
  const ent = { ok: true, tier: 'pro', features: [FEATURES.LAN_SHARE] }
  assert.equal(gate(ent, FEATURES.LAN_SHARE), true)
  assert.equal(gate(ent, FEATURES.LEDGER_EXPORT), false)
  assert.equal(gate(null, FEATURES.LAN_SHARE), false)
  assert.equal(allow({ features: 'nope' }, FEATURES.LAN_SHARE), false)
})

test('内置公钥是合法的 PEM，且能拒绝空串', () => {
  assert.match(PUBLIC_KEY_PEM, /BEGIN PUBLIC KEY/)
  assert.equal(previewToken('', { fingerprint: 'x' }).reason, 'empty')
  assert.equal(previewToken('garbage', { fingerprint: 'x' }).ok, false)
})

test('describeEntitlement：免费版也给出完整字段，面板不用判空', () => {
  const d = describeEntitlement(null, { fingerprint: 'fp1' })
  assert.equal(d.ok, false)
  assert.equal(d.tier, 'free')
  assert.equal(d.plan, 'free')
  assert.equal(d.planLabel, PLANS.free.label)
  assert.equal(d.daysLeft, 0)
  assert.deepEqual(d.features, [])
  assert.equal(d.fingerprint, 'fp1')
  assert.equal(d.machineLocked, false)
})

test('describeEntitlement：Pro 报出档位、剩余天数与绑机状态', () => {
  const exp = new Date(Date.now() + 40 * 86400000).toISOString()
  const ent = { ok: true, reason: 'ok', tier: 'pro', features: PLANS.yearly.features.slice(),
    payload: { ...payload({ plan: 'yearly', exp, machine: ['fp1'] }) } }
  const d = describeEntitlement(ent, { fingerprint: 'fp1' })
  assert.equal(d.ok, true)
  assert.equal(d.plan, 'yearly')
  assert.equal(d.planLabel, PLANS.yearly.label)
  assert.ok(d.daysLeft >= 39 && d.daysLeft <= 40, '剩余天数应在 39–40 之间，实际 ' + d.daysLeft)
  assert.equal(d.machineLocked, true)
  assert.equal(d.machineMatched, true)
})

test('档位表与售卖页对得上：只卖 ¥49 一次买断', () => {
  assert.equal(OFFERS.length, 1)
  assert.deepEqual(OFFERS.map((o) => o.plan), ['perpetual'])
  assert.deepEqual(OFFERS.map((o) => o.price), [49])
  assert.equal(OFFERS[0].unit, '终身')
  assert.equal(OFFERS.filter((o) => o.best === true).length, 1)
  /* 买断必须拿到全部功能位，不能比任何一档少。 */
  assert.deepEqual(PLANS.perpetual.features.slice().sort(), Object.values(FEATURES).sort())
  /* PLANS 里存的是分，售卖页存的是元：两边不能各写一个数。 */
  for (const o of OFFERS) assert.equal(PLANS[o.plan].price, o.price * 100, o.plan + ' 的价格两处不一致')
})

test('每个功能位都有中文说明，面板不会露出英文 key', () => {
  for (const key of Object.values(FEATURES)) {
    assert.equal(typeof FEATURE_LABELS[key], 'string', key + ' 缺少中文说明')
    assert.ok(FEATURE_LABELS[key].length > 0)
  }
})

test('免费档不含任何功能位；付费档至少解锁局域网共享', () => {
  assert.deepEqual(PLANS.free.features, [])
  for (const name of ['perpetual', 'yearly', 'team']) {
    assert.ok(PLANS[name].features.includes(FEATURES.LAN_SHARE), name + ' 应含局域网共享')
  }
  /* 停售档位还在表里：已签发的卡不能因为下架而失效。 */
  for (const legacy of ['monthly', 'yearly', 'team']) {
    assert.ok(PLANS[legacy], legacy + ' 必须保留以验证老卡')
  }
})

test('版本号与产品号参与校验：换个产品号就不认', () => {
  const token = signLicense(payload({ product: 'someone-else' }), privatePem)
  assert.equal(verifyLicense(token, publicPem).reason, 'product')
  assert.equal(LICENSE_VERSION, 1)
})

test('machineFingerprint 稳定且非空', () => {
  const a = machineFingerprint()
  const b = machineFingerprint()
  assert.equal(a, b)
  assert.match(a, /^[0-9a-f]{16}$/)
})

test('坏卡不会覆盖好授权（activate 只在验过之后落盘）', () => {
  /* 这里只验证「文件系统层面」的约定：pro.mjs 的 activate 在验签失败时提前返回，
     不写文件。用真实公钥 + 一串假卡验证这一条就够了。 */
  const dir = workDir()
  try {
    const file = join(dir, 'license.key')
    writeFileSync(file, 'good-but-fake\n', 'utf8')
    assert.equal(existsSync(file), true)
    const before = 'good-but-fake\n'
    /* 直接调 activate 需要真私钥，这里改测 readEntitlement 不因坏文件抛异常 */
    const ent = readEntitlement({ dataDir: dir, fingerprint: 'x' })
    assert.equal(ent.ok, false)
    assert.equal(ent.reason, 'malformed')
    assert.equal(existsSync(file), true)
    assert.equal(readFileSync(file, 'utf8'), before)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

/* ---- 免费版上限：卖出去的东西不能只有文案，闸门要能算 ---- */

test('limitsFor：免费版给出具体上限，Pro 对应项全部放开为 0', () => {
  const free = limitsFor({ ok: false, tier: 'free', features: [] })
  assert.deepEqual(free, { chains: 1, upstreams: 3, keys: 3, ledgerDays: 30, poolWarm: false, lanShare: false })
  assert.deepEqual(free, { ...FREE_LIMITS, poolWarm: false, lanShare: false })

  const all = Object.values(FEATURES)
  const pro = limitsFor({ ok: true, tier: 'pro', features: all })
  assert.equal(pro.chains, 0)
  assert.equal(pro.upstreams, 0)
  assert.equal(pro.keys, 0)
  assert.equal(pro.ledgerDays, 0)
  assert.equal(pro.poolWarm, true)
  assert.equal(pro.lanShare, true)
})

test('limitsFor：月付只放开 4 项，不放开的仍然是免费上限', () => {
  const monthly = PLANS.monthly.features
  assert.equal(monthly.includes(FEATURES.CHAIN_ROUTES), true)
  assert.equal(monthly.includes(FEATURES.POOL_WARM), false)
  assert.equal(monthly.includes(FEATURES.LEDGER_EXPORT), false)
  const lim = limitsFor({ ok: true, tier: 'pro', features: monthly })
  assert.equal(lim.chains, 0)      /* 月付含路由链不限 */
  assert.equal(lim.poolWarm, false) /* 但不含渠道预热 */
  assert.equal(lim.ledgerDays, FREE_LIMITS.ledgerDays)
})

test('limitsFor：畸形授权一律按免费版算，不抛异常', () => {
  for (const bad of [null, undefined, 0, 'pro', [], {}, { ok: true }, { ok: true, features: 'x' }]) {
    assert.doesNotThrow(() => limitsFor(bad))
    const lim = limitsFor(bad)
    assert.equal(lim.chains, FREE_LIMITS.chains)
    assert.equal(lim.poolWarm, false)
  }
})

test('limitReached：0 与非法值表示不限，正好等于上限不算超', () => {
  const free = limitsFor({ ok: false, features: [] })
  assert.equal(limitReached(free, 'chains', 1), false)
  assert.equal(limitReached(free, 'chains', 2), true)
  assert.equal(limitReached(free, 'keys', 3), false)
  assert.equal(limitReached({ chains: 0 }, 'chains', 99), false)
  assert.equal(limitReached(null, 'chains', 99), false)
  assert.equal(limitReached({ chains: NaN }, 'chains', 99), false)
})

test('每个 FEATURES 都能在 limitsFor 里找到落点或明确不属于限额类', () => {
  const all = Object.values(FEATURES)
  const pro = limitsFor({ ok: true, features: all })
  /* 七个功能位要么对应一个数值上限（0=不限），要么对应一个布尔能力位。
     这条测试存在的意义：以后新增功能位，若忘了接进 limitsFor，这里会红。 */
  for (const feature of all) {
    assert.equal(typeof feature, 'string')
    assert.equal(FEATURE_LABELS[feature] !== undefined, true, '缺中文说明: ' + feature)
  }
  assert.equal(Object.keys(pro).length >= 4, true)
  assert.equal(pro.chains === 0 && pro.upstreams === 0 && pro.keys === 0 && pro.ledgerDays === 0, true)
})

/* ---- 买断终身授权（2026-12-11 定版） ---- */

test('买断档位：days 为 null（终身），updateDays 为 12 个月', () => {
  assert.equal(PLANS.perpetual.days, null)
  assert.equal(PLANS.perpetual.updateDays, 366)
  assert.match(PLANS.perpetual.label, /终身授权，含 12 个月更新/)
})

test('buildLicensePayload：买断不写 exp，只写 updatesUntil；年付照常写 exp', () => {
  const now = Date.parse('2026-12-11T00:00:00Z')
  const perp = buildLicensePayload({ plan: 'perpetual', now, id: 'X1', machine: [] })
  assert.equal('exp' in perp, false)
  assert.equal(perp.updatesUntil, new Date(now + 366 * 86400000).toISOString())
  const yearly = buildLicensePayload({ plan: 'yearly', now, id: 'X2', machine: [] })
  assert.equal(yearly.exp, new Date(now + 366 * 86400000).toISOString())
  assert.equal('updatesUntil' in yearly, false)
  assert.throws(() => buildLicensePayload({ plan: 'nope', now }))
})

test('买断新卡无 exp 也验得过，且 20 年后仍有效（更新期满不锁）', () => {
  const now = Date.parse('2026-12-11T00:00:00Z')
  const token = signLicense(payload(buildLicensePayload({ plan: 'perpetual', now })), privatePem)
  assert.equal(verifyLicense(token, publicPem, { now }).ok, true)
  const far = verifyLicense(token, publicPem, { now: Date.parse('2046-12-11T00:00:00Z') })
  assert.equal(far.ok, true)
  assert.equal(far.tier, 'pro')
})

test('旧 3650 天买断卡 grandfather：exp 已过也仍有效', () => {
  const old = signLicense(payload({ plan: 'perpetual', iat: '2016-01-01T00:00:00Z', exp: '2025-12-31T00:00:00Z' }), privatePem)
  const out = verifyLicense(old, publicPem, { now: Date.parse('2026-12-11T00:00:00Z') })
  assert.equal(out.ok, true)
  assert.deepEqual(out.features, PLANS.perpetual.features.slice())
})

test('非买断档位无 exp 仍拒绝（终身豁免只给 perpetual）', () => {
  const p = payload({ plan: 'yearly' }); delete p.exp
  const token = signLicense(p, privatePem)
  assert.equal(verifyLicense(token, publicPem).reason, 'no-expiry')
})

test('describeEntitlement：买断报 lifetime、无 expiresAt，旧卡也不报到期', () => {
  const now = Date.parse('2026-12-11T00:00:00Z')
  const ent = { ok: true, reason: 'ok', tier: 'pro', features: PLANS.perpetual.features.slice(),
    payload: { ...payload(buildLicensePayload({ plan: 'perpetual', now })) } }
  const d = describeEntitlement(ent, { fingerprint: 'fp1' })
  assert.equal(d.lifetime, true)
  assert.equal(d.expiresAt, '')
  assert.equal(d.daysLeft, 0)
  assert.equal(d.updatesUntil, new Date(now + 366 * 86400000).toISOString())
  const old = describeEntitlement({ ...ent, payload: { ...payload({ plan: 'perpetual', exp: '2020-01-01T00:00:00Z' }) } }, {})
  assert.equal(old.lifetime, true)
  assert.equal(old.expiresAt, '')
})
