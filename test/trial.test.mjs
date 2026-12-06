/* 试用档（trial）：14 天、6 项功能位、绑机。
 *
 * 这组测试的由来是一枚线上事故：售卖台的 issueCard() 签完卡立刻自检，
 * 但自检时没把「卡上绑的那台机器」传进去 —— 于是任何绑机卡（试用卡、
 * 买家填了指纹的付费卡）都会 self-verify failed: machine-mismatch，
 * 接口直接 500。此前所有测试都用不绑机的卡，所以一直没露。
 *
 * 所以这里既测「档位定义对不对」，也测「绑机卡必须带指纹才验得过」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'

import {
  LICENSE_VERSION, PRODUCT_ID, FEATURES, PLANS,
  signLicense, verifyLicense,
} from '../license.mjs'
import { OFFERS } from '../pro.mjs'

const newKeys = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    pub: publicKey.export({ type: 'spki', format: 'pem' }),
  }
}

test('trial 档位：14 天、0 元、6 项功能位', () => {
  const t = PLANS.trial
  assert.notEqual(t, undefined, 'PLANS.trial 不存在')
  assert.equal(t.days, 14)
  assert.equal(t.price, 0)
  assert.equal(t.features.length, 6)
})

test('trial 故意不含 priority-support —— 否则没人有理由付费', () => {
  const t = PLANS.trial
  assert.equal(t.features.includes(FEATURES.PRIORITY_SUPPORT), false)
  for (const f of [
    FEATURES.LAN_SHARE, FEATURES.MULTI_UPSTREAM, FEATURES.UNLIMITED_KEYS,
    FEATURES.CHAIN_ROUTES, FEATURES.LEDGER_EXPORT, FEATURES.POOL_WARM,
  ]) {
    assert.equal(t.features.includes(f), true, '试用缺功能位: ' + f)
  }
})

test('trial 不进 OFFERS —— 价格表里不该出现 0 元档', () => {
  assert.equal(OFFERS.some((o) => o.plan === 'trial'), false)
  assert.deepEqual(OFFERS.map((o) => o.plan), ['monthly', 'yearly', 'perpetual', 'team'])
})

test('绑机试用卡：本机验得过，换机器就 machine-mismatch，第 15 天过期', () => {
  const { priv, pub } = newKeys()
  const now = Date.parse('2026-12-06T00:00:00.000Z')
  const payload = {
    v: LICENSE_VERSION,
    product: PRODUCT_ID,
    plan: 'trial',
    id: 'XIOM-TRIAL01-AAAA',
    order: 'XIOM-ORD-TRIAL1-AAA',
    email: 't@example.com',
    iat: new Date(now).toISOString(),
    exp: new Date(now + 14 * 86400000).toISOString(),
    seats: 1,
    machine: ['aaaabbbbccccdddd'],
    features: PLANS.trial.features,
  }
  const token = signLicense(payload, priv)

  const mine = verifyLicense(token, pub, { fingerprint: 'aaaabbbbccccdddd', now })
  assert.equal(mine.ok, true)
  assert.equal(mine.tier, 'pro')
  assert.equal(mine.features.length, 6)

  const other = verifyLicense(token, pub, { fingerprint: 'ffffffffffffffff', now })
  assert.equal(other.ok, false)
  assert.equal(other.reason, 'machine-mismatch')

  const late = verifyLicense(token, pub, { fingerprint: 'aaaabbbbccccdddd', now: now + 15 * 86400000 })
  assert.equal(late.ok, false)
  assert.equal(late.reason, 'expired')
})

test('regression：不给指纹时用的是「本机」指纹，不是卡上那台（当初 500 的根因）', () => {
  const { priv, pub } = newKeys()
  const now = Date.now()
  const boundTo = 'aaaabbbbccccdddd' // 买家的机器，不是这台
  const payload = {
    v: LICENSE_VERSION,
    product: PRODUCT_ID,
    plan: 'yearly',
    id: 'XIOM-SELF01-AAAA',
    order: 'XIOM-ORD-SELF01-AA',
    email: '',
    iat: new Date(now).toISOString(),
    exp: new Date(now + 366 * 86400000).toISOString(),
    seats: 1,
    machine: [boundTo],
    features: PLANS.yearly.features,
  }
  const token = signLicense(payload, priv)

  // 售卖台当初就是这么自检的：没传 fingerprint，于是回落到签发机自己的指纹，
  // 而卡绑的是买家的机器 → 必然 machine-mismatch。签卡因此 500。
  const naive = verifyLicense(token, pub)
  assert.equal(naive.ok, false)
  assert.equal(naive.reason, 'machine-mismatch')

  // 正确做法：用卡上那台机器的指纹去验（server.mjs issueCard 现在的写法）
  const withFp = verifyLicense(token, pub, { fingerprint: boundTo })
  assert.equal(withFp.ok, true)
  assert.equal(withFp.tier, 'pro')
})

test('不绑机的卡（machine 为空）不需要指纹也能验过', () => {
  const { priv, pub } = newKeys()
  const now = Date.now()
  const payload = {
    v: LICENSE_VERSION,
    product: PRODUCT_ID,
    plan: 'monthly',
    id: 'XIOM-FREE01-AAAA',
    order: 'XIOM-ORD-FREE01-AA',
    email: '',
    iat: new Date(now).toISOString(),
    exp: new Date(now + 31 * 86400000).toISOString(),
    seats: 1,
    machine: [],
    features: PLANS.monthly.features,
  }
  const token = signLicense(payload, priv)
  const r = verifyLicense(token, pub)
  assert.equal(r.ok, true)
  assert.equal(r.reason, 'ok')
})
