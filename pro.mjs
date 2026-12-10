/** XIOM Pro —— 授权落地层（零依赖，ESM）
 * ---------------------------------------------------------------------------
 * license.mjs 是纯算法（签名/验签/指纹）；这里才把它接进 XIOM：
 *   1) 内嵌卖方公钥（私钥只在卖方机器上，永不打包）；
 *   2) 授权文件放在 XIOM 自己的数据目录里（dataDir/license.key）；
 *   3) 暴露一个 entitlement() 给 main.mjs 的闸门用，以及 gate() 判定某个功能位。
 *
 * 关键设计：读不到、验不过、过期、绑机不符 —— 一律安静地降级成免费版，
 * 绝不抛异常、绝不阻塞启动。付费用户不会因为一个坏文件打不开软件。
 */
import { join } from 'node:path'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import {
  LICENSE_VERSION, PRODUCT_ID, FEATURES, PLANS,
  verifyLicense, currentEntitlement, allow, machineFingerprint, canonical, buildLicensePayload,
  writeLicenseFile, licensePath,
} from './license.mjs'

export { LICENSE_VERSION, PRODUCT_ID, FEATURES, PLANS, machineFingerprint, canonical, buildLicensePayload }

/* 公钥可以随便公开：它是用来「验」的，不是用来「签」的。 */
export const PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAXyuslqvIrcdVgB7tjGmVBh49rJE3UlgoDYdGw1x4uA8=',
  '-----END PUBLIC KEY-----',
  '',
].join('\n')

export const licenseFileIn = (dataDir) => join(dataDir, 'license.key')

/** 把授权文件读出来验一遍。永远返回一个对象，字段齐全，不给调用方埋 null 雷。 */
export function readEntitlement({ dataDir, fingerprint, now } = {}) {
  const file = dataDir ? licenseFileIn(dataDir) : undefined
  try {
    const ent = currentEntitlement({ publicKeyPem: PUBLIC_KEY_PEM, file: file ?? undefined, fingerprint, now })
    return { ...ent, file: file ?? null }
  } catch (e) {
    return { ok: false, reason: 'read-failed', tier: 'free', features: [], payload: null, file: file ?? null, error: String(e?.message ?? e) }
  }
}

/** 功能闸门：entitlement 里没有这一位就是 false。调用方决定降级还是提示。 */
export const gate = (entitlement, feature) => allow(entitlement, feature)

/** 给面板和自检用的可读摘要：不含任何可被伪造的内容，只是把已验过的结果摊平。 */
export function describeEntitlement(entitlement, { fingerprint } = {}) {
  const p = entitlement?.payload ?? null
  const plan = p && PLANS[p.plan] ? PLANS[p.plan] : PLANS.free
  const lifetime = p?.plan === 'perpetual'
  const exp = !lifetime && p?.exp ? Date.parse(p.exp) : 0
  const daysLeft = Number.isFinite(exp) && exp > 0 ? Math.ceil((exp - Date.now()) / 86400000) : 0
  const updatesUntil = typeof p?.updatesUntil === 'string' ? p.updatesUntil : ''
  const upd = updatesUntil ? Date.parse(updatesUntil) : 0
  const updateDaysLeft = Number.isFinite(upd) && upd > 0 ? Math.max(0, Math.ceil((upd - Date.now()) / 86400000)) : 0
  const machineLocked = Array.isArray(p?.machine) && p.machine.length > 0
  return {
    ok: entitlement?.ok === true,
    reason: String(entitlement?.reason ?? 'no-license'),
    tier: entitlement?.tier === 'pro' ? 'pro' : 'free',
    plan: p?.plan ?? 'free',
    planLabel: plan.label,
    id: p?.id ?? '',
    email: p?.email ?? '',
    order: p?.order ?? '',
    issuedAt: p?.iat ?? '',
    lifetime,
    expiresAt: lifetime ? '' : (p?.exp ?? ''),
    daysLeft,
    updatesUntil,
    updateDaysLeft,
    seats: Number.isFinite(p?.seats) ? p.seats : 1,
    machineLocked,
    machineMatched: machineLocked ? entitlement?.ok === true : true,
    fingerprint: String(fingerprint ?? ''),
    features: Array.isArray(entitlement?.features) ? entitlement.features.slice() : [],
    file: entitlement?.file ?? null,
  }
}

/** 校验一段用户粘贴进来的 token，不改磁盘。 */
export function previewToken(token, { fingerprint, now } = {}) {
  return verifyLicense(String(token ?? '').trim(), PUBLIC_KEY_PEM, { fingerprint, now })
}

/* --------------------------------------------------------- 激活 / 注销 */
/**
 * 粘贴激活：先验，验过才落盘。验不过绝不写文件 —— 免得用户拿一张坏卡把自己的好授权覆盖掉。
 * 返回 { ok, reason, ...describeEntitlement } 供面板直接渲染。
 */
export function activate({ dataDir, token, fingerprint, now } = {}) {
  const trimmed = String(token ?? '').trim()
  if (trimmed === '') return { ok: false, reason: 'empty', ...describeEntitlement(null, { fingerprint }) }
  const checked = verifyLicense(trimmed, PUBLIC_KEY_PEM, { fingerprint, now })
  if (!checked.ok) {
    /* 绑机不符 / 过期 都给出去：用户需要知道是「拿错机器」还是「卡过期」，这两件事的解法完全不同。 */
    return { ok: false, reason: checked.reason, ...describeEntitlement({ ...checked, file: null }, { fingerprint }) }
  }
  const file = dataDir ? licenseFileIn(dataDir) : licensePath()
  try {
    writeLicenseFile(trimmed, file)
  } catch (e) {
    return { ok: false, reason: 'write-failed', error: String(e?.message ?? e), ...describeEntitlement({ ...checked, file }, { fingerprint }) }
  }
  return { ok: true, reason: 'ok', ...describeEntitlement({ ...checked, file }, { fingerprint }) }
}

/** 注销：删掉授权文件，回到免费版。删不掉也不抛。 */
export function deactivate({ dataDir } = {}) {
  const file = dataDir ? licenseFileIn(dataDir) : licensePath()
  try { if (existsSync(file)) unlinkSync(file) } catch { /* 只读目录等情形：当作已注销 */ }
  return { ok: true, ...describeEntitlement(null, {}) }
}

/* --------------------------------------------------------------- 售卖页 */
/** 面板要展示的档位：价格用「元」给人看，PLANS 里存的是分。 */
export const OFFERS = [
  { plan: 'monthly', label: 'Pro 月付', price: 49, unit: '月', note: '先试一个月，随时停' },
  { plan: 'yearly', label: 'Pro 年付', price: 399, unit: '年', note: '最划算：相当于 ¥33/月', best: true },
  { plan: 'perpetual', label: 'Pro 买断', price: 699, unit: '终身', note: '终身授权，含 12 个月更新，之后可继续用' },
  { plan: 'team', label: '团队版', price: 1499, unit: '年', note: '5 席位，一台机器给全组用' },
]

/** 每一项 Pro 功能位的中文说法：面板与自检共用，避免两处写岔。 */
export const FEATURE_LABELS = {
  [FEATURES.LAN_SHARE]: '局域网共享（一台机器给全组用）',
  [FEATURES.MULTI_UPSTREAM]: '上游数量不设上限',
  [FEATURES.UNLIMITED_KEYS]: '网关密钥不设上限',
  [FEATURES.CHAIN_ROUTES]: '路由链不限条数与层数',
  [FEATURES.LEDGER_EXPORT]: '账本保留超过 30 天 + 自动报表',
  [FEATURES.POOL_WARM]: '渠道预热与自动恢复',
  [FEATURES.PRIORITY_SUPPORT]: '优先支持（私有 issue / 远程协助）',
}

/* --------------------------------------------------------------- 免费版上限
   这里定义「免费版够用到什么程度」，main.mjs 与渲染层都读同一份，避免三处写岔。
   0 表示不限 —— 面板拿 0 就知道该画「不限」而不是「0 条」。 */
export const FREE_LIMITS = Object.freeze({
  chains: 1,        // 路由链条数（含层数）：一个人自己用一条主链够了
  upstreams: 3,     // 自己登记的上游数量
  keys: 3,          // 附加网关密钥条数（主密钥始终有效，不算在内）
  ledgerDays: 30,   // 账本导出与自动报表的时间窗口（天）
})

/**
 * 把授权翻译成一组具体上限。
 *
 * 一个函数吃下全部判断，闸门、自检、渲染层面板读的是同一个答案：不会有
 * 「面板说能建第 4 条密钥、后端却 402」这种自相矛盾。
 * `poolWarm` / `lanShare` 是布尔能力位，不是数量。
 */
export function limitsFor(entitlement) {
  const ok = entitlement !== null && typeof entitlement === 'object' && entitlement.ok === true
  const has = (feature) => ok && Array.isArray(entitlement.features) && entitlement.features.includes(feature)
  return {
    chains: has(FEATURES.CHAIN_ROUTES) ? 0 : FREE_LIMITS.chains,
    upstreams: has(FEATURES.MULTI_UPSTREAM) ? 0 : FREE_LIMITS.upstreams,
    keys: has(FEATURES.UNLIMITED_KEYS) ? 0 : FREE_LIMITS.keys,
    ledgerDays: has(FEATURES.LEDGER_EXPORT) ? 0 : FREE_LIMITS.ledgerDays,
    poolWarm: has(FEATURES.POOL_WARM),
    lanShare: has(FEATURES.LAN_SHARE),
  }
}

/** 一句话说清「还能不能再来一条」：用于 402 与面板提示。 */
export function limitReached(limits, kind, wanted) {
  const cap = Number(limits?.[kind])
  if (!Number.isFinite(cap) || cap <= 0) return false
  return Number(wanted) > cap
}
