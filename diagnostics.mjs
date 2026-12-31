/* Diagnostics bundle: everything a maintainer needs to answer "why did it fail on my machine",
   in one zip the user can hand over. Two rules govern this file:
     1. No secret ever leaves the machine in cleartext. Keys, DPAPI blobs and master keys are
        replaced by shape-preserving masks (first 4 + dots + last 4 at most).
     2. Nothing here may throw on the app's main thread. A diagnostic tool that breaks the app
        is worse than no diagnostic tool, so every collector is wrapped and reduced to text.
   Pure Node: no electron import, so it is unit-testable and reusable from the CLI. */
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'

/* --- zip ------------------------------------------------------------------------------- */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export const crc32 = (buffer) => {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/* A ZIP written by hand: entries arrive as text, so deflate-at-level-9 and a date-only timestamp are
   enough (no clock in the archive means two bundles of the same data are byte-identical). */
const dosDate = (d) => (((d.getFullYear() - 1980) & 0x7f) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()

export function buildZip(entries, options = {}) {
  const when = options.when instanceof Date ? options.when : new Date()
  const time = 0 /* 00:00:00 */
  const date = dosDate(when)
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = String(entry.name).replace(/\\/g, '/')
    const nameBuf = Buffer.from(name, 'utf8')
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? entry.text ?? ''), 'utf8')
    const deflated = deflateRawSync(raw, { level: 9 })
    const useDeflate = deflated.length < raw.length
    const body = useDeflate ? deflated : raw
    const method = useDeflate ? 8 : 0
    const crc = crc32(raw)
    const flags = /[^\x20-\x7e]/.test(name) ? 0x0800 : 0 /* bit 11: names are UTF-8 */

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBuf, body)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)
    offset += local.length + nameBuf.length + body.length
  }
  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralBuf, end])
}
/* --- masking --------------------------------------------------------------------------- */
/* Shape-preserving: what a maintainer needs is "is it set, how long, does it look like a dpapi
   blob", not the value. Anything that looks like a credential is replaced wholesale. */
/* The host writes 'key MfOsgF…' into its own log at startup — six characters of a live key are
   still six characters, and a support bundle travels. Anything leaving the machine passes here:
   the line survives, the key does not. */
const KEY_SHAPES = [
  [/\b(key|apikey|api[_ -]?key|secret|token|密钥)\s+[A-Za-z0-9_\-]{6,}[\u2026•.]*/gi, '$1 ••••'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._\-+/=]{8,}/gi, '$1 ••••'],
  [/\bxiom-[A-Za-z0-9_\-]{20,}/g, 'xiom-••••'],
]
export function scrubText(text) {
  let out = String(text ?? '')
  for (const [shape, replacement] of KEY_SHAPES) out = out.replace(shape, replacement)
  return out
}
export const maskValue = (value) => {
  const text = String(value ?? '')
  if (text === '') return ''
  if (text.length <= 8) return '••••'
  return text.slice(0, 4) + '••••' + text.slice(-4)
}

const SECRET_KEY = /(key|secret|token|password|passwd|credential|cookie|authorization|apikey)/i

export function maskDeep(value, depth = 0) {
  if (depth > 8) return '[too deep]'
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, depth + 1))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY.test(k) && (typeof v === 'string' || typeof v === 'number')) { out[k] = maskValue(v); continue }
      out[k] = maskDeep(v, depth + 1)
    }
    return out
  }
  return value
}

/* Absolute paths leak the account name; the bundle keeps the tail so it is still navigable. */
export function shortenPath(value) {
  return String(value ?? '').replace(/(^|["'\s(=:])(?:[A-Za-z]:[\\/]+Users[\\/]+|[\\/](?:Users|home)[\\/]+)[^\\/"']+/g, '$1<home>')
}
/* --- collectors ------------------------------------------------------------------------ */
/** The tail of every log file kept on disk, newest first, capped so a bundle stays mailable. */
export function collectLogs(dir, options = {}) {
  const maxFiles = Number(options.maxFiles ?? 7)
  const tailBytes = Number(options.tailBytes ?? 400 * 1024)
  const out = []
  let names = []
  try { names = readdirSync(dir).filter((n) => n.endsWith('.log')) } catch { return out }
  names.sort().reverse()
  for (const name of names.slice(0, maxFiles)) {
    try {
      const full = join(dir, name)
      const size = statSync(full).size
      const text = readFileSync(full, 'utf8')
      const omitted = Math.max(0, text.length - tailBytes)
      const body = omitted > 0 ? '…（前 ' + String(omitted) + ' 字符已省略）\n' + text.slice(-tailBytes) : text
      out.push({ name: 'logs/' + name, text: scrubText(shortenPath(body)), note: size + ' B' })
    } catch { /* a log we cannot read is not worth failing the bundle for */ }
  }
  return out
}

/** A JSON document as pretty text, or a readable stand-in when this install does not have it. */
export function jsonEntry(name, value, options = {}) {
  if (value === undefined || value === null) return { name, text: '（这一项在这台机器上不存在）\n' }
  const text = options.mask === false ? JSON.stringify(value, null, 2) : JSON.stringify(maskDeep(value), null, 2)
  /* maskDeep 只看键名；值里夹带的 Bearer/key …/xiom-… 形状再由 scrubText 抹一遍。 */
  return { name, text: shortenPath(scrubText(text)) + '\n' }
}

/* 每个诊断包根目录都带一份 troubleshoot.md：调用方已经放进去就原样保留，否则用传入的排查数据现生成。 */
export const TROUBLESHOOT_NAME = 'troubleshoot.md'
export function ensureTroubleshoot(entries, input = {}) {
  const list = Array.isArray(entries) ? entries : []
  if (list.some((e) => e && e.name === TROUBLESHOOT_NAME)) return list
  return [...list, { name: TROUBLESHOOT_NAME, text: troubleshootReport(input) }]
}

/** Write the bundle and hand back where it landed. */
export function writeBundle(file, entries, options = {}) {
  const full = ensureTroubleshoot(entries, options.troubleshoot === undefined ? {} : options.troubleshoot)
  const zip = buildZip(full, options)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, zip)
  return { file, bytes: zip.length, entries: full.map((e) => ({ name: e.name, bytes: Buffer.byteLength(String(e.data ?? e.text ?? ''), 'utf8') })) }
}
export function readmeText(stamp = '') {
  const lines = [
    'XIOM 诊断包',
    '',
    '这个包是为排查问题准备的，可以直接发给维护者。里面没有明文密钥：',
    '网关主密钥、附加密钥、上游密钥、DPAPI 密文都只保留「前 4 位 + 后 4 位」的形状，',
    '机器路径里的用户名被替换成 <home>。仍然建议你自己打开看一眼再发出去。',
    '',
    '文件说明：',
    '  README.txt       这一份',
    '  troubleshoot.md  AI 友好排查报告（自检、最近熔断事件、脱敏配置摘要），解压即可读',
    '  manifest.json    版本、平台、时间、本次收集到的文件清单',
    '  health.json      网关自报状态（模型数、通道、超时、并发）',
    '  selfcheck.json   八项自检结果',
    '  settings.json    宿主设置（脱敏）',
    '  keys.json        附加密钥清单（脱敏，sha256 前缀保留）',
    '  upstreams.json   通用上游登记（脱敏）',
    '  catalog.json     模型目录与体检结果',
    '  ledger.json      最近的用量账本（只有元数据，不含对话正文）',
    '  routing.json     意图别名开关/护栏/风险标签/审计记录摘要（不含密钥与 prompt）',
    '  security.json    监听边界与三类密钥保护方式（主密钥/直连上游/附加密钥分别写明）',
    '  logs/*.log       最近几天的日志尾部（本来就是脱敏写入的）',
    '',
    '不想带日志时，生成时选「不含日志」，logs/ 目录就不会出现。',
  ]
  return (stamp === '' ? lines : [lines[0] + '（' + stamp + '）', ...lines.slice(1)]).join('\n') + '\n'
}

/* --- AI-friendly troubleshooting report ------------------------------------------------ */
/* 一份纯文本报告：八项自检、最近熔断事件、脱敏配置摘要。直接贴给 AI 或 Issue 用，不写盘、不联网。
   调用方传进来的每个字段同样按不可信处理：对象键名走 maskDeep，整段再走 scrubText + shortenPath。 */
const CHECK_STATE_LABEL = { ok: '正常', bad: '异常', skip: '跳过' }
export function troubleshootReport(input = {}) {
  const src = input !== null && typeof input === 'object' ? input : {}
  const at = Number.isFinite(Number(src.at)) ? Number(src.at) : Date.now()
  const checks = Array.isArray(src.checks) ? src.checks : []
  const events = Array.isArray(src.breakerEvents) ? src.breakerEvents : []
  const lines = []
  lines.push('# XIOM 排查报告')
  lines.push('版本 ' + String(src.version ?? '未知') + ' · 生成于 ' + new Date(at).toISOString())
  const failed = checks.filter((c) => c && c.ok !== true && c.skipped !== true)
  lines.push('', '## 自检（' + checks.length + ' 项，异常 ' + failed.length + ' 项）')
  if (checks.length === 0) lines.push('（还没有跑过自检）')
  checks.forEach((c, i) => {
    const row = c !== null && typeof c === 'object' ? c : {}
    const state = row.skipped === true ? CHECK_STATE_LABEL.skip : (row.ok === true ? CHECK_STATE_LABEL.ok : CHECK_STATE_LABEL.bad)
    lines.push((i + 1) + '. [' + state + '] ' + String(row.title ?? row.id ?? '未命名') + '：' + String(row.detail ?? ''))
  })
  lines.push('', '## 最近熔断事件（' + events.length + ' 条）')
  if (events.length === 0) lines.push('（没有熔断事件）')
  events.slice(0, 20).forEach((e) => {
    const ev = e !== null && typeof e === 'object' ? e : {}
    const when = Number.isFinite(Number(ev.at)) ? new Date(Number(ev.at)).toISOString() : '时间未知'
    const what = ev.kind === 'channel' ? '渠道 ' + String(ev.channel ?? '') : '模型 ' + String(ev.model ?? '')
    const secs = Math.max(0, Math.round(Number(ev.cooldownMs ?? 0) / 1000))
    lines.push('- ' + when + ' ' + what + ' 熔断，冷却 ' + secs + ' 秒；原因：' + String(ev.reason ?? '未知'))
  })
  lines.push('', '## 配置摘要（已脱敏）')
  lines.push(JSON.stringify(maskDeep(src.config === undefined ? {} : src.config), null, 2))
  return scrubText(shortenPath(lines.join('\n'))) + '\n'
}
