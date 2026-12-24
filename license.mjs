/* XIOM Pro 授权核心（零依赖，ESM）
 * ---------------------------------------------------------------------------
 * 设计目标：
 *   1) 离线可验证：买家机器不联网也能判定授权，不让付费用户因为断网被锁；
 *   2) 私钥只在卖方手里：产品里只嵌公钥，泄露 exe 也签不出新 license；
 *   3) 可绑机可浮动：machine 为空 = 任意机器可用（个人版），填写 = 限量绑机（团队版）；
 *   4) 篡改必失败：payload 任何一位改动都会让 Ed25519 验签不通过。
 *
 * token 形状： base64url(canonicalPayloadJson) + "." + base64url(signature)
 * 签名对象： canonicalPayloadJson 的 UTF-8 字节（不是 base64 文本）
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const LICENSE_VERSION = 1
export const PRODUCT_ID = 'xiom-pro'

/* 可以按档位打包的功能位。免费版永远拿到 []，付费档位才解锁。 */
export const FEATURES = Object.freeze({
  LAN_SHARE: 'lan-share',              // 局域网共享网关（一台机器给全组用）
  MULTI_UPSTREAM: 'multi-upstream',    // 上游数量不设上限
  UNLIMITED_KEYS: 'unlimited-keys',    // 网关密钥不设上限
  CHAIN_ROUTES: 'chain-routes',        // 路由链不限条数与层数
  LEDGER_EXPORT: 'ledger-export',      // 用量账本超过 30 天 + 自动报表
  POOL_WARM: 'pool-warm',              // 渠道预热与自动恢复
  PRIORITY_SUPPORT: 'priority-support',// 优先支持（私有 issue / 远程协助）
})

/* 在售只有两档：免费版与 ¥49 一次买断。
 * monthly / yearly / team 已停止销售，但签过的卡必须继续有效 —— 删掉键会让老买家
 * 一升级就掉回免费版。所以定义留着，只是不出现在 OFFERS（售卖页）里。 */
export const PLANS = Object.freeze({
  free:       { label: '免费版', price: 0,    days: 0,    features: [] },
  trial:      { label: '试用版（14 天）', price: 0,    days: 14,   features: [FEATURES.LAN_SHARE, FEATURES.MULTI_UPSTREAM, FEATURES.UNLIMITED_KEYS, FEATURES.CHAIN_ROUTES, FEATURES.LEDGER_EXPORT, FEATURES.POOL_WARM] },
  perpetual:  { label: 'Pro 买断（终身授权，含 12 个月更新）', price: 4900, days: null, updateDays: 366, features: [FEATURES.LAN_SHARE, FEATURES.MULTI_UPSTREAM, FEATURES.UNLIMITED_KEYS, FEATURES.CHAIN_ROUTES, FEATURES.LEDGER_EXPORT, FEATURES.POOL_WARM, FEATURES.PRIORITY_SUPPORT] },
  /* 停售的历史档位：仅为已签发的卡保留验签能力。 */
  monthly:    { label: 'Pro 月付（已停售）', price: 4900, days: 31,  features: [FEATURES.LAN_SHARE, FEATURES.MULTI_UPSTREAM, FEATURES.UNLIMITED_KEYS, FEATURES.CHAIN_ROUTES] },
  yearly:     { label: 'Pro 年付（已停售）', price: 39900, days: 366, features: [FEATURES.LAN_SHARE, FEATURES.MULTI_UPSTREAM, FEATURES.UNLIMITED_KEYS, FEATURES.CHAIN_ROUTES, FEATURES.LEDGER_EXPORT, FEATURES.POOL_WARM, FEATURES.PRIORITY_SUPPORT] },
  team:       { label: '团队版（已停售）', price: 149900, days: 366, features: [FEATURES.LAN_SHARE, FEATURES.MULTI_UPSTREAM, FEATURES.UNLIMITED_KEYS, FEATURES.CHAIN_ROUTES, FEATURES.LEDGER_EXPORT, FEATURES.POOL_WARM, FEATURES.PRIORITY_SUPPORT] },
})

/* ---------------------------------------------------------------- 编解码 */
const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64u = (str) => Buffer.from(String(str).replace(/-/g, '+').replace(/_/g, '/'), 'base64')

/** 确定性 JSON：键按字典序，保证「同一份 payload 永远签出同一串字节」。 */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}'
}

/* ---------------------------------------------------------- 机器指纹 */
/** Windows 取 MachineGuid；取不到时退回 hostname+cpu 型号。结果稳定、可复现。 */
export function machineFingerprint() {
  const parts = []
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
        encoding: 'utf8', windowsHide: true, timeout: 4000,
      })
      const m = out.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{8,})/i)
      if (m) parts.push('guid:' + m[1].toLowerCase())
    } catch { /* 无注册表权限时退回下面 */ }
  }
  if (parts.length === 0) {
    parts.push('host:' + String(os.hostname()).toLowerCase())
    try { parts.push('cpu:' + String(os.cpus()?.[0]?.model ?? '')) } catch { /* ignore */ }
  }
  if (parts.length === 0) parts.push('user:' + (os.userInfo?.().username ?? 'unknown'))
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16)
}

/* ------------------------------------------------------------- 签发 */
/**
 * 按档位组装待签 payload。买断（perpetual）是终身授权：不写 exp，
 * 只写 updatesUntil（签发后 12 个月，更新期满不影响继续使用已购版本）；
 * 其余档位 exp = iat + days。售卖台/手动发卡都应走这里，避免各写一套天数。
 */
export function buildLicensePayload({ plan = 'yearly', now = Date.now(), ...fields } = {}) {
  const def = PLANS[plan]
  if (!def) throw new Error('unknown plan: ' + plan)
  const iat = new Date(now).toISOString()
  const payload = { ...fields, plan, iat }
  delete payload.exp
  delete payload.updatesUntil
  if (def.days === null) {
    payload.updatesUntil = new Date(now + (def.updateDays ?? 366) * 86400000).toISOString()
  } else {
    payload.exp = new Date(now + def.days * 86400000).toISOString()
  }
  return payload
}

export function signLicense(payload, privateKeyPem) {
  const body = canonical({ ...payload, v: LICENSE_VERSION, product: payload.product ?? PRODUCT_ID })
  const key = createPrivateKey(privateKeyPem)
  const sig = sign(null, Buffer.from(body, 'utf8'), key)
  return b64u(Buffer.from(body, 'utf8')) + '.' + b64u(sig)
}

/* ------------------------------------------------------------- 校验 */
/**
 * verifyLicense(token, publicKeyPem, opts)
 * opts.fingerprint 传当前机器指纹（绑机校验）；opts.now 便于测试注入时间。
 * 返回 { ok, payload, features, tier, reason }
 */
export function verifyLicense(token, publicKeyPem, opts = {}) {
  const fail = (reason) => ({ ok: false, reason, payload: null, features: [], tier: 'free' })
  if (typeof token !== 'string' || token.length === 0) return fail('empty')
  const dot = token.indexOf('.')
  if (dot <= 0 || dot === token.length - 1) return fail('malformed')
  const bodyBuf = unb64u(token.slice(0, dot))
  const sigBuf = unb64u(token.slice(dot + 1))

  let key
  try { key = createPublicKey(publicKeyPem) } catch { return fail('bad-public-key') }
  let good = false
  try { good = verify(null, bodyBuf, key, sigBuf) } catch { good = false }
  if (!good) return fail('bad-signature')

  let payload
  try { payload = JSON.parse(bodyBuf.toString('utf8')) } catch { return fail('bad-payload') }
  if (payload.v !== LICENSE_VERSION) return fail('version')
  if (payload.product !== PRODUCT_ID) return fail('product')

  const now = Number.isFinite(opts.now) ? opts.now : Date.now()
  const iat = Date.parse(payload.iat)
  if (Number.isFinite(iat) && iat > now + 86400_000) return fail('not-yet-valid')
  /* 买断是终身授权：不查 exp。新卡不写 exp、只写 updatesUntil；
     旧卡带的是 3650 天 exp，按 grandfather 同样永不过期。 */
  if (payload.plan !== 'perpetual') {
    const exp = Date.parse(payload.exp)
    if (!Number.isFinite(exp)) return fail('no-expiry')
    if (exp < now) return fail('expired')
  }

  if (Array.isArray(payload.machine) && payload.machine.length > 0) {
    const fp = opts.fingerprint ?? machineFingerprint()
    if (!payload.machine.includes(fp)) return fail('machine-mismatch')
  }
  const plan = PLANS[payload.plan] ?? null
  const features = Array.isArray(payload.features) && payload.features.length > 0
    ? payload.features.slice()
    : (plan ? plan.features.slice() : [])
  return { ok: true, reason: 'ok', payload, features, tier: payload.plan === 'free' ? 'free' : 'pro' }
}

/* ------------------------------------------------- 落地：读写授权文件 */
/** 默认路径与 XIOM 的数据目录一致（安装版 %APPDATA%\XIOM\xiom\license.key）。 */
export function licensePath(dataDir) {
  const dir = dataDir ?? (process.platform === 'win32'
    ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'XIOM', 'xiom')
    : path.join(os.homedir(), '.config', 'XIOM', 'xiom'))
  return path.join(dir, 'license.key')
}

/* Read with one retry: an antivirus or indexer holding license.key for a moment used to look
   exactly like "no license" and silently drop a paying user to the free tier. */
export function readLicenseFile(file = licensePath()) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return fs.readFileSync(file, 'utf8').trim() } catch (e) {
      if (e?.code === 'ENOENT') return ''
      if (attempt === 1) return ''
      const pause = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* not here */ } }
      pause(60)
    }
  }
  return ''
}

/* Atomic, like every other file XIOM owns: a crash or power cut mid-write must not leave a
   truncated key, which would read as "no license" and cost the user their activation. */
export function writeLicenseFile(token, file = licensePath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, token.trim() + '\n', 'utf8')
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(tmp, file); break } catch (e) {
      if (attempt >= 5) { try { fs.rmSync(tmp, { force: true }) } catch { /* leave it */ } throw e }
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60) } catch { /* not here */ }
    }
  }
  return file
}

/* 产品里调用这一个函数就够了。没有 license 文件 = 免费版，绝不抛异常。 */
export function currentEntitlement({ publicKeyPem, file, fingerprint, now } = {}) {
  const token = readLicenseFile(file)
  if (!token) return { ok: false, reason: 'no-license', tier: 'free', features: [], payload: null }
  return verifyLicense(token, publicKeyPem, { fingerprint, now })
}

/** 功能闸门：没有该功能位就直接返回 false，由调用方决定是降级还是提示购买。 */
export const allow = (entitlement, feature) => Array.isArray(entitlement?.features) && entitlement.features.includes(feature)
