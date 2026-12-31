/** XIOM Desktop — Electron main process. */
import { app, BrowserWindow, shell, dialog, Tray, Menu, nativeImage, clipboard, safeStorage, nativeTheme, session } from 'electron'
import { readFileSync, existsSync, mkdirSync, writeFileSync, appendFileSync, readdirSync, unlinkSync, renameSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes, createHash } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { request as httpRequest } from 'node:http'
import { startBackend, enableRelay, readRelay, readChannelRoster, refreshPoolCatalog, sharePoolModels, modelsForLiveChannels } from './backend.mjs'
import { ensureRelay as ensurePoolRelay, RELAY_RETRY_MS } from './relay-guard.mjs'
import { portIsFree, findFreePort, portOwner, describeOwner } from './ports.mjs'
import { createGateway } from './gateway.mjs'
import { createSnapshots, defaultFiles } from './snapshot.mjs'
import { createUsage } from './usage.mjs'
import { createCatalog, withChannelState } from './catalog.mjs'
import { createRoutingConfig, routingDiagnosticsSummary, guardrailSummary, effectiveGuardrailsOf, INTENT_ALIASES, RISK_TAGS } from './routing-config.mjs'
import { ALIAS_CARDS, auditToCsv, auditToMarkdown, autoEnableConfirmText, channelView, securityPosture, verifyDecision } from './channel-health.mjs'
import { createAccounts, refreshOutcome, waitForExpiry } from './accounts.mjs'
import { ensurePoolHome } from './pool-home.mjs'
import { createUpstreams } from './upstreams.mjs'
import { collectLogs, ensureTroubleshoot, jsonEntry, readmeText, writeBundle, troubleshootReport } from './diagnostics.mjs'
import { listClients, clientPlan, applyClient, revertClient } from './clients.mjs'
import { createLogging } from './logging.mjs'
/* Pro 授权：license.mjs 是纯算法，pro.mjs 才是把它接进 XIOM 的那一层。
   免费版功能不阉割，Pro 解锁的是「团队 / 规模化」那几位（见 FEATURES）。 */
import {
  FEATURES, OFFERS, FEATURE_LABELS, PUBLIC_KEY_PEM,
  readEntitlement, describeEntitlement, activate as activateLicense,
  deactivate as deactivateLicense, previewToken, gate, machineFingerprint,
  FREE_LIMITS, limitsFor,
} from './pro.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const RENDERER = join(HERE, 'renderer')

/* ---- portable mode ----------------------------------------------------------------
   A copy that lives on a USB stick should not write to C:\Users\<name>\AppData. Two ways in:
   the single-exe portable build (electron-builder unpacks it to %TEMP% but tells us where the
   exe really sits, via PORTABLE_EXECUTABLE_DIR), or a marker file next to the exe —
   `xiom-portable.json` or an empty `portable.flag` — for unpacked copies.
   Data then lives in `<exe folder>\XIOM-data\xiom`, next to the program, and unplugging the
   stick takes everything with it. */
const portableData = (() => {
  const bases = [process.env.PORTABLE_EXECUTABLE_DIR, dirname(process.execPath)].filter((p) => typeof p === 'string' && p !== '')
  for (const base of bases) {
    const marked = ['xiom-portable.json', 'portable.flag'].some((name) => {
      try { return existsSync(join(base, name)) } catch { return false }
    })
    /* The portable target always counts as portable, marker or not: that build's whole point
       is that the folder is self-contained. */
    if (marked || (process.env.PORTABLE_EXECUTABLE_DIR === base && base !== '')) return join(base, 'XIOM-data')
  }
  return ''
})()
if (portableData !== '') {
  try {
    mkdirSync(portableData, { recursive: true })
    app.setPath('userData', portableData)
  } catch (e) { console.error('[xiom] portable data dir unusable, falling back to AppData', e) }
}
// The app draws its own caption: Windows paints the top CAPTION_H pixels with SURFACE and the
// three system buttons (snap layouts included) in SYMBOL, so the title bar is the same colour as
// the page instead of the system's light grey. Both values are also exported to the renderer,
// which reserves exactly CAPTION_H pixels for that strip.
const CAPTION_H = 32
const SURFACE = '#040706'
const SYMBOL = '#9aa3af'
// …and the same strip in the client's light ("护眼绿") theme. The client owns the choice; it
// tells us over POST /xiom/caption so the native buttons stay readable instead of light grey
// glyphs on a pale band.
const SURFACE_LIGHT = '#F9FBF7'
const SYMBOL_LIGHT = '#2D3A25'
let captionLight = false
const captionOverlay = () => captionLight
  ? { color: SURFACE_LIGHT, symbolColor: SYMBOL_LIGHT, height: CAPTION_H }
  : { color: SURFACE, symbolColor: SYMBOL, height: CAPTION_H }
const ASSETS = app.isPackaged ? join(process.resourcesPath, 'assets') : join(HERE, 'build')
const ICON = join(ASSETS, 'icon.png')
const ICON_ICO = join(ASSETS, 'icon.ico')
const CLIENT_JS = join(HERE, 'node_modules', 'dsh-xdpool', 'lib', 'client.js')
/* 免费版的「规模化上限」：一个人自己用绰绰有余，够不到的才需要 Pro。
   这两个数只在 main.mjs 里判定，网关本身对密钥数量没有硬上限 —— 免费版也能一直用下去。 */
/* 免费版上游上限只有一个来源：pro.mjs 的 FREE_LIMITS，避免两处数字改一处漏一处。 */
const FREE_UPSTREAM_LIMIT = FREE_LIMITS.upstreams
const FREE_KEY_LIMIT = 3
// The public port belongs to XIOM's own gateway; the pool relay moves behind it.
const GATEWAY_PORT = Number(process.env.XIOM_GATEWAY_PORT ?? 8326)
const RELAY_PORT = Number(process.env.XIOM_RELAY_PORT ?? 8331)
// The UI port must be STABLE across launches: the renderer's localStorage and IndexedDB
// (备份历史, 上次停留的页签, UI 偏好) are scoped to scheme+host+port, so an ephemeral port
// made every restart look like a first run — the 备份 page reported 历史备份 0 even right
// after a successful backup. Probe the stable port first and only fall back when taken.
const UI_PORT = Number(process.env.XIOM_UI_PORT ?? 8325)
// uiPortProbe
/* ---- extra gateway keys ------------------------------------------------------------
   Only sha256 digests live on disk: the plain text exists once, at the moment it is minted,
   and is shown to the user exactly then. A stolen keys.json therefore hands out nothing.
   Same sidecar idea as the theme file — settings.json gets rewritten by the pool. */
const keysFile = () => join(app.getPath('userData'), 'xiom', 'keys.json')
const hashKey = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex')
const mintKey = () => 'xiom-' + randomBytes(24).toString('base64url')
const hintOf = (text) => String(text).slice(0, 7) + '…' + String(text).slice(-4)
const clampInt = (value, low, high, fallback) => {
  const n = Math.trunc(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(high, Math.max(low, n))
}
let keysDoc = { version: 1, maxConcurrent: 32, perChannel: 8, keys: [] }
const loadKeys = () => {
  try {
    const parsed = JSON.parse(readFileSync(keysFile(), 'utf8'))
    keysDoc = {
      version: 1,
      maxConcurrent: clampInt(parsed?.maxConcurrent, 1, 256, 32),
      /* One slow channel used to be able to hold the whole global cap (32) by itself. */
      perChannel: clampInt(parsed?.perChannel, 1, 64, 8),
      keys: Array.isArray(parsed?.keys) ? parsed.keys.filter((e) => e && typeof e.hash === 'string' && typeof e.id === 'string') : [],
    }
  } catch { keysDoc = { version: 1, maxConcurrent: 32, perChannel: 8, keys: [] } }
  return keysDoc
}
const saveKeys = () => {
  try {
    mkdirSync(join(app.getPath('userData'), 'xiom'), { recursive: true })
    writeFileSync(keysFile(), JSON.stringify(keysDoc, null, 2))
  } catch (e) { console.warn('[xiom] could not save keys.json', e?.message) }
}
/** Every reachable IPv4 address, so the UI can show what to put in a phone or a laptop. */
const lanUrls = (port) => {
  const out = []
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const nic of list ?? []) {
        if (nic.family !== 'IPv4' || nic.internal) continue
        out.push('http://' + nic.address + ':' + port + '/v1')
      }
    }
  } catch { /* an interface list we cannot read simply yields no extra URLs */ }
  return out
}

/* ---- persistent log -------------------------------------------------------------
   Kept in logging.mjs: one file per day, seven days kept, secrets redacted. Fatal errors are
   reported through onFatal so this file stays about windows, trays and routes. */
const logging = createLogging({
  dir: () => join(app.getPath('userData'), 'xiom', 'logs'),
  onFatal: (text) => { try { dialog.showErrorBox('XIOM 内部错误', text) } catch {} try { app.quit() } catch {} },
})
const logDir = logging.dir

/** The gateway card masks keys as first4 + 8 dots + last4; staying compatible keeps a
    redacted answer readable instead of turning into a second round of masking. */
const maskKey = (key) => {
  const text = typeof key === 'string' ? key : ''
  if (text.length <= 8) return '•'.repeat(Math.max(4, text.length))
  return text.slice(0, 4) + '••••••••' + text.slice(-4)
}

/* Port questions ("is it free", "who holds it") moved to ports.mjs: three listeners ask them
   now, and the answer has to survive being written into a self-check row. */

const randomKey = () => randomBytes(24).toString('base64url')
/* A fresh token on every launch, handed only to the page we serve. It is what separates "our
   own renderer asking for the gateway key" from any other local process asking on 8325. */
const UI_TOKEN = randomBytes(16).toString('hex')
const uiTokenOk = (req) => {
  const given = String(req.headers['x-xiom-ui'] ?? '')
  return given !== '' && given === UI_TOKEN
}

// ---- gateway key at rest ------------------------------------------------------------------
// The key every client of XIOM's gateway must present used to sit in settings.json in plain
// text, readable by any process running as this user. It is now sealed with Electron's
// safeStorage (DPAPI on Windows, bound to the OS user account) and only ever unsealed into
// this process's memory: the gateway, the tray menu and the 网关 card all read the unsealed
// copy. The plain-text field is migrated on the first launch after the upgrade.
const KEY_ENC_PREFIX = 'dpapi:v1:'
function sealAvailable() { try { return safeStorage.isEncryptionAvailable() } catch { return false } }
function unsealGatewayKey(store) {
  const enc = store?.gatewayKeyEnc
  if (typeof enc === 'string' && enc.startsWith(KEY_ENC_PREFIX)) {
    try { return safeStorage.decryptString(Buffer.from(enc.slice(KEY_ENC_PREFIX.length), 'base64')) }
    catch (e) { console.warn('[xiom] gateway key could not be unsealed:', e?.message) }
  }
  return typeof store?.gatewayKey === 'string' ? store.gatewayKey : ''
}
async function storeGatewayKey(settings, key) {
  if (!key) { await settings.update('xiom', { gatewayKey: undefined, gatewayKeyEnc: undefined }); return }
  if (sealAvailable()) {
    let enc
    try { enc = KEY_ENC_PREFIX + safeStorage.encryptString(key).toString('base64') }
    catch (e) { console.warn('[xiom] gateway key seal failed:', e?.message) }
    if (enc !== undefined) { await settings.update('xiom', { gatewayKeyEnc: enc, gatewayKey: undefined }); return }
  } else console.warn('[xiom] safeStorage unavailable — the gateway key stays in plain text')
  await settings.update('xiom', { gatewayKey: key, gatewayKeyEnc: undefined })
}

if (!app.requestSingleInstanceLock()) app.quit()

let win = null
let tray = null
let backend = null
let gateway = null
let diagnosticsBundle = null
/* 最近一次 /xiom/selfcheck 的结果行，排查报告直接复用，不重复探测。 */
let lastSelfcheck = null
// Rolling config snapshots (see snapshot.mjs): the aggregate, the channel-pack account index and
// the per-channel usage table cannot be rebuilt once a plugin write replaces them.
let snapshots = null
let snapshotTimer = null
/* 账号池插件自己的数据目录（<dataDir>/pool）：凭证、账号索引、聚合渠道都在这里，
   不再与机器上其它宿主共用 ~/.dsh 与 ~/.xdpool。旧文件由 pool-home.mjs 一次性拷贝。 */
let poolHome = ''
/* 通用上游（直连）：用户自己登记的 OpenAI 兼容端点，让 XIOM 在没有账号池的情况下也能转发。 */
let upstreams = null
/* 池子的登录通道名单（/plugins/dsh-xdpool/channels 的缓存）。网关用它分清「登出了的渠道」
   与「根本不是登录渠道的前缀」（聚合 combo、未知条目）。 */
let poolChannels = new Set()
/* ① the call ledger (per-day JSONL) and ② the model catalogue (learned capabilities). Both are
   sidecars in the XIOM data dir: the pool owns settings.json and rewrites it wholesale. */
let usage = null
let catalog = null
let routingConfig = null
let ledgerTimer = null
let accounts = null
/* ③ A probe run is started by the UI and then polled: 70 models at 6 in parallel takes minutes,
   longer than any sane HTTP request. One run at a time keeps the measurement honest. */
let probeJob = null
/* The relay guard, reachable from the tray menu: the timer below repairs on its own within 20
   seconds, but someone staring at a red 自检 row wants a button, not a promise. */
let relayRepair = null
// Closing the window must NOT kill the gateway: XIOM is a router, and every client that points at
// 127.0.0.1:8326 would drop the moment the last window went away. '×' hides to the tray instead;
// the tray menu carries the real 退出. Users who want the old behaviour uncheck the tray item.
let quitting = false
let closeToTray = true
let hideHinted = false
let settingsRef = null
/* Set when a listener could not have its port and XIOM moved: the card and the self-check both
   repeat it, because a port that moved without anyone being told is a broken client. */
let gatewayNote = ''
/* Whoever was sitting on the wanted port, kept as text so the card can still name them after
   the gateway has moved somewhere else and its own port is, by definition, no longer evidence. */
let gatewayOwner = ''
/* Pro 授权：启动时读一次，激活 / 注销时重读。entitlement.ok !== true 就当作免费版 ——
   这不是「锁死」，免费版保留全部既有功能，Pro 只是多开几位团队 / 规模化能力。 */
let entitlement = { ok: false, reason: 'no-license', tier: 'free', features: [], payload: null }
let machineId = ''
/* 让闸门被人看见：免费版碰到 Pro 功能位时记一笔，面板和自检据此提示「这一项需要 Pro」。 */
let gateNotes = []
/* 渠道预热（Pro）的运行时状态：面板要能说「上次预热什么时候、多少个可用」。
   rearmPoolWarm 要先有占位 —— 授权端点在网关起来之前就注册，那时还没有真的预热函数。 */
let poolWarmState = { at: 0, ok: 0, failed: 0, total: 0, note: '未运行' }
let rearmPoolWarm = () => {}
/* 授权变化后要重新裁剪路由链：刚激活 Pro 的用户不该发现自己的链被上一轮免费版截断过；
   刚注销 Pro 的用户也不该继续超限跑下去。同样先占位，网关起来后赋真实函数。 */
let rearmChainLimit = () => {}

const stateFile = () => join(app.getPath('userData'), 'window-state.json')
function readWindowState() {
  try {
    const raw = JSON.parse(readFileSync(stateFile(), 'utf8'))
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out = {}
    const num = (value) => {
      const n = Number(value)
      return Number.isFinite(n) ? Math.round(n) : null
    }
    const width = num(raw.width)
    const height = num(raw.height)
    if (width !== null && width > 0) out.width = Math.max(1024, width)
    if (height !== null && height > 0) out.height = Math.max(680, height)
    const x = num(raw.x)
    const y = num(raw.y)
    if (x !== null && Math.abs(x) < 100000) out.x = x
    if (y !== null && Math.abs(y) < 100000) out.y = y
    if (raw.maximized === true) out.maximized = true
    return out
  } catch { return {} }
}
// The caption colour has to be known before the window exists, i.e. before the renderer can tell us
// anything, so the shell remembers the client's last choice itself. It is deliberately NOT kept in
// the shared settings document: the pool rewrites that document from its own snapshot, which would
// silently undo the choice on the next start.
// A real vector service may be plugged in without touching the pool: /v1/embeddings is forwarded
// there when this file exists, and answered with an honest 501 when it does not. Same sidecar
// reasoning as the theme: the pool rewrites the shared settings document from its own snapshot.
const embeddingsFile = () => join(app.getPath('userData'), 'xiom', 'embeddings.json')
function readEmbeddingsUpstream() {
  try {
    const raw = JSON.parse(readFileSync(embeddingsFile(), 'utf8'))
    if (typeof raw?.base !== 'string' || raw.base.trim() === '') return null
    return { base: raw.base.trim(), key: typeof raw.key === 'string' ? raw.key : '' }
  } catch { return null }
}
/* Context windows are the pool's blind spot: its /v1/models carries id/object/created/owned_by and
   nothing else, so the size of a model's window is unknowable from here. Rather than guess, the
   host reads an optional sidecar and stays silent when it is absent — the gateway then behaves
   exactly as before and lets the upstream answer. */
const contextFile = () => join(app.getPath('userData'), 'xiom', 'context.json')
function readContextWindows() {
  try {
    const raw = JSON.parse(readFileSync(contextFile(), 'utf8'))
    const fallback = Number(raw?.default ?? 0)
    const models = raw?.models !== null && typeof raw?.models === 'object' ? raw.models : {}
    return { fallback: Number.isFinite(fallback) && fallback > 0 ? Math.trunc(fallback) : 0, models }
  } catch { return { fallback: 0, models: {} } }
}
const themeFile = () => join(app.getPath('userData'), 'xiom', 'ui-theme.json')
function readCaptionTheme() {
  try { return JSON.parse(readFileSync(themeFile(), 'utf8')).theme === 'light' ? 'light' : 'dark' } catch { return 'dark' }
}
function writeCaptionTheme(theme) {
  try {
    mkdirSync(join(app.getPath('userData'), 'xiom'), { recursive: true })
    writeFileSync(themeFile(), JSON.stringify({ theme }))
  } catch (e) { console.warn('[xiom] theme not saved', e?.message) }
}
function saveWindowState() {
  if (win === null || win.isDestroyed()) return
  try {
    const b = win.getNormalBounds()
    writeFileSync(stateFile(), JSON.stringify({ ...b, maximized: win.isMaximized() }))
  } catch {}
}

/* ---- where the three listeners go ----------------------------------------------------------
   The UI port is the origin the renderer's localStorage lives under, so sliding to an ephemeral
   port is not a graceful fallback: it is a different app — no saved tab, no backup history, a
   "first run" that never happened. The gateway port is a promise to clients already pointed at
   it. The relay port must avoid the gateway's, because the pool's own default is that number.
   So every port is decided here, remembered on disk, and anything that had to move is said out
   loud instead of being quietly patched over. */
const uiPortFile = () => join(app.getPath('userData'), 'xiom', 'ui-port.json')
function readUiPort() {
  try {
    const port = Number(JSON.parse(readFileSync(uiPortFile(), 'utf8'))?.port)
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
  } catch { return null }
}
function writeUiPort(port) {
  try { writeFileSync(uiPortFile(), JSON.stringify({ port })) } catch (e) { console.warn('[xiom] ui port not saved', e?.message) }
}

/** The packaged default first, then whichever port this install last served on, then the next
    free one nearby. Default-first matters because renderer storage is per origin: going back to
    8325 the moment it is free puts the user's own sidebar state back in front of them, while
    remembering-only would strand a machine on 8350 forever after one busy morning. */
async function pickUiPort() {
  const remembered = readUiPort()
  const order = remembered !== null && remembered !== UI_PORT ? [UI_PORT, remembered] : [UI_PORT]
  for (const port of order) if (await portIsFree(port)) return port
  const busy = order[order.length - 1]
  const who = describeOwner(portOwner(busy))
  const next = await findFreePort(UI_PORT + 25, { span: 25, skip: order })
  console.warn('[xiom] ui port ' + order.join(' and ') + ' are taken' + (who === '' ? '' : ' (last checked: ' + who + ')') +
    '; serving on ' + (next === null ? 'an ephemeral port (renderer storage will not persist)' : next))
  return next ?? 0
}

/** A private port for the pool relay that is neither the gateway's nor somebody else's. The
    packaged default comes first, and the port this run gets is not written back as the next run's
    wish: a relaunch seconds after a quit can still find the old listener's port unavailable, and
    remembering that accident makes the relay walk one port per restart. Trying the default again
    each time is what keeps it at 8331 instead. */
async function pickRelayPort({ avoid, hint }) {
  const order = [RELAY_PORT]
  if (Number.isInteger(hint) && hint > 0 && hint !== RELAY_PORT) order.push(hint)
  const usable = (port) => port !== avoid && portIsFree(port)
  for (const port of order) if (await usable(port)) return port
  /* One quick second chance: the usual reason the default just failed is our own previous process
     still letting go of it. */
  await new Promise((resolve) => setTimeout(resolve, 1200))
  for (const port of order) if (await usable(port)) return port
  const next = await findFreePort(RELAY_PORT + 1, { span: 20, skip: [avoid, ...order] })
  const trouble = order.includes(avoid) ? ' clashes with the gateway' : (order.length === 1 ? ' is taken' : ' are taken')
  console.warn('[xiom] relay port ' + order.join('/') + trouble + '; using ' + (next ?? order[0]))
  return next ?? (order.find((port) => port !== avoid) ?? RELAY_PORT)
}

/** The xiom settings section as one object: every writer goes through here, so a field is never
    dropped from disk by a call site that forgot it. */
const xiomFields = (saved) => ({
  gatewayEnabled: saved.gatewayEnabled !== false,
  gatewayHost: saved.gatewayHost,
  gatewayPort: saved.gatewayPort,
})

async function boot() {
  const dataDir = join(app.getPath('userData'), 'xiom')
  mkdirSync(dataDir, { recursive: true })
  const pool = ensurePoolHome({ dataDir, home: app.getPath('home'), log: (line) => console.log('[xiom] ' + line) })
  poolHome = pool.home
  if (pool.error !== '') console.warn('[xiom] 池子数据留在旧目录 ' + pool.home + '：' + pool.error)
  else if (pool.migrated) console.log('[xiom] 池子数据已拷到 ' + pool.home + '（原目录保留）')
  const uiPort = await pickUiPort()
  backend = await startBackend({ dataDir, port: uiPort, poolHome })
  const ws = backend.webServer
  const origin = 'http://127.0.0.1:' + ws.port
  writeUiPort(ws.port)

  /* ---- 中继守护 -------------------------------------------------------------------------
     The pool relay is XIOM's own upstream: the gateway forwards to it, so a relay that is not
     listening is not "one self-check row is red", it is every channel call failing. And it is
     not a listener this process can see — it lives inside the pool plugin, its port lives in a
     document the pool also writes, and a bind failure there is recorded as a sentence in a
     status document nobody polls.

     The way it breaks is worth spelling out, because it is not exotic. The pool's relay port
     falls back to 8326 when the saved number is missing, and 8326 is exactly the port XIOM's
     gateway publishes — a number XIOM deliberately shows the 网关 card, since the card talks to
     the gateway. One save that carries that number back into the relay document therefore leaves
     the relay unable to bind (EADDRINUSE 8326), switched off in effect, while the gateway keeps
     dialling the port it was started with. Measured 2026-12-11 22:45: 自检 said
     「连不上池子中继：connect ECONNREFUSED 127.0.0.1:8332」 and /health carried the same errno
     for buddy and minimax; restarting the app was the only thing that fixed it.

     So: keep the port XIOM chose, re-assert it when the document says otherwise, and only move
     — letting the gateway follow, since its upstream base is read per request — when the port is
     genuinely held by somebody else. Declared up here because the route handlers below can run
     while boot is still in flight. */
  let relay = null
  let relayWanted = null
  let relayCooldownUntil = 0
  let relayTimer = null
  let relayRepairs = 0
  let relayGuardInFlight = null
  async function guardRelay(why, { force = false } = {}) {
    /* One repair at a time. The timer, a self-check and the tray item can all arrive while a POST
       to the pool is in flight; overlapping enableRelay calls race inside the pool's un-serialised
       relay.sync(), and the loser's EADDRINUSE is then misread as a third party holding our port.
       Reuse the run that is already happening rather than starting a second one. */
    if (relayGuardInFlight !== null) return relayGuardInFlight
    if (relayWanted === null) return null
    if (!force && Date.now() < relayCooldownUntil) return null
    const run = ensurePoolRelay({
      wanted: relayWanted,
      read: () => readRelay(backend.root),
      enable: (port) => enableRelay(backend.root, { port, host: '127.0.0.1' }),
      findPort: (from, options) => findFreePort(from, options),
      avoid: [gateway === null ? 0 : gateway.state.port],
      note: (line) => console.warn('[xiom] ' + line),
    }).then((answer) => {
      if (answer.ok !== true) {
        /* Not "wait 20 seconds and try the same failing bind again": a log filled with one line is
           how the original silence happened. Five minutes, and say it once. Return the failed
           answer (not null) so the tray can show the ports and errno instead of guessing. */
        relayCooldownUntil = Date.now() + RELAY_RETRY_MS
        console.warn('[xiom] pool relay still down (' + why + '): ' + (answer.error || '原因未知'))
        return answer
      }
      /* Keep the two numbers the gateway reads — port and key — in step with the pool's answer. */
      relay = { ...(relay ?? {}), port: answer.port, key: answer.key || (relay && relay.key) || '', endpoint: answer.endpoint }
      relayCooldownUntil = 0
      if (answer.repaired === true) {
        relayWanted = answer.port
        relayRepairs += 1
        console.warn('[xiom] pool relay ' + (answer.moved ? 'moved to ' : 're-asserted on ') +
          '127.0.0.1:' + answer.port + ' (' + why + ')')
      }
      return answer
    }).finally(() => { relayGuardInFlight = null })
    relayGuardInFlight = run
    return run
  }
  relayRepair = guardRelay

  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' }
  const serveFile = (path, res) => {
    if (!existsSync(path)) { res.statusCode = 404; res.end('not found'); return }
    res.setHeader('content-type', mime[path.slice(path.lastIndexOf('.'))] ?? 'application/octet-stream')
    res.setHeader('cache-control', 'no-store')
    res.end(readFileSync(path))
  }
  ws.register({ kind: 'exact', path: '/', handler: (req, res) => {
    // The renderer reserves the custom caption strip; its height lives here, next to the window
    // options, so the two can never drift apart.
    if (!existsSync(join(RENDERER, 'index.html'))) { res.statusCode = 404; res.end('not found'); return }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(readFileSync(join(RENDERER, 'index.html'), 'utf8')
      .split('__XIOM_TITLEBAR__').join(CAPTION_H + 'px')
      .split('__XIOM_SURFACE__').join(SURFACE)
      .split('__XIOM_CAPTHEME__').join(captionLight ? 'light' : 'dark')
      .split('__XIOM_UITOKEN__').join(UI_TOKEN))
  } })
  ws.register({ kind: 'exact', path: '/app.js', handler: (req, res) => {
    // The renderer prints the product version in the rail chip and the update popup. package.json
    // (app.getVersion()) is the single source of truth; the file carries a placeholder.
    if (!existsSync(join(RENDERER, 'app.js'))) { res.statusCode = 404; res.end('not found'); return }
    res.setHeader('content-type', 'text/javascript; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(readFileSync(join(RENDERER, 'app.js'), 'utf8').split('__XIOM_VERSION__').join(app.getVersion()))
  } })
  /* 授权面板是独立文件（renderer/license-panel.js）：它只做 UI，不含任何密钥，
     单独发出去可以让 app.js 保持原样，也便于以后单独改文案。 */
  ws.register({ kind: 'exact', path: '/license-panel.js', handler: (req, res) => serveFile(join(RENDERER, 'license-panel.js'), res) })
  ws.register({ kind: 'exact', path: '/vendor.js', handler: (req, res) => serveFile(join(RENDERER, 'vendor.js'), res) })
  ws.register({ kind: 'exact', path: '/loader.js', handler: (req, res) => serveFile(join(RENDERER, 'loader.js'), res) })
  ws.register({ kind: 'exact', path: '/client.js', handler: (req, res) => serveFile(CLIENT_JS, res) })
  ws.register({ kind: 'exact', path: '/icon.png', handler: (req, res) => serveFile(ICON, res) })

  const json = (res, code, body) => { res.setHeader('content-type', 'application/json'); res.statusCode = code; res.end(JSON.stringify(body)) }

  /* Every UI POST body is a short JSON patch. Capping the read here keeps one local page from
     making the UI listener buffer without limit (same rule as the gateway's request body).
     Returns null after answering 413, so the caller only has to return. */
  const UI_BODY_MAX = 256 * 1024
  const uiChunks = async (req, res) => {
    const chunks = []
    let size = 0
    for await (const c of req) {
      size += c.length
      if (size > UI_BODY_MAX) { json(res, 413, { error: 'body is too large (max 256 KiB)' }); return null }
      chunks.push(c)
    }
    return chunks
  }

  // ---- configuration snapshots (C) ----------------------------------------------------------
  // A rolling timeline of the three documents XIOM cannot regenerate, with one-click restore.
  // 'boot' + 'quit' bracket every session, a 2-minute ticker catches writes made while we run,
  // and 'pre-restore' makes every restore itself undoable. Snapshots live in the XIOM data dir,
  // never next to the originals, so the pool can never look at one and adopt it as its own.
  snapshots = createSnapshots({ files: defaultFiles(poolHome, dataDir), dir: join(dataDir, 'snapshots') })
  try { snapshots.create('boot') } catch (e) { console.warn('[xiom] boot snapshot failed', e?.message) }
  snapshotTimer = setInterval(() => { try { snapshots.auto() } catch {} }, 120000)
  if (typeof snapshotTimer.unref === 'function') snapshotTimer.unref()

  // ---- 通用上游（直连） -------------------------------------------------------------------
  // Until now the pool was the only upstream: a fresh install with no logged-in channel had nothing
  // to route to. This sidecar lets the user register any OpenAI-compatible endpoint (official API,
  // OpenRouter, a local vLLM / LM Studio). The gateway routes model ids written as 别名/模型
  // (see routeFor in gateway.mjs). Keys use the same rule as the gateway key: safeStorage on disk,
  // plaintext only in this process's memory, and a store that cannot seal refuses to save.
  upstreams = createUpstreams({
    file: join(dataDir, 'upstreams.json'),
    seal: (plain) => (sealAvailable() ? safeStorage.encryptString(plain).toString('base64') : ''),
    unseal: (b64) => safeStorage.decryptString(Buffer.from(b64, 'base64')),
    log: (line) => console.warn('[xiom] ' + line),
  })
  /* 通用上游的模型列表不能是一次性的：端点（或端点背后的池子）换了模型，面板却还拿着
     上次的清单。启动 20 秒后先重读一轮「从端点读回来的」清单，之后每 10 分钟一轮；
     手工填的模型名永远不会被这一步覆盖。失败只记 lastCheck，旧列表留着。 */
  const upstreamSweep = () => { void upstreams?.refreshStale?.().catch(() => {}) }
  const upstreamSweepFirst = setTimeout(upstreamSweep, 20000)
  if (typeof upstreamSweepFirst.unref === 'function') upstreamSweepFirst.unref()
  const upstreamSweepTick = setInterval(upstreamSweep, 10 * 60 * 1000)
  if (typeof upstreamSweepTick.unref === 'function') upstreamSweepTick.unref()

  // ---- ① 用量账本 + ② 模型能力目录 ------------------------------------------------------
  // The pool's 渠道明细 page keeps the last 2000 calls in memory and forgets them on restart, so it
  // cannot answer "who burned the quota on Tuesday". The ledger appends one metadata line per
  // finished call to usage-YYYY-MM-DD.jsonl; the catalogue learns per-model capability (tools,
  // reasoning-only, latency, failures) and remembers the user's favourite / alias / hidden flags.
  usage = createUsage({ dir: join(dataDir, 'usage') })
  catalog = createCatalog({ file: join(dataDir, 'catalog.json'), log: (line) => console.log('[xiom] ' + line) })
  /* Intent-alias guardrails + channel risk metadata (P0 M1): XIOM-owned sidecar,
     never settings.json. Loaded now, consumed by the gateway in M2. */
  routingConfig = createRoutingConfig({ dataDir, log: (line) => console.log('[xiom] ' + line) })
  /* ④ 凭据过期哨兵 (m06994-2): the pack carries an expiresAt per account and nobody watches it, so
     a token could expire two weeks ago while its models quietly dropped out of /v1/models. This
     reads the same file (read-only), classifies every account, logs a transition once, and gives
     the gateway a list of channel prefixes that have no live credential left. */
  accounts = createAccounts({ stateFile: join(poolHome, 'channel-pack', 'state.json'), log: (line) => console.log('[xiom] ' + line) })
  accounts.watch({ everyMs: 10 * 60 * 1000 })
  try { for (const line of accounts.lines()) console.log('[xiom] credential: ' + line) } catch (e) { console.warn('[xiom] accounts check failed', e?.message) }
  /* 池子的模型目录是它自己缓存的一份：登录 / 登出之后它不会自己重读，而网关的 /v1/models
     直接转发这份缓存 —— 于是「已经登出的平台还在，刚登录的平台不在」。盯住账号集合，一变就
     让池子重读目录，并按最新的账号集合过滤没账号的渠道。 */
  const poolSync = { signature: '' }
  let poolSyncRetryUsed = false
  const syncPoolCatalogOnce = async (why) => {
    try { poolChannels = await readChannelRoster(backend.root) } catch (e) { console.warn('[xiom] 通道名单没读到：' + String(e?.message ?? e)) }
    try {
      /* 刚刷过（例如启动时那条链名单预热刚刷过）就跳过，日志也不写，免得看起来像刷了两次。 */
      const refreshed = await refreshPoolCatalog(backend.root)
      if (refreshed?.skipped !== true) {
        console.log('[xiom] pool model catalog refreshed (' + why + ', ' + poolChannels.size + ' login channels)')
      }
    } catch (e) { console.warn('[xiom] 模型目录刷新失败 (' + why + ')：' + String(e?.message ?? e)) }
    /* 没有账号的渠道：把它们的模型从 XIOM 自己的目录里删掉，而不是留着当幽灵。
       只动 XIOM 的 catalog.json，不碰池子任何文件。 */
    try {
      let live = null
      try { live = accounts.liveProviders() } catch { live = null }
      /* 读盘失败是 unknown，跳过清理；成功读到空账号集合则是真正全登出，按 roster 清理。 */
      const gone = live === null ? new Set() : new Set([...poolChannels].filter((channel) => !live.has(channel)))
      if (live === null) console.warn('[xiom] 账号状态读取失败，跳过目录清理')
      const removed = gone.size === 0 ? [] : catalog.pruneChannels(gone)
      if (removed.length > 0) {
        console.log('[xiom] 已清理无账号渠道的模型 ' + removed.length + ' 个（' + [...gone].join('、') + '）')
      }
    } catch (e) { console.warn('[xiom] 清理无账号模型失败：' + String(e?.message ?? e)) }
    /* 渠道的默认元数据是 terms_unverified，按策略不进自动路由 —— 于是 /v1/models 顶上那六个
       xiom/* 别名一个候选都没有（实测 xiom/auto 恒 503 risk_excluded）。用户自己登录的池子账号
       就是 subscription_login，第一次看到就补上标签；用户自己改过的标签原样不动。 */
    try {
      let live = null
      try { live = accounts.liveProviders() } catch { live = null }
      const known = live instanceof Set ? [...live] : []
      const tagged = routingConfig === null ? [] : routingConfig.ensureLoginTags(known)
      if (tagged.length > 0) {
        console.log('[xiom] 已按登录账号标记渠道风险标签：' + tagged.join('、') + '（可进自动路由）')
      }
    } catch (e) { console.warn('[xiom] 标记渠道风险标签失败：' + String(e?.message ?? e)) }
    /* 池子的「网关共享清单」决定中继对外服务哪些模型：新登录的渠道不在清单里，中继就回
       403 model_not_shared，XIOM 列出来也调不通（实测：buddy 有账号也充了值，43 个模型全是
       这一条错误，而同一个渠道走 combo 却好使）。XIOM 是这条中继唯一的用户，所以按「有账号
       且凭据没过期」把清单对齐；清单里 XIOM 不认识的条目原样保留，不是本机渠道的（直连、
       聚合）一律不动。 */
    try {
      let live = null
      try { live = accounts.liveProviders() } catch { live = null }
      let dead = new Set()
      try { dead = accounts.deadProviders() ?? new Set() } catch { dead = new Set() }
      if (live === null) console.warn('[xiom] 账号状态读取失败，跳过共享清单同步')
      else {
        const relayDoc = await readRelay(backend.root)
        const mode = typeof relayDoc?.modelsMode === 'string' ? relayDoc.modelsMode : ''
        const shared = Array.isArray(relayDoc?.shared) ? relayDoc.shared : null
        const usable = (id) => typeof id === 'string' && id !== '' && !id.includes('\uFFFD')
        /* 池子目录里有、XIOM 自己的目录里已经没有的模型：渠道登出时这些行被清掉了，重新登录回来后
           没有任何东西把行写回去（实测 loomy：新令牌直连上游 200，模型却始终不在共享清单里 ——
           清单是从这些行算出来的）。按「有账号且没过期」补回空白行，下面才拿得到它们。 */
        const offered = modelsForLiveChannels(relayDoc?.candidates, { channels: poolChannels, live, dead, usable })
        /* 池子的模型目录是异步发现的：刚启动那一刻它还列不出渠道的模型（实测 loomy：账号早就有效，
           开机那 8 秒里 candidates 还没就位）。没有模型可补时给一次补试，免得要等到下一次账号变化。 */
        if (offered.length === 0 && poolSyncRetryUsed === false) {
          poolSyncRetryUsed = true
          const retry = setTimeout(() => { void syncPoolCatalog('池子目录补齐') }, 90000)
          if (typeof retry.unref === 'function') retry.unref()
        }
        const back = catalog.adopt(offered)
        if (back.length > 0) {
          const channelsBack = [...new Set(back.map((id) => id.slice(0, id.indexOf(':'))))]
          console.log('[xiom] 已补回池子里有账号的模型 ' + back.length + ' 个（' + channelsBack.join('、') + '）')
        }
        /* 已知渠道：没账号或凭据过期的一律不共享；XIOM 不认识的条目保持原样。 */
        const keep = (shared ?? []).filter((id) => {
          const cut = String(id ?? '').indexOf(':')
          const channel = cut > 0 ? String(id).slice(0, cut) : ''
          if (channel === '' || !poolChannels.has(channel)) return true
          return live.has(channel) && !dead.has(channel)
        }).filter(usable)
        const fromCatalog = catalog.list()
          .filter((row) => row.channel !== '' && live.has(row.channel) && !dead.has(row.channel) && usable(row.id))
          .map((row) => row.id)
        const answer = await sharePoolModels(backend.root, [...keep, ...fromCatalog], { mode, shared })
        if (answer.changed === true) {
          console.log('[xiom] 已同步池子共享模型清单：' + answer.count + ' 个（新增 ' +
            (answer.added.length === 0 ? '无' : answer.added.join('、')) + '；移除 ' +
            (answer.removed.length === 0 ? '无' : answer.removed.join('、')) + '）')
        }
      }
    } catch (e) { console.warn('[xiom] 同步池子共享模型清单失败：' + String(e?.message ?? e)) }
  }
  /* Refresh button, boot timer and account-watch timer share one serialized sync. If a new reason
     arrives mid-flight, queue one follow-up pass so the last account state is not lost. */
  let poolSyncRun = null
  let poolSyncQueuedWhy = ''
  const syncPoolCatalog = (why) => {
    if (poolSyncRun !== null) {
      poolSyncQueuedWhy = why
      return poolSyncRun
    }
    poolSyncRun = (async () => {
      let nextWhy = why
      while (nextWhy !== '') {
        poolSyncQueuedWhy = ''
        await syncPoolCatalogOnce(nextWhy)
        nextWhy = poolSyncQueuedWhy
      }
    })().finally(() => { poolSyncRun = null })
    return poolSyncRun
  }
  try { poolSync.signature = accounts.signature() } catch { poolSync.signature = '' }
  const firstPoolSync = setTimeout(() => { void syncPoolCatalog('boot') }, 8000)
  if (typeof firstPoolSync.unref === 'function') firstPoolSync.unref()
  const poolSyncTimer = setInterval(() => {
    let now = ''
    try { now = accounts.signature() } catch { return }
    if (now === poolSync.signature) return
    poolSync.signature = now
    void syncPoolCatalog('账号集合变了')
  }, 60000)
  if (typeof poolSyncTimer.unref === 'function') poolSyncTimer.unref()
  /* 启动时的那次 prune 不在这里做 —— 授权还没读（在下面第 816 行附近），此刻窗口还是 30 天，
     跑一次就会把 Pro 用户 30 天以前的账本删掉，之后再放开窗口也找不回来。定时器没问题：
     六小时后窗口早已按授权设好。 */
  ledgerTimer = setInterval(() => { try { usage.prune() } catch {} }, 6 * 60 * 60 * 1000)
  if (typeof ledgerTimer.unref === 'function') ledgerTimer.unref()
  const snapshotPayload = () => ({ dir: snapshots.dir, keep: snapshots.keep, files: snapshots.status(), snapshots: snapshots.list().slice(0, 240) })
  ws.register({ kind: 'exact', path: '/xiom/snapshots', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (snapshots === null) return json(res, 503, { error: 'snapshots not ready' })
    try { json(res, 200, snapshotPayload()) } catch (e) { json(res, 500, { error: String(e?.message ?? e) }) }
  }})
  ws.register({ kind: 'exact', path: '/xiom/snapshots/create', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (snapshots === null) return json(res, 503, { error: 'snapshots not ready' })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    try { json(res, 200, { ok: true, created: snapshots.create('manual'), ...snapshotPayload() }) } catch (e) { json(res, 500, { error: String(e?.message ?? e) }) }
  }})
  ws.register({ kind: 'exact', path: '/xiom/snapshots/restore', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (snapshots === null) return json(res, 503, { error: 'snapshots not ready' })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    const chunks = await uiChunks(req, res)
    if (chunks === null) return
    let patch = {}
    try { patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    try {
      const done = snapshots.restore(patch.id)
      // The pool keeps these documents in memory as well, so the file is only half the story:
      // the restore is complete once the app restarts and re-reads them.
      json(res, 200, { ok: true, ...done, needsRestart: true, ...snapshotPayload() })
    } catch (e) { json(res, 400, { error: String(e?.message ?? e) }) }
  }})
  ws.register({ kind: 'exact', path: '/xiom/relaunch', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    json(res, 200, { ok: true, relaunching: true })
    setTimeout(() => {
      try { snapshots?.create('quit') } catch {}
      quitting = true
      saveWindowState()
      app.relaunch()
      app.quit()
    }, 300)
  }})
  ws.register({ kind: 'exact', path: '/xiom/settings', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method === 'GET') return json(res, 200, backend.root.settings.store.xdpool ?? {})
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    const chunks = await uiChunks(req, res)
    if (chunks === null) return
    try {
      const patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      await backend.root.settings.update('xdpool', patch)
      json(res, 200, backend.root.settings.store.xdpool ?? {})
    } catch (e) { json(res, 400, { error: String(e?.message ?? e) }) }
  }})
  /* Provenance and licence, in one place a user (or an issue report) can quote. This is the
     deliberate anonymous read-only exception: it contains version/license/provenance only and
     no settings, account data, gateway key, or other local secret. */
  ws.register({ kind: 'exact', path: '/xiom/about', handler: async (req, res) => {
    json(res, 200, {
      ok: true, product: 'XIOM', version: app.getVersion(), license: 'MIT',
      copyright: 'Copyright (c) 2026 XIOM contributors',
      upstream: [
        { name: 'XD Pool (dsh-xdpool)', author: 'XDTrees', license: 'MIT', url: 'https://github.com/XDTrees/dsh-xdpool', modified: true },
        { name: 'channel-pack', author: 'Jet', license: 'MIT', url: 'https://gitee.com/iJetLi/deepseek-harness-codearts', modified: false },
      ],
      disclaimer: '独立应用，非 XD Pool 官方版本；账号与 API Key 由使用者自行提供，合规责任由使用者承担；软件按现状提供，无担保。',
      dataDir, logDir: logDir(), notices: app.isPackaged ? join(process.resourcesPath, 'THIRD-PARTY-NOTICES.txt') : join(HERE, 'THIRD-PARTY-NOTICES.txt'),
    })
  }})
  ws.register({ kind: 'exact', path: '/xiom/info', handler: async (req, res) => {
    /* Deliberate anonymous read-only exception: this is a coarse health/about summary. The key
       is always masked and no account, settings, or credential contents leave this endpoint. */
    json(res, 200, {
      version: app.getVersion(), gateway: gatewayStatus({ reveal: false }),
      shim: backend.status?.shim ?? null, dataDir, logDir: logDir(), warnings: backend.warnings ?? [],
      portable: portableData !== '', tier: entitlement.ok ? 'pro' : 'free',
    })
  }})

  /* ---- Pro 授权 ---------------------------------------------------------------------------
     一个端点办三件事：看当前是什么版、粘贴一张卡激活、注销回到免费版。全部要 UI 令牌 ——
     授权的写操作不该被任何本机进程随便触发。私钥不在产品里，这里只做「验」与「落盘」。 */
  /* 闸门本体：practical 版本 —— 免费版一切照旧能用，只是某些「团队 / 规模化」的开关
     会告诉用户这一项属于 Pro。不弹窗、不拦启动、不弄坏任何已有配置。 */
  const proGate = (feature, what) => {
    if (gate(entitlement, feature)) return true
    gateNotes.push({ at: Date.now(), feature, what })
    if (gateNotes.length > 40) gateNotes = gateNotes.slice(-40)
    return false
  }
  /* 未解锁时统一的回复形状：带上档位信息，面板据此直接弹购买区。 */
  const proNeeded = (res, feature, what) => json(res, 402, {
    error: what + ' 属于 Pro：' + (FEATURE_LABELS[feature] ?? feature),
    needPro: true, feature, featureLabel: FEATURE_LABELS[feature] ?? feature,
    tier: entitlement.ok ? 'pro' : 'free',
    offers: OFFERS.map((o) => ({ plan: o.plan, label: o.label, price: o.price, unit: o.unit })),
  })
  /* ---------------- 应用内领试用 ----------------
   * 买家在授权面板里填一个联系方式，直接拿到能用的 Pro，不用跳浏览器、不用摸卡密。
   * 地址不在代码里写死：问 GitHub Pages 上那份 order-lookup.json，隧道换了地址也不怕。
   * 任何一步失败都只返回 { ok:false, error:'中文原因' }，绝不抛出去。 */
  const TRIAL_LOOKUP_URL = 'https://junagent.github.io/xiom/order-lookup.json'
  const TRIAL_TIMEOUT_MS = 12000
  const fetchJson = async (url, init) => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TRIAL_TIMEOUT_MS)
    try {
      const res = await fetch(url, { ...init, signal: ctrl.signal })
      const text = await res.text()
      let body = null
      try { body = JSON.parse(text) } catch { body = null }
      return { status: res.status, body, text }
    } finally { clearTimeout(timer) }
  }
  /* Put the side effects of a newly valid entitlement into effect immediately. Activation, the
     in-app trial and a manual refresh all move entitlement from free to Pro; missing any one of
     these used to leave usage retention at the free 30 days until the next restart. */
  const applyEntitlementRuntime = (why) => {
    gateNotes = []
    try { rearmChainLimit(why) } catch (e) { console.warn('[xiom] chain rearm failed: ' + String(e?.message ?? e)) }
    try { if (gate(entitlement, FEATURES.POOL_WARM)) void rearmPoolWarm(why) } catch {}
    try {
      if (usage !== null) {
        const keep = limitsFor(entitlement).ledgerDays
        usage.setKeepDays(keep > 0 ? keep : 3650)
        console.log('[xiom] ledger keep: ' + usage.keepDays + ' days')
      }
    } catch (e) { console.warn('[xiom] ledger keep not applied: ' + String(e?.message ?? e)) }
  }
  const claimTrial = async (contact) => {
    const who = String(contact ?? '').trim()
    if (who === '') return { ok: false, error: '留一个邮箱或微信号，续费时好联系你' }
    if (entitlement.ok) return { ok: false, error: '这台机器已经是 Pro 了，不用再领试用' }
    const desk = await fetchJson(TRIAL_LOOKUP_URL, { headers: { 'cache-control': 'no-cache' } })
    const shop = String(desk.body?.shopUrl ?? '').replace(/\/+$/, '')
    if (desk.status !== 200 || shop === '') {
      return { ok: false, error: '读不到发卡地址（这台机器可能连不上网）——可以直接去 https://junagent.github.io/xiom/buy/ 领' }
    }
    const r = await fetchJson(shop + '/api/trial', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contact: who, machine: machineId }),
    })
    const card = String(r.body?.card ?? '')
    if (r.body?.expired === true) {
      /* 已经试过 14 天了：别塞回一张过期卡，直接把「到期了、买哪档、免费版还能用」说清楚。 */
      return { ok: false, expired: true, error: String(r.body?.error ?? '这台机器的试用已经结束了') }
    }
    if (r.status !== 200 || card === '') {
      return { ok: false, error: String(r.body?.error ?? '发卡服务没应答（' + r.status + '），稍后再试或去购买页领') }
    }
    /* 卡拿到手就地激活：买家不该为了「不花钱试一下」去复制粘贴一长串。 */
    const applied = activateLicense({ dataDir, token: card, fingerprint: machineId })
    if (!applied.ok) return { ok: false, error: '卡拿到了但激活失败：' + String(applied.reason ?? '') + '（可以手动粘到上面那个框里试试）', card }
    entitlement = readEntitlement({ dataDir, fingerprint: machineId })
    console.log('[xiom] trial activated: ' + String(applied.planLabel ?? '') + ' (' + who + ')')
    applyEntitlementRuntime('trial')
    return {
      ok: true,
      already: r.body?.already === true,
      orderId: String(r.body?.orderId ?? ''),
      expiresAt: String(r.body?.expiresAt ?? ''),
      days: Number(r.body?.days ?? 0),
      planLabel: String(applied.planLabel ?? '试用版'),
    }
  }

  const licenseBody = () => ({
    ...describeEntitlement(entitlement, { fingerprint: machineId }),
    machineId,
    offers: OFFERS,
    featureLabels: FEATURE_LABELS,
    /* 具体上限也在这一份里：界面据此画「3 条 / 不限」，不用自己再推一遍规则。
       0 = 不限。chains 是路由链条数，ledgerDays 是账本窗口。 */
    limits: limitsFor(entitlement),
    freeLimits: FREE_LIMITS,
    gateNotes: gateNotes.slice(-8),
    poolWarm: poolWarmState,
  })
  ws.register({ kind: 'exact', path: '/xiom/license', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method === 'GET') return json(res, 200, { ok: true, ...licenseBody() })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    const chunks = await uiChunks(req, res)
    if (chunks === null) return
    let patch = {}
    try { patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    const action = String(patch.action ?? '').trim()
    try {
      if (action === 'activate') {
        const answer = activateLicense({ dataDir, token: patch.token, fingerprint: machineId })
        /* 激活成功才替换内存里的授权；失败保留原来那份，免得一张坏卡把好授权顶掉。 */
        if (answer.ok) {
          entitlement = readEntitlement({ dataDir, fingerprint: machineId })
          console.log('[xiom] license activated: ' + (answer.planLabel ?? ''))
          /* 刚买的人不该还带着免费版的限制：放开链上限（备份保留）、补预热、延长账本保留。 */
          applyEntitlementRuntime('activate')
        }
        return json(res, 200, { ...answer, ...licenseBody() })
      }
      if (action === 'deactivate') {
        deactivateLicense({ dataDir })
        entitlement = { ok: false, reason: 'no-license', tier: 'free', features: [], payload: null }
        gateNotes = []
        console.log('[xiom] license removed')
        /* 退回免费版就把链收回 1 条（同样先备份）。这是「注销」而不是「到期」：到期那条路径
           在启动读取时就已经按免费版算，不需要在这里额外处理。 */
        try { rearmChainLimit('deactivate') } catch (e) { console.warn('[xiom] chain rearm failed: ' + String(e?.message ?? e)) }
        /* 退回免费版就把账本窗口收回 30 天。不立刻删老文件 —— prune 下次跑时才动手， */
        /* 用户若在这期间把卡密粘回来，历史还在。 */
        try { if (usage !== null) usage.setKeepDays(FREE_LIMITS.ledgerDays) } catch {}
        return json(res, 200, { ok: true, ...licenseBody() })
      }
      if (action === 'trial') {
        const got = await claimTrial(patch.contact)
        return json(res, got.ok ? 200 : 400, { ...got, ...licenseBody() })
      }
      if (action === 'verify') {
        /* 只看一眼，不写盘：用户可以先确认这张卡能不能用在这台机器上。 */
        const peeked = previewToken(patch.token, { fingerprint: machineId })
        return json(res, 200, { ...describeEntitlement({ ...peeked, file: null }, { fingerprint: machineId }), ...licenseBody() })
      }
      if (action === 'refresh') {
        entitlement = readEntitlement({ dataDir, fingerprint: machineId })
        applyEntitlementRuntime('refresh')
        return json(res, 200, { ok: true, ...licenseBody() })
      }
      return json(res, 400, { error: 'unknown action: ' + action })
    } catch (e) { return json(res, 400, { error: String(e?.message ?? e) }) }
  }})

  // The client's theme toggle (护眼绿) recolours the page; the caption strip and the three native
  // window buttons live outside the web content, so they have to be told separately.
  ws.register({ kind: 'exact', path: '/xiom/caption', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method === 'GET') return json(res, 200, { theme: captionLight ? 'light' : 'dark', overlay: captionOverlay(), window: !!(win && !win.isDestroyed()) })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    const chunks = await uiChunks(req, res)
    if (chunks === null) return
    let patch = {}
    try { patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    const theme = patch.theme === 'light' ? 'light' : 'dark'
    captionLight = theme === 'light'
    try { nativeTheme.themeSource = captionLight ? 'light' : 'dark' } catch {}
    const overlay = captionOverlay()
    const surface = captionLight ? SURFACE_LIGHT : SURFACE
    try {
      if (win && !win.isDestroyed()) {
        win.setBackgroundColor(surface)
        win.setTitleBarOverlay(overlay)
      }
    } catch (e) { console.warn('[xiom] caption repaint failed', e?.message) }
    if (readCaptionTheme() !== theme) writeCaptionTheme(theme)
    json(res, 200, { theme, overlay: captionOverlay(), surface: captionLight ? SURFACE_LIGHT : SURFACE, window: !!(win && !win.isDestroyed()) })
  }})

  // ---- 通用上游（直连）控制面 -------------------------------------------------------------
  // The panel that owns this lives in the caption strip (renderer/app.js), not in the pool's React
  // tree: the pool has no concept of an upstream that is not itself.
  ws.register({ kind: 'exact', path: '/xiom/upstreams', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (upstreams === null) return json(res, 503, { error: '上游注册表还没就绪' })
    if (req.method === 'GET') {
      /* 打开面板顺带催一次：过期就后台重读，不卡住这次读取（面板拿到的仍是当前清单，
         下一次打开或刷新就看到新结果）。 */
      void upstreams.refreshStale().catch(() => {})
      return json(res, 200, { ok: true, file: upstreams.file, summary: upstreams.summary(), upstreams: upstreams.list() })
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    const chunks = await uiChunks(req, res)
    if (chunks === null) return
    let patch = {}
    try { patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    const action = String(patch.action ?? '').trim()
    const id = String(patch.id ?? '').trim()
    try {
      if (action === 'add') {
        /* 免费版给 3 个上游：够一个人把自己常用的几家都登记上；再多就是团队 / 中转站场景。 */
        if ((upstreams.list() ?? []).length >= FREE_UPSTREAM_LIMIT && !proGate(FEATURES.MULTI_UPSTREAM, '上游不限数量')) {
          return proNeeded(res, FEATURES.MULTI_UPSTREAM, '登记第 ' + (FREE_UPSTREAM_LIMIT + 1) + ' 个上游')
        }
        const entry = await upstreams.add(patch)
        return json(res, 200, { ok: true, upstream: entry, summary: upstreams.summary(), upstreams: upstreams.list() })
      }
      if (action === 'update') {
        const entry = await upstreams.update(id, patch)
        return json(res, 200, { ok: true, upstream: entry, summary: upstreams.summary(), upstreams: upstreams.list() })
      }
      if (action === 'remove') {
        upstreams.remove(id)
        return json(res, 200, { ok: true, summary: upstreams.summary(), upstreams: upstreams.list() })
      }
      if (action === 'enabled') {
        const entry = upstreams.setEnabled(id, patch.enabled !== false)
        return json(res, 200, { ok: true, upstream: entry, summary: upstreams.summary(), upstreams: upstreams.list() })
      }
      if (action === 'refresh') {
        const answer = await upstreams.refresh(id)
        return json(res, 200, { ok: true, ...answer, summary: upstreams.summary(), upstreams: upstreams.list() })
      }
      if (action === 'test') {
        const answer = await upstreams.check(id)
        return json(res, 200, { ok: true, ...answer, summary: upstreams.summary(), upstreams: upstreams.list() })
      }
      return json(res, 400, { error: 'unknown action: ' + action })
    } catch (e) { return json(res, 400, { error: String(e?.message ?? e) }) }
  }})

  // ---- 冷启动自检 -------------------------------------------------------------------------
  // What a stranger needs after installing: is anything configured at all, is the gate listening,
  // is there a key, can the upstream answer, and does the model list have anything in it. Each
  // failing row carries the page that fixes it.
  const poolModelsNow = async () => {
    const port = (relay && relay.port) || RELAY_PORT
    const headers = { accept: 'application/json' }
    if (relay && relay.key) headers.authorization = 'Bearer ' + relay.key
    /* 自检不是下载器：中继的模型表再大也不该整段吃进内存。上限跟网关那边一致。 */
    const MAX_SELFCHECK_BYTES = 8 * 1024 * 1024
    const answer = await new Promise((resolve) => {
      let call = null
      try {
        call = httpRequest({ hostname: '127.0.0.1', port, path: '/v1/models', method: 'GET', headers }, (up) => {
          const chunks = []
          let received = 0
          up.on('data', (c) => {
            if (received === -1) return
            received += c.length
            if (received > MAX_SELFCHECK_BYTES) {
              received = -1
              try { up.destroy(new Error('模型表超过 8 MiB')) } catch { /* gone */ }
              resolve({ code: 0, text: '', error: '中继的模型表超过 8 MiB' })
              return
            }
            chunks.push(c)
          })
          up.on('end', () => { if (received >= 0) resolve({ code: up.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), error: '' }) })
        })
      } catch (e) { resolve({ code: 0, text: '', error: String(e?.message ?? e) }); return }
      call.on('error', (e) => resolve({ code: 0, text: '', error: String(e?.message ?? e) }))
      call.setTimeout(8000, () => { try { call.destroy(new Error('timeout')) } catch {} })
      call.end()
    })
    if (answer.code === 0) return { ok: false, note: '连不上池子中继：' + (answer.error || '未知原因'), count: 0 }
    if (answer.code >= 400) return { ok: false, note: '池子中继回了 HTTP ' + answer.code, count: 0 }
    let count = 0
    try { const parsed = JSON.parse(answer.text); count = Array.isArray(parsed?.data) ? parsed.data.length : 0 } catch { return { ok: false, note: '中继返回的不是 JSON', count: 0 } }
    return { ok: true, note: '中继列出 ' + count + ' 个模型', count }
  }
  ws.register({ kind: 'exact', path: '/xiom/selfcheck', handler: async (req, res) => {
    /* 自检会报出账号数、端口、密钥条数 —— 和 /xiom/models 同一级别的本机信息，
       所以和其余控制路由一样只对本窗口发的那枚 token 开放。 */
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
    /* Look at the relay before trusting the rows built from it. 「账号池连通」 is the row that goes
       red when a shared document was rewritten underneath XIOM, and the repair is one HTTP call
       inside this process — so make it, then report what is actually true. Costs one GET when
       nothing is wrong; the guard itself is idle (and rate-limited) when it is. */
    try { await guardRelay('selfcheck') } catch (e) { console.warn('[xiom] relay guard failed: ' + String(e?.message ?? e)) }
    const checks = []
    const push = (row) => checks.push({ ok: false, skipped: false, fix: null, ...row })
    let accountSnap = null
    try { accountSnap = accounts === null ? null : accounts.snapshot() } catch {}
    const total = accountSnap?.counts?.total ?? 0
    const live = accountSnap?.counts?.ok ?? 0
    const up = upstreams === null ? { total: 0, usable: 0, models: 0 } : upstreams.summary()
    const gwOn = gateway !== null && gateway.state.enabled === true && gateway.state.error === ''
    const extraKeys = (keysDoc?.keys ?? []).filter((k) => k?.enabled !== false).length
    const hasKey = gateway !== null && (gateway.state.key !== '' || extraKeys > 0)
    push({ id: 'source', title: '模型来源', ok: total > 0 || up.usable > 0,
      detail: total > 0
        ? ('账号池 ' + total + ' 个账号（' + live + ' 个有效期正常）' + (up.usable > 0 ? '，另加 ' + up.usable + ' 个通用上游' : ''))
        : (up.usable > 0 ? ('没有账号池账号，用 ' + up.usable + ' 个通用上游提供模型') : '既没有登录过的渠道账号，也没有添加通用上游 —— 网关现在没有模型可转发'),
      fix: total > 0 || up.usable > 0 ? null : { kind: 'tab', tab: '登录通道', label: '去登录通道' } })
    push({ id: 'gateway', title: '网关监听', ok: gwOn,
      detail: gateway === null ? '网关还没起来' : (gwOn ? ('http://' + gateway.state.host + ':' + gateway.state.port) : (gateway.state.enabled ? ('已开启但没在监听：' + (gateway.state.error || '原因未知')) : '网关是关闭状态，客户端会全部拿到 503')),
      fix: gwOn ? null : { kind: 'tab', tab: '网关', label: '去网关页' } })
    /* One row for "where is everything listening": the UI, the gateway and the private relay are
       three ports, and the failure users actually hit is two of them wanting the same number. */
    push({ id: 'ports', title: '监听端口', ok: gateway !== null && gateway.state.error === '',
      detail: '界面 ' + ws.port + ' · 网关 ' + (gateway === null ? '未启动' : gateway.state.port) +
        ' · 中继 ' + ((relay && relay.port) || RELAY_PORT) + (gatewayNote === '' ? '' : '；' + gatewayNote) +
        (relayRepairs > 0 ? '；本次运行已自动修复中继 ' + relayRepairs + ' 次' : '') })
    push({ id: 'key', title: '调用密钥', ok: hasKey,
      detail: hasKey ? ('主密钥已设置' + (extraKeys > 0 ? '，另有 ' + extraKeys + ' 个附加密钥' : '')) : '没有任何可用的网关密钥，客户端会全部拿到 401',
      fix: hasKey ? null : { kind: 'tab', tab: '网关', label: '去网关页生成密钥' } })
    if (total > 0) {
      const pool = await poolModelsNow()
      push({ id: 'pool', title: '账号池连通', ok: pool.ok, detail: pool.note,
        fix: pool.ok ? null : { kind: 'tab', tab: '账号池', label: '去账号池看看' } })
    } else push({ id: 'pool', title: '账号池连通', ok: true, skipped: true, detail: '跳过：没有使用账号池' })
    if (up.total > 0) {
      const broken = upstreams.list().filter((u) => u.enabled && u.lastCheck !== null && u.lastCheck.ok !== true)
      push({ id: 'direct', title: '通用上游', ok: up.usable > 0 && broken.length === 0,
        detail: up.usable === 0 ? (up.total + ' 个已登记，但没有一个能提供模型') : (up.usable + ' 个可用，共 ' + up.models + ' 个模型' + (broken.length > 0 ? '；' + broken.length + ' 个上次检查失败' : '')),
        fix: up.usable > 0 && broken.length === 0 ? null : { kind: 'panel', label: '打开上游面板' } })
    } else push({ id: 'direct', title: '通用上游', ok: true, skipped: true, detail: '跳过：没有登记通用上游' })
    const directModels = up.models
    push({ id: 'models', title: '模型目录', ok: total === 0 && directModels === 0 ? false : true,
      detail: directModels > 0 ? ('通用上游提供 ' + directModels + ' 个模型' + (total > 0 ? '，账号池另有可用渠道' : '')) : (total > 0 ? '账号池会按渠道列出模型' : '还没有任何模型'),
      fix: total === 0 && directModels === 0 ? { kind: 'panel', label: '打开上游面板' } : null })
    /* Pro 授权不算「故障」：免费版就是完整可用的软件，这一行只是把当前档位说清楚，
       ok 恒为 true，永远不出红色。付费用户在这里看到到期天数，免费用户看到能升什么。 */
    const ent = describeEntitlement(entitlement, { fingerprint: machineId })
    /* 档位之外再说两句「现在实际是什么状态」：链有几条、预热跑了没有。
       这两句都从真实运行时取值，不是从授权表推的 —— 自检的价值就在于它敢说现状。 */
    const chainNow = (() => { try { return chainLimits() } catch { return null } })()
    const chainText = chainNow === null ? ''
      : ('；路由链 ' + String(chainNow.count) + ' 条' + (chainNow.limit > 0 ? '（免费版上限 ' + String(chainNow.limit) + ' 条）' : '（不限）'))
    const warmText = gate(entitlement, FEATURES.POOL_WARM)
      ? ('；预热：' + (poolWarmState.note || '未运行'))
      : ''
    push({ id: 'license', title: 'Pro 授权', ok: true,
      detail: entitlement.ok
        ? (ent.planLabel + (ent.lifetime ? '，终身授权' + (ent.updatesUntil ? '（更新至 ' + String(ent.updatesUntil).slice(0, 10) + '）' : '') : (ent.expiresAt ? '，' + (ent.daysLeft > 0 ? ('还有 ' + ent.daysLeft + ' 天') : '已到期') : '')) +
           '（' + String(ent.features.length) + ' 项 Pro 能力已解锁' + (ent.machineLocked ? '，绑本机' : '') + '）' + chainText + warmText)
        : ('免费版 —— 现有功能全部可用；局域网共享、上游/密钥不限、路由链不限、账本导出等 ' + String(Object.keys(FEATURE_LABELS).length) + ' 项属于 Pro' + chainText),
      fix: null })
    const failed = checks.filter((c) => c.ok !== true && c.skipped !== true)
    lastSelfcheck = { at: Date.now(), checks: checks.map((c) => ({ id: c.id, title: c.title, ok: c.ok === true, skipped: c.skipped === true, detail: String(c.detail ?? '') })) }
    return json(res, 200, { ok: failed.length === 0, at: lastSelfcheck.at, checks,
      summary: { accounts: total, accountsLive: live, upstreams: up, gateway: gwOn, tier: entitlement.ok ? 'pro' : 'free',
        keys: extraKeys + (gateway !== null && gateway.state.key !== '' ? 1 : 0) },
      /* 最近一次意图路由决策统计：各虚拟模型命中分布、跳过原因排行、免费/订阅利用率。 */
      routingStats: gateway !== null && typeof gateway.routingStats === 'function' ? gateway.routingStats() : null })
  }})

  // ---- two listeners, one saved document ---------------------------------------------------
  /* Read before either listener starts: the relay's port has to avoid the gateway's, so the
     gateway's port has to be known first. */
  const settings = backend.root.settings
  const saved = settings.store.xiom ??= {}
  settingsRef = settings
  const gatewayHostWanted = saved.gatewayHost ?? '127.0.0.1'
  const gatewayPortWanted = Number(saved.gatewayPort ?? GATEWAY_PORT)

  // 1) The pool's own OpenAI shim, behind XIOM, on a private port.
  /* Chosen here, not by the pool: its own default relay port is 8326 — the very number XIOM's
     gateway publishes — so letting it choose is how the gateway ends up dead on a warn line while
     the relay answers every client request with 401. */
  try {
    relayWanted = await pickRelayPort({ avoid: gatewayPortWanted, hint: Number(saved.relayPort) })
    relay = await enableRelay(backend.root, { port: relayWanted, host: '127.0.0.1' })
    console.log('[xiom] pool relay on ' + relay.endpoint)
  } catch (e) {
    /* The wanted port is left standing even though the bind failed: that is still the port XIOM
       owns, and the guard retries it — a previous process holding it for another second or two
       used to cost a restart, and a document rewritten to 8326 costs the same. */
    relay = null
    console.warn('[xiom] pool relay not started: ' + (e?.message ?? e))
  }

  // 2) XIOM's public gateway on the stable port, with its own key.
  closeToTray = saved.closeToTray !== false
  captionLight = readCaptionTheme() === 'light'
  nativeTheme.themeSource = captionLight ? 'light' : 'dark'
  let gatewayKey = unsealGatewayKey(saved)
  if (gatewayKey === '') {
    gatewayKey = (relay && relay.key) ? relay.key : randomKey()
    await storeGatewayKey(settings, gatewayKey)
  } else if (typeof saved.gatewayKey === 'string' && saved.gatewayKey !== '') {
    await storeGatewayKey(settings, gatewayKey)
    console.log('[xiom] gateway key migrated from plain text to safeStorage')
  }
  loadKeys()
  /* Pro 授权在网关起来之前读一次：闸门要能同步回答「这个功能放不放」，不能等异步。
     读不到 / 验不过 / 过期 / 绑机不符 一律安静降级成免费版，绝不挡住启动。 */
  machineId = machineFingerprint()
  entitlement = readEntitlement({ dataDir, fingerprint: machineId })
  console.log('[xiom] license: ' + (entitlement.ok ? ('pro (' + (entitlement.payload?.plan ?? '') + ')') : ('free — ' + entitlement.reason)))
  /* 账本保留窗口跟着授权走：Pro 是「保留更久」，免费版 30 天。
     这一步必须在 usage 已经建好之后、prune 第一次跑之前 —— 否则 Pro 用户启动那一刻
     老账本就被免费版的 30 天规则删掉了，之后再放开窗口也挽不回来。 */
  try {
    if (usage !== null) {
      const keep = limitsFor(entitlement).ledgerDays
      usage.setKeepDays(keep > 0 ? keep : 3650)
      console.log('[xiom] ledger keep: ' + usage.keepDays + ' days' + (keep > 0 ? ' (free tier)' : ' (pro)'))
    }
  } catch (e) { console.warn('[xiom] ledger keep not applied: ' + String(e?.message ?? e)) }
  /* 窗口定好之后再剪一次，这才是启动时该跑的那一次 prune。 */
  try { usage.prune() } catch (e) { console.warn('[xiom] usage prune failed', e?.message) }
  gateway = createGateway({
    /* A getter, not a string: the relay guard may have to move the relay (see the top of boot),
       and an upstream frozen at boot is how a moved relay turns into "gateway is broken until
       you restart" — the exact shape of the outage this version fixes. */
    upstreamBase: () => 'http://127.0.0.1:' + (relayWanted ?? relay?.port ?? RELAY_PORT) + '/v1',
    upstreamKey: () => (relay && relay.key) || '',
    embeddingsUpstream: readEmbeddingsUpstream(),
    getKey: () => gatewayKey,
    // Extra keys are checked by digest against this live list, so creating or disabling one
    // takes effect on the very next request — no restart, nothing to reload.
    keys: () => keysDoc.keys,
    maxConcurrent: keysDoc.maxConcurrent ?? 32,
    /* Per-channel cap: the global one does not stop a single slow channel from taking it all. */
    perChannelConcurrent: keysDoc.perChannel ?? 8,
    /* Advisory: only the sidecar makes it bite. 0 means "window unknown, let the upstream answer". */
    /* /health should not claim a window table that is not there. */
    contextSource: () => (existsSync(contextFile()) ? 'context.json' : 'none'),
    contextWindow: (model) => {
      if (model === '' || model === undefined) return 0
      const windows = readContextWindows()
      const named = windows.models?.[model]
      /* '别名/模型' is a hand-added endpoint: the pool has no say in its window, so only an
         explicit entry may speak for it — a blanket default would be a guess. */
      if (named === undefined && model.indexOf('/') > 0) return 0
      const n = Number(named ?? windows.fallback)
      return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
    },
    lanAddresses: () => lanUrls(gateway.state.port),
    /* The gateway writes one ledger row per finished call and teaches the catalogue what each
       model can actually do. Both are optional: without them it behaves exactly as before. */
    usage,
    catalog,
    /* Read-only view of the credential store: /v1/models marks a channel 'dead' when every one of
       its accounts is expired, which is both honest and stops ?healthy=1 recommending it. */
    deadProviders: () => accounts?.deadProviders() ?? new Set(),
    /* 没有账号的渠道不是本机能服务的渠道：池子的缓存目录可能还留着它们，网关不再转发。 */
    liveProviders: () => accounts?.liveProviders() ?? null,
    poolChannels: () => poolChannels,
    /* Direct upstreams: endpoints the user registered by hand (upstreams.mjs). A model is
       addressed as 别名/模型, so one gateway serves pool channels and hand-added APIs at once. */
    directUpstream: (model) => (upstreams === null ? null : upstreams.resolve(model)),
    directModels: () => (upstreams === null ? [] : upstreams.models()),
    directSummary: () => (upstreams === null ? null : upstreams.summary()),
    routingConfig,
    log: (line) => console.log('[xiom] ' + line),
  })
  logging.registerSecret(gatewayKey)
  gateway.setKey(gatewayKey)
  gateway.setEnabled(saved.gatewayEnabled !== false)
  /* The public port is a promise to clients already pointed at it, so a busy port is not
     "warn and move on": name whoever holds it, take the next free port, remember it, and leave
     the whole story where the card and the self-check can both repeat it. Silence here is what
     let the pool relay sit on 8326 and answer for XIOM. */
  gatewayNote = ''
  gatewayOwner = ''
  try { await gateway.start({ host: gatewayHostWanted, port: gatewayPortWanted }) }
  catch (e) {
    const who = describeOwner(portOwner(gatewayPortWanted))
    gatewayOwner = who
    const blocker = who === '' ? '另一个程序' : who
    console.warn('[xiom] gateway cannot listen on ' + gatewayHostWanted + ':' + gatewayPortWanted +
      (who === '' ? '' : ' — held by ' + who) + ': ' + (e?.message ?? e))
    const alt = e?.code === 'EADDRINUSE' ? await findFreePort(gatewayPortWanted + 1, { span: 20, skip: [relay?.port ?? 0] }) : null
    if (alt !== null) {
      try {
        await gateway.start({ host: gatewayHostWanted, port: alt })
        /* The saved port is intent, not circumstance: it is what the user asked for and what their
           clients were told. Overwriting it here would make a one-off squatter permanent, so the
           fallback lives in gateway.state for this run only and the next launch tries the wanted
           port again. */
        gatewayNote = gatewayPortWanted + ' 被' + blocker + '占用，网关这次改用 ' + alt +
          ' —— 客户端要把地址改成 http://' + gatewayHostWanted + ':' + alt + '/v1（密钥不变）；占用解除后重启会回到 ' + gatewayPortWanted
        console.warn('[xiom] gateway moved to ' + gateway.endpoint() + ' because ' + gatewayPortWanted + ' is busy')
      } catch (e2) {
        gatewayNote = gatewayPortWanted + ' 被' + blocker + '占用，换到 ' + alt + ' 也没起来：' + (e2?.message ?? e2)
        console.error('[xiom] gateway could not start on any port: ' + (e2?.message ?? e2))
      }
    } else {
      gatewayNote = gatewayPortWanted + ' 被' + blocker + '占用，网关没起来：' + (e?.message ?? e)
    }
  }
  /* No key characters in here: this line goes to a log file, and log files end up in support bundles. */
  console.log('[xiom] gateway ' + gateway.endpoint() + ' key configured' + (relay ? '' : ' (no upstream relay)'))

  /* 中继守护的两条起动线：立刻一次（启动时那一轮如果没绑上，这里就补上），然后每 20 秒一次。
     20 秒是「用户还没开始怀疑」与「日志里不会写出一个循环」之间的折中；绑定失败另有 5 分钟冷却。
     unref 与其它定时器一致：它不该拦着进程退出。 */
  void guardRelay('boot').catch((e) => console.warn('[xiom] relay guard failed: ' + String(e?.message ?? e)))
  relayTimer = setInterval(() => { void guardRelay('tick').catch((e) => console.warn('[xiom] relay guard failed: ' + String(e?.message ?? e))) }, 20000)
  if (typeof relayTimer.unref === 'function') relayTimer.unref()

  /* ---- ⑥ 路由链与渠道预热（Pro） --------------------------------------------------------------
     这两项原先只活在价格表里，产品中没有对应的闸门 —— 等于卖了个空位。现在补实：
     · 路由链：免费版留 1 条，第 2 条起需要 Pro。判据与面板共用 pro.mjs 的 limitsFor()。
     · 渠道预热：Pro 在网关起来后主动给渠道发一次最小请求，把「登录过期 / 没余额 / 服务挂了」
       的渠道在用户第一次调用之前就标死；免费版不跑（这是它省掉的那部分工作）。
     预热只做「测量」，失败照旧由网关的熔断机制记账，这里不额外改模型健康状态。 */
  /* 活的聚合文档在 XIOM 自己的池子目录里；旧位置也看一眼，只读，为的是本次迁移动过的用户
     不会因为一个没拷到的文件就变成 0 条链。 */
  const chainFiles = () => [
    join(poolHome, '.xdpool', 'aggregate.json'),
    join(app.getPath('home'), '.xdpool', 'aggregate.json'),
  ]
  const readChainCount = () => {
    let best = 0
    for (const file of chainFiles()) {
      try {
        const doc = JSON.parse(readFileSync(file, 'utf8'))
        const list = Array.isArray(doc?.combos) ? doc.combos : []
        if (list.length > best) best = list.length
      } catch { /* 文件不在、被占用、内容坏了 —— 都当 0 条，绝不抛到启动路径上 */ }
    }
    return best
  }
  const chainLimits = () => {
    const limits = limitsFor(entitlement)
    return { count: readChainCount(), limit: limits.chains }
  }
  /* 真正把上限落地：渲染层的拦截只能管住面板，管不住 curl。链是整张表写进
     aggregate.json 的，所以唯一的硬闸门就在这份文件上 —— 免费版超出部分不删掉，
     而是先整份备份成 .over-limit.bak（Pro 到期或用户想找回都不至于丢），再只保留前 N 条。
     只限制，不阻止启动；文件坏了、被占用、没有这个文件，一律安静跳过。 */
  const enforceChainLimit = (why = 'boot') => {
    const { limit } = chainLimits()
    if (!Number.isFinite(limit) || limit <= 0) return null
    for (const file of chainFiles()) {
      let doc = null
      try { doc = JSON.parse(readFileSync(file, 'utf8')) } catch { continue }
      if (doc === null || typeof doc !== 'object') continue
      const list = Array.isArray(doc.combos) ? doc.combos : []
      if (list.length <= limit) continue
      try {
        writeFileSync(file + '.over-limit.bak', JSON.stringify(doc, null, 2))
        doc.combos = list.slice(0, limit)
        const tmp = file + '.tmp'
        writeFileSync(tmp, JSON.stringify(doc, null, 2))
        renameSync(tmp, file)
        console.log('[xiom] chain limit: kept ' + limit + ' of ' + list.length + ' chains in ' + file +
          ' (free tier; original saved as .over-limit.bak, reason=' + why + ')')
      } catch (e) {
        console.warn('[xiom] chain limit could not trim ' + file + ': ' + String(e?.message ?? e))
      }
    }
    return chainLimits()
  }
  rearmChainLimit = enforceChainLimit
  /* 启动时就裁一次：免费版若上一轮（Pro 试用期）留下了多条链，这里把它收回到 1 条。
     先备份再裁 —— 用户升级回来能整份找回，而不是发现自己被静默删了东西。 */
  try {
    const trimmed = enforceChainLimit('boot')
    if (trimmed && trimmed.count > 0 && trimmed.limit > 0) {
      console.log('[xiom] chains: ' + trimmed.count + '/' + (trimmed.limit === 0 ? '不限' : trimmed.limit))
    }
  } catch (e) { console.warn('[xiom] chain limit at boot skipped: ' + String(e?.message ?? e)) }
  /* 预热本体：一次跑一小批，跑完记在 poolWarmState 里给面板看。失败不抛、不拦启动。 */
  const runPoolWarm = async (why = 'boot') => {
    if (!gate(entitlement, FEATURES.POOL_WARM)) {
      poolWarmState = { at: Date.now(), ok: 0, failed: 0, total: 0, note: '免费版不预热（属于 Pro）' }
      return poolWarmState
    }
    if (poolWarmState.running === true) return poolWarmState
    poolWarmState = { ...poolWarmState, running: true, why }
    try {
      let ids = []
      try { ids = await gateway.listModels() } catch { ids = [] }
      ids = [...new Set((ids ?? []).filter((m) => typeof m === 'string' && m.trim() !== ''))].slice(0, 24)
      if (ids.length === 0) {
        poolWarmState = { at: Date.now(), ok: 0, failed: 0, total: 0, note: '没有可预热的模型', running: false, why }
        return poolWarmState
      }
      /* 六路并发，8 秒超时：注水是背景工作，不许和用户请求抢带宽，也不许拖住启动。 */
      const part = await gateway.probe({ models: ids, concurrency: 6, timeoutMs: 8000 })
      const ok = Number(part?.ok ?? 0)
      const failed = Number(part?.failed ?? 0)
      poolWarmState = {
        at: Date.now(), ok, failed, total: ids.length, running: false, why,
        note: '预热 ' + ids.length + ' 个渠道：可用 ' + ok + '，不可用 ' + failed,
      }
      console.log('[xiom] pool warm: ' + poolWarmState.note)
    } catch (e) {
      poolWarmState = { at: Date.now(), ok: 0, failed: 0, total: 0, running: false, note: '预热中断：' + String(e?.message ?? e), why }
      console.warn('[xiom] pool warm failed: ' + String(e?.message ?? e))
    }
    return poolWarmState
  }
  rearmPoolWarm = runPoolWarm
  /* 启动即预热（Pro），之后每 30 分钟补一次：渠道过期是渐进的，等用户撞上就太晚了。 */
  if (gate(entitlement, FEATURES.POOL_WARM)) {
    const warmTimer = setTimeout(() => { void runPoolWarm('boot') }, 4000)
    if (typeof warmTimer.unref === 'function') warmTimer.unref()
    const warmTick = setInterval(() => { void runPoolWarm('tick') }, 30 * 60 * 1000)
    if (typeof warmTick.unref === 'function') warmTick.unref()
  }
  /* 手动预热：面板上的「现在预热一次」。免费版点它会拿到 402 与购买区，而不是静默无反应。 */
  ws.register({ kind: 'exact', path: '/xiom/warm', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method === 'GET') return json(res, 200, { ok: true, poolWarm: poolWarmState, tier: entitlement.ok ? 'pro' : 'free' })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    if (!proGate(FEATURES.POOL_WARM, '渠道预热')) return proNeeded(res, FEATURES.POOL_WARM, '预热渠道')
    const answer = await runPoolWarm('manual')
    return json(res, 200, { ok: true, poolWarm: answer })
  }})

  /* 排查报告的数据源：/xiom/troubleshoot 与诊断包内嵌的 troubleshoot.md 共用这一份，避免两处口径漂移。 */
  const troubleshootInput = (at = Date.now()) => {
    const snap = lastSelfcheck ?? { at, checks: [] }
    const rcfg = routingConfig === null ? null : routingConfig.get()
    return {
      version: app.getVersion(),
      at,
      checks: snap.checks,
      breakerEvents: gateway === null || typeof gateway.breakerEvents !== 'function' ? [] : gateway.breakerEvents(),
      config: {
        ports: { ui: ws.port, gateway: gateway === null ? null : gateway.state.port, relay: (relay && relay.port) || RELAY_PORT },
        gateway: { enabled: gateway !== null && gateway.state.enabled === true, host: gateway === null ? '' : gateway.state.host, stats: gateway === null ? {} : gateway.state.stats },
        upstreams: upstreams === null ? null : upstreams.summary(),
        routing: rcfg === null ? null : routingDiagnosticsSummary(rcfg),
        guardrails: rcfg === null ? null : Object.fromEntries(INTENT_ALIASES.map((n) => ['xiom/' + n, guardrailSummary(effectiveGuardrailsOf(rcfg, { alias: n }))])),
      },
    }
  }

  /* ---- 诊断包 -----------------------------------------------------------------------------
     Support without this costs a week of "please send me your logs". Every input already sits on
     disk; the bundle gathers it, masks it on the way in (diagnostics.mjs), and drops one zip on the
     desktop — a place the user can find without a file dialog and without a path from me. */
  const makeDiagnostics = async (wanted = {}) => {
    const at = new Date()
    const two = (n) => String(n).padStart(2, '0')
    const stamp = '' + at.getFullYear() + two(at.getMonth() + 1) + two(at.getDate()) + '-' + two(at.getHours()) + two(at.getMinutes()) + two(at.getSeconds())
    const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }
    const entries = [
      jsonEntry('settings.json', readJson(join(dataDir, 'settings.json'))),
      jsonEntry('keys.json', readJson(keysFile())),
      jsonEntry('upstreams.json', readJson(join(dataDir, 'upstreams.json'))),
      jsonEntry('catalog.json', readJson(join(dataDir, 'catalog.json'))),
      jsonEntry('context.json', readJson(contextFile())),
      jsonEntry('ledger.json', { recent: usage === null ? [] : usage.recent(200) }),
      /* 025: 开关/护栏/标签摘要入诊断包, 不带密钥/prompt/perKey 标识. */
      jsonEntry('routing.json', routingConfig === null ? null : routingDiagnosticsSummary(routingConfig.get())),
      /* 043: 监听边界与三类密钥保护方式分别写明, 不夸大宣称 (D8). */
      jsonEntry('security.json', securityPosture({ host: gateway.state.host, port: gateway.state.port, sealAvailable: sealAvailable() })),
    ]
    /* A failed probe is itself diagnostic information, so record the error rather than abort. */
    const grab = async (url) => {
      try { const answer = await fetch(url); return await answer.json() }
      catch (e) { return { error: String(e?.message ?? e) } }
    }
    entries.push(jsonEntry('health.json', await grab('http://' + gateway.state.host + ':' + gateway.state.port + '/health')))
    entries.push(jsonEntry('selfcheck.json', await grab('http://127.0.0.1:' + ws.port + '/xiom/selfcheck')))
    if (wanted.includeLogs !== false) {
      try { for (const row of collectLogs(logDir())) entries.push(row) }
      catch (e) { entries.push({ name: 'logs/README.txt', text: '读取日志失败：' + String(e?.message ?? e) }) }
    }
    /* 根目录内嵌的 troubleshoot.md 与 /xiom/troubleshoot 同源：八项自检 + 最近熔断事件 + 脱敏配置摘要。 */
    const report = ensureTroubleshoot([], troubleshootInput(at.getTime()))
    const manifest = {
      product: 'XIOM', version: app.getVersion(), at: at.toISOString(),
      platform: process.platform, arch: process.arch,
      electron: process.versions.electron, node: process.versions.node,
      includeLogs: wanted.includeLogs !== false,
      files: ['manifest.json', 'README.txt', ...report.map((row) => row.name), ...entries.map((row) => row.name)],
    }
    const all = [
      jsonEntry('manifest.json', manifest, { mask: false }),
      { name: 'README.txt', text: readmeText(stamp) },
      ...report,
      ...entries,
    ]
    const file = join(app.getPath('desktop'), 'XIOM-诊断-' + stamp + '.zip')
    const written = writeBundle(file, all, { when: at })
    console.log('[xiom] diagnostics bundle ' + written.file + ' (' + written.bytes + ' B, ' + written.entries.length + ' files)')
    return written
  }
  diagnosticsBundle = makeDiagnostics
  /* 025 功能开关: 别名总开关/单别名/响应头, 写 routing.json 立即生效. */
  ws.register({ kind: 'exact', path: '/xiom/routing', handler: async (req, res) => {
    if (routingConfig === null) return json(res, 503, { error: 'routing config is not ready' })
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method === 'GET') return json(res, 200, { ok: true, routing: routingDiagnosticsSummary(routingConfig.get()) })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    const chunks = await uiChunks(req, res)
    if (chunks === null) return
    let patch = {}
    try { patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    const features = {}
    if (typeof patch.intentAliases === 'boolean') features.intentAliases = patch.intentAliases
    if (typeof patch.responseHeaders === 'boolean') features.responseHeaders = patch.responseHeaders
    const aliases = {}
    if (patch.aliases !== null && typeof patch.aliases === 'object') {
      for (const name of INTENT_ALIASES) {
        const v = patch.aliases['xiom/' + name] ?? patch.aliases[name]
        if (typeof v === 'boolean') aliases['xiom/' + name] = { ...routingConfig.aliasConfig(name), enabled: v }
      }
    }
    routingConfig.update({ features, aliases })
    return json(res, 200, { ok: true, routing: routingDiagnosticsSummary(routingConfig.get()) })
  }})
  /* ---- M4 风险/验证/健康/别名设置 (034-043) -----------------------------------
     渠道视图只带标签/健康/能力与「额度未知」, 不带密钥、账号标识与 prompt;
     写操作都要 UI 令牌, 风险开启走确认 + 审计 (035/036). */
  const routingBody = async (req, res) => {
    const chunks = await uiChunks(req, res)
    if (chunks === null) return null
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  }
  const channelModels = () => {
    const byChannel = new Map()
    const add = (channel, model) => {
      if (!channel || !model) return
      if (!byChannel.has(channel)) byChannel.set(channel, [])
      if (!byChannel.get(channel).includes(model)) byChannel.get(channel).push(model)
    }
    for (const entry of catalog?.list() ?? []) add(entry.channel || String(entry.id).split(':')[0], entry.id)
    for (const entry of upstreams?.models() ?? []) {
      const id = String(entry?.id ?? '')
      if (id.includes('/')) add(id.slice(0, id.indexOf('/')), id)
    }
    for (const channel of Object.keys(routingConfig?.get().channelMeta ?? {})) {
      if (!byChannel.has(channel)) byChannel.set(channel, [])
    }
    return byChannel
  }
  const channelViews = () => {
    const rows = usage === null ? [] : usage.rowsInWindow(7)
    const byChannel = channelModels()
    return [...byChannel.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([channel, models]) => channelView({
      channel,
      meta: routingConfig.channelMetaOf(channel),
      models,
      rows: rows.filter((r) => (r.channel || String(r.model).split(':')[0]) === channel),
    }))
  }
  ws.register({ kind: 'exact', path: '/xiom/routing/channels', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (routingConfig === null) return json(res, 503, { error: 'routing config is not ready' })
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
    return json(res, 200, { ok: true, channels: channelViews(),
      verify: routingConfig.get().verify,
      security: securityPosture({ host: gateway.state.host, port: gateway.state.port, sealAvailable: sealAvailable() }) })
  }})
  /* 035: terms_unverified/avoid_auto 开启自动路由须确认并写审计; manual_only 不提供开启. */
  ws.register({ kind: 'exact', path: '/xiom/routing/channel', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (routingConfig === null) return json(res, 503, { error: 'routing config is not ready' })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    let patch = {}
    try { patch = await routingBody(req, res); if (patch === null) return } catch { return json(res, 400, { error: 'body is not JSON' }) }
    const channel = String(patch.channel ?? '').trim()
    if (channel === '') return json(res, 400, { error: 'channel is required' })
    const before = routingConfig.channelMetaOf(channel)
    const next = {}
    if (patch.riskTag !== undefined) {
      if (!RISK_TAGS.includes(patch.riskTag)) return json(res, 400, { error: 'unknown riskTag' })
      next.riskTag = patch.riskTag
      next.riskCheckedAt = Date.now()
    }
    if (typeof patch.riskBasis === 'string') { next.riskBasis = patch.riskBasis.slice(0, 500); next.riskCheckedAt = Date.now() }
    if (typeof patch.allowAutoOverride === 'boolean') {
      const tag = next.riskTag ?? before.riskTag
      if (patch.allowAutoOverride === true && tag === 'manual_only') {
        return json(res, 403, { error: 'manual_only 渠道不提供自动开启，只能显式指定' })
      }
      if (patch.allowAutoOverride === true && before.allowAutoOverride !== true
        && (tag === 'terms_unverified' || tag === 'avoid_auto') && patch.confirmed !== true) {
        return json(res, 400, { error: '开启高风险渠道自动路由需要风险确认', needsConfirm: true,
          confirmText: autoEnableConfirmText(channel, tag) })
      }
      next.allowAutoOverride = patch.allowAutoOverride
    }
    routingConfig.setChannelMeta(channel, next, { actor: 'user' })
    return json(res, 200, { ok: true, channels: channelViews(), audit: routingConfig.auditLog() })
  }})
  /* 036: 审计只读列表与导出. */
  ws.register({ kind: 'exact', path: '/xiom/routing/audit', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (routingConfig === null) return json(res, 503, { error: 'routing config is not ready' })
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
    return json(res, 200, { ok: true, audit: routingConfig.auditLog() })
  }})
  for (const [path, type, render] of [
    ['/xiom/routing/audit.csv', 'text/csv;charset=utf-8', auditToCsv],
    ['/xiom/routing/audit.md', 'text/markdown;charset=utf-8', auditToMarkdown],
  ]) {
    ws.register({ kind: 'exact', path, handler: async (req, res) => {
      if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
      if (routingConfig === null) return json(res, 503, { error: 'routing config is not ready' })
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
      res.writeHead(200, { 'content-type': type })
      return res.end(render(routingConfig.auditLog()))
    }})
  }
  /* 041: 别名卡片 + 三层护栏 (全局/每别名/每密钥) 设置, 改完立即生效. */
  const routingSettingsView = () => {
    const doc = routingConfig.get()
    return {
      cards: ALIAS_CARDS,
      features: doc.features,
      verify: doc.verify,
      aliases: doc.aliases,
      guardrails: doc.guardrails,
      effective: Object.fromEntries(INTENT_ALIASES.map((n) => ['xiom/' + n, routingConfig.effectiveGuardrails({ alias: n })])),
      channelCount: channelModels().size,
    }
  }
  ws.register({ kind: 'exact', path: '/xiom/routing/settings', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (routingConfig === null) return json(res, 503, { error: 'routing config is not ready' })
    if (req.method === 'GET') return json(res, 200, { ok: true, settings: routingSettingsView() })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    let patch = {}
    try { patch = await routingBody(req, res); if (patch === null) return } catch { return json(res, 400, { error: 'body is not JSON' }) }
    const update = {}
    if (patch.features !== null && typeof patch.features === 'object') update.features = patch.features
    if (patch.verify !== null && typeof patch.verify === 'object') {
      update.verify = { autoDaily: patch.verify.autoDaily === true }
    }
    if (patch.aliases !== null && typeof patch.aliases === 'object') {
      update.aliases = {}
      for (const name of INTENT_ALIASES) {
        const v = patch.aliases['xiom/' + name] ?? patch.aliases[name]
        if (v !== null && typeof v === 'object') update.aliases['xiom/' + name] = { ...routingConfig.aliasConfig(name), ...v }
      }
    }
    if (patch.guardrails !== null && typeof patch.guardrails === 'object') update.guardrails = patch.guardrails
    routingConfig.update(update)
    return json(res, 200, { ok: true, settings: routingSettingsView() })
  }})
  /* 037/040: 手动验证按钮与每日至多一次的自动验证 (默认关, 可关闭). */
  const runVerify = async ({ models, levels, trigger }) => {
    const now = Date.now()
    routingConfig.update({ verify: trigger === 'auto' ? { lastAutoVerifyAt: now } : { lastManualVerifyAt: now } })
    return gateway.probe({ models, levels, concurrency: 3, timeoutMs: 20000 })
  }
  ws.register({ kind: 'exact', path: '/xiom/routing/verify', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (routingConfig === null) return json(res, 503, { error: 'routing config is not ready' })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    let patch = {}
    try { patch = await routingBody(req, res); if (patch === null) return } catch { return json(res, 400, { error: 'body is not JSON' }) }
    const trigger = patch.trigger === 'auto' ? 'auto' : 'manual'
    const decision = verifyDecision({ trigger, autoDaily: routingConfig.get().verify.autoDaily,
      lastAutoVerifyAt: routingConfig.get().verify.lastAutoVerifyAt })
    if (!decision.allowed) return json(res, 429, { error: '自动验证未到期或已关闭', ...decision })
    let models = Array.isArray(patch.models) ? patch.models.filter((m) => typeof m === 'string' && m !== '').slice(0, 20) : []
    if (models.length === 0 && typeof patch.channel === 'string' && patch.channel !== '') {
      models = (channelModels().get(patch.channel) ?? []).slice(0, 1)
    }
    if (models.length === 0) return json(res, 400, { error: '没有可验证的模型（渠道还没有模型记录）' })
    const levels = Array.isArray(patch.levels) && patch.levels.length > 0
      ? patch.levels : ['model_list', 'minimal_request', 'tool_call', 'streaming']
    try {
      const result = await runVerify({ models, levels, trigger })
      return json(res, 200, { ok: true, verify: result, channels: channelViews() })
    } catch (e) { return json(res, 500, { error: String(e?.message ?? e) }) }
  }})
  /* 040 自动验证: 每小时检查一次, 仅用户开启 autoDaily 且距上次满 24h 才跑,
     只验每渠道一个代表模型, 消耗记 verify 账. 默认关. */
  const autoVerifyTimer = setInterval(() => {
    try {
      if (routingConfig === null || (probeJob !== null && probeJob.running === true)) return
      const v = routingConfig.get().verify
      if (!verifyDecision({ trigger: 'auto', autoDaily: v.autoDaily, lastAutoVerifyAt: v.lastAutoVerifyAt }).allowed) return
      const models = [...channelModels().values()].map((list) => list[0]).filter(Boolean).slice(0, 40)
      if (models.length === 0) return
      void runVerify({ models, levels: ['minimal_request'], trigger: 'auto' }).catch(() => {})
    } catch { /* never take the app down for a background verify */ }
  }, 3600000)
  if (typeof autoVerifyTimer.unref === 'function') autoVerifyTimer.unref()
  ws.register({ kind: 'exact', path: '/xiom/diagnostics', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    const chunks = []
    let total = 0
    for await (const chunk of req) {
      total += chunk.length
      /* The UI only ever posts a small flag object here. Cap it so a stray client cannot
         park the main process by streaming gigabytes into this endpoint. */
      if (total > 1048576) return json(res, 413, { error: 'body is larger than 1 MiB' })
      chunks.push(chunk)
    }
    let patch = {}
    try { patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    try {
      const written = await makeDiagnostics({ includeLogs: patch.includeLogs !== false })
      return json(res, 200, { ok: true, file: written.file, bytes: written.bytes, entries: written.entries })
    } catch (e) { return json(res, 500, { error: String(e?.message ?? e) }) }
  }})
  /* 一键生成 AI 友好的排查报告：最近一次自检 + 最近熔断事件 + 脱敏配置摘要，纯文本直接贴给 AI/Issue。
     只读、不写盘；未跑过自检时自检段为空，不在这里重复探测（避免一次 GET 触发中继修复等副作用）。 */
  ws.register({ kind: 'exact', path: '/xiom/troubleshoot', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
    try {
      const report = troubleshootReport(troubleshootInput())
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(report)
    } catch (e) { return json(res, 500, { error: String(e?.message ?? e) }) }
  }})
  /* 主流客户端一键配置：GET 给出每个客户端的合并结果预览，POST apply 先按时间戳备份再写入。
     密钥只回给持有本窗口 UI token 的调用方；写入目标是用户目录下的客户端配置文件，不在主配置里动任何东西。 */
  const clientCtx = () => ({
    baseUrl: 'http://127.0.0.1:' + String(gateway === null ? GATEWAY_PORT : gateway.state.port),
    apiKey: gateway !== null && gateway.state.enabled === true ? gatewayKey : '',
    model: '',
  })
  ws.register({ kind: 'exact', path: '/xiom/clients', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
    try { return json(res, 200, { ok: true, clients: listClients().map((c) => clientPlan(c.id, clientCtx())) }) } catch (e) { return json(res, 500, { error: String(e?.message ?? e) }) }
  }})
  ws.register({ kind: 'exact', path: '/xiom/clients/apply', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    const chunks = await uiChunks(req, res)
    if (chunks === null) return
    let patch = {}
    try { patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    try {
      const result = applyClient(patch?.id, clientCtx())
      return json(res, result.ok === true ? 200 : 400, result)
    } catch (e) { return json(res, 500, { error: String(e?.message ?? e) }) }
  }})
  ws.register({ kind: 'exact', path: '/xiom/clients/revert', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    const chunks = await uiChunks(req, res)
    if (chunks === null) return
    let patch = {}
    try { patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    try {
      const result = revertClient(patch?.id, clientCtx())
      return json(res, result.ok === true ? 200 : 400, result)
    } catch (e) { return json(res, 500, { error: String(e?.message ?? e) }) }
  }})

  // Control surface for the card's 网关 page (same origin as the UI).
  /* The plain key used to be handed to anyone who asked on 127.0.0.1:8325, so any local
     process could walk off with it. Now the card has to present the per-launch token that
     only the served HTML carries; everything else gets the masked form. */
  const gatewayStatus = (options = {}) => ({
    enabled: gateway.state.enabled, listening: gateway.state.error === '',
    host: gateway.state.host, port: gateway.state.port, endpoint: gateway.endpoint(),
    key: gateway.state.enabled ? (options.reveal === true ? gatewayKey : maskKey(gatewayKey)) : '',
    keyMasked: gateway.state.enabled ? maskKey(gatewayKey) : '', keyRevealed: options.reveal === true && gateway.state.enabled,
    error: gateway.state.error,
    /* errorText is the sentence the card shows: a bare "listen EADDRINUSE: …" tells a user nothing
       about what to do, and a port that moved in silence is worse than one that failed. */
    errorText: gatewayNote !== '' ? gatewayNote : (gateway.state.error === '' ? '' : '端口监听失败：' + gateway.state.error),
    portOwner: gatewayOwner,
    note: gatewayNote,
    stats: gateway.state.stats,
  })
  ws.register({ kind: 'exact', path: '/xiom/gateway', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method === 'GET') return json(res, 200, gatewayStatus({ reveal: uiTokenOk(req) }))
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    const chunks = await uiChunks(req, res)
    if (chunks === null) return
    let patch = {}
    try { patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    try {
      if (patch.key === '') gatewayKey = randomKey()
      else if (typeof patch.key === 'string' && patch.key !== '') gatewayKey = patch.key
      if (typeof patch.enabled === 'boolean') saved.gatewayEnabled = patch.enabled
      /* 监听 0.0.0.0 = 把网关开给整个局域网，这是 Pro 的第一项能力（一台机器给全组用）。
         免费版仍然可以在本机 127.0.0.1 上无限用，只是不能对外广播。 */
      if (typeof patch.host === 'string' && patch.host !== '127.0.0.1' && patch.host !== 'localhost') {
        if (!proGate(FEATURES.LAN_SHARE, '局域网共享')) return proNeeded(res, FEATURES.LAN_SHARE, '把网关开放给局域网')
      }
      if (typeof patch.host === 'string') saved.gatewayHost = patch.host
      if (typeof patch.port === 'number') saved.gatewayPort = patch.port
      await storeGatewayKey(settings, gatewayKey)
      await settings.update('xiom', xiomFields(saved))
      gateway.setKey(gatewayKey)
      gateway.setEnabled(saved.gatewayEnabled !== false)
      const wantPort = Number(saved.gatewayPort ?? GATEWAY_PORT)
      const wantHost = saved.gatewayHost ?? '127.0.0.1'
      /* A dead gateway has to be restartable: with only "port or host changed" as the test, asking
         the card to retry the port it failed on was a no-op and the stale error stayed on screen. */
      if (wantPort !== gateway.state.port || wantHost !== gateway.state.host || gateway.state.error !== '') {
        try {
          await gateway.start({ host: wantHost, port: wantPort })
          gatewayNote = ''
          gatewayOwner = ''
        } catch (e) {
          const who = describeOwner(portOwner(wantPort))
          gatewayOwner = who
          gatewayNote = wantPort + ' 被' + (who === '' ? '另一个程序' : who) + '占用，网关没起来：' + (e?.message ?? e)
          return json(res, 409, { error: gatewayNote, ...gatewayStatus({ reveal: uiTokenOk(req) }) })
        }
      }
      json(res, 200, gatewayStatus({ reveal: uiTokenOk(req) }))
    } catch (e) { json(res, 500, { error: String(e?.message ?? e), ...gatewayStatus({ reveal: uiTokenOk(req) }) }) }
  }})

  // Same-origin model list for the card's 网关 page (the gateway itself is cross-origin).
  ws.register({ kind: 'exact', path: '/xiom/gateway/models', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    try {
      const base = 'http://' + gateway.state.host + ':' + gateway.state.port + '/v1/models'
      const upstream = await fetch(base, { headers: { authorization: 'Bearer ' + gatewayKey } })
      const text = await upstream.text()
      res.writeHead(upstream.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
      res.end(text)
    } catch (e) { json(res, 502, { error: String(e?.message ?? e) }) }
  }})

  // Keys panel: mint, disable, delete extra keys and cap concurrency. Everything here is
  // gated on the per-launch UI token — a plain local process cannot mint a key for itself.
  const keysPublic = () => {
    const live = new Map((gateway?.keysReport?.() ?? []).map((row) => [row.id, row]))
    const master = live.get('master') ?? null
    return {
      host: gateway.state.host, port: gateway.state.port, endpoint: gateway.endpoint(),
      lan: gateway.state.host === '0.0.0.0' ? lanUrls(gateway.state.port) : [],
      maxConcurrent: keysDoc.maxConcurrent ?? 32,
      perChannel: keysDoc.perChannel ?? 8,
      channels: gateway.limits?.().channels ?? {},
      inFlight: gateway.limits?.().inFlight ?? 0,
      masterHint: gatewayKey === '' ? '' : maskKey(gatewayKey),
      masterLive: master,
      keys: keysDoc.keys.map((entry) => ({
        id: entry.id, label: entry.label, hint: entry.hint, enabled: entry.enabled !== false,
        rpm: Number(entry.rpm ?? 0), concurrent: Number(entry.concurrent ?? 0), createdAt: entry.createdAt,
        live: live.get(entry.id) ?? null,
      })),
    }
  }
  ws.register({ kind: 'exact', path: '/xiom/keys', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method === 'GET') return json(res, 200, keysPublic())
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    const chunks = await uiChunks(req, res)
    if (chunks === null) return
    let patch = {}
    try { patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    const action = String(patch.action ?? '')
    try {
      if (action === 'create') {
        /* 免费版 3 条附加密钥（手机、笔记本、家里的机器各一条，够了）；主密钥永远可用。
           再多就是「发给别人 / 给一个组用」，那属于 Pro。 */
        if ((keysDoc.keys ?? []).length >= FREE_KEY_LIMIT && !proGate(FEATURES.UNLIMITED_KEYS, '密钥不限数量')) {
          return proNeeded(res, FEATURES.UNLIMITED_KEYS, '新建第 ' + (FREE_KEY_LIMIT + 1) + ' 条密钥')
        }
        const secret = mintKey()
        const entry = {
          id: 'k_' + randomBytes(6).toString('hex'),
          label: (String(patch.label ?? '').trim() || '新密钥').slice(0, 40),
          hash: hashKey(secret), hint: hintOf(secret), enabled: true,
          rpm: clampInt(patch.rpm, 0, 10000, 60), concurrent: clampInt(patch.concurrent, 0, 64, 4),
          createdAt: Date.now(),
        }
        keysDoc.keys.push(entry)
        saveKeys()
        // The only moment the plain text exists: after this the disk holds a digest only.
        return json(res, 200, { ok: true, secret: secret, id: entry.id, keys: keysPublic() })
      }
      if (action === 'update') {
        const entry = keysDoc.keys.find((k) => k.id === String(patch.id ?? ''))
        if (!entry) return json(res, 404, { error: 'no such key' })
        if (typeof patch.enabled === 'boolean') entry.enabled = patch.enabled
        if (typeof patch.label === 'string' && patch.label.trim() !== '') entry.label = patch.label.trim().slice(0, 40)
        if (patch.rpm !== undefined) entry.rpm = clampInt(patch.rpm, 0, 10000, entry.rpm ?? 60)
        if (patch.concurrent !== undefined) entry.concurrent = clampInt(patch.concurrent, 0, 64, entry.concurrent ?? 4)
        saveKeys()
        return json(res, 200, { ok: true, keys: keysPublic() })
      }
      if (action === 'delete') {
        const before = keysDoc.keys.length
        keysDoc.keys = keysDoc.keys.filter((k) => k.id !== String(patch.id ?? ''))
        if (keysDoc.keys.length === before) return json(res, 404, { error: 'no such key' })
        saveKeys()
        return json(res, 200, { ok: true, keys: keysPublic() })
      }
      if (action === 'limits') {
        keysDoc.maxConcurrent = clampInt(patch.maxConcurrent, 1, 256, keysDoc.maxConcurrent ?? 32)
        if (patch.perChannel !== undefined) keysDoc.perChannel = clampInt(patch.perChannel, 1, 64, keysDoc.perChannel ?? 8)
        saveKeys()
        gateway.setLimits?.({ maxConcurrent: keysDoc.maxConcurrent, perChannel: keysDoc.perChannel ?? 8 })
        return json(res, 200, { ok: true, keys: keysPublic() })
      }
      return json(res, 400, { error: 'unknown action ' + (action === '' ? '(missing)' : action) })
    } catch (e) { json(res, 500, { error: String(e?.message ?? e) }) }
  }})

  // ---- ① 用量账本 / ② 模型能力目录 / ③ 一键体检：壳的侧栏之外再加两张自己的面板 ---------
  // Everything here is gated on the per-launch UI token: the ledger answers "which key spent what",
  // which is not something an arbitrary local process should be able to read.
  const daysParam = (raw, fallback) => clampInt(raw, 1, 365, fallback)
  ws.register({ kind: 'exact', path: '/xiom/usage', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const days = daysParam(url.searchParams.get('days'), 7)
    const wanted = String(url.searchParams.get('by') ?? 'model')
    const by = ['model', 'key', 'channel', 'path'].indexOf(wanted) === -1 ? 'model' : wanted
    try {
      json(res, 200, {
        ok: true, days, by, keepDays: usage.keepDays,
        stats: usage.stats(), totals: usage.totals(days),
        perDay: usage.perDay(days), breakdown: usage.breakdown(days, by),
        recent: usage.recent(50, Date.now(), {
          alias: url.searchParams.get('alias') ?? '',
          channel: url.searchParams.get('channel') ?? '',
          degraded: url.searchParams.get('degraded') === '1',
          blocked: url.searchParams.get('blocked') === '1',
        }),
        metrics: usage.metrics(days),
      })
    } catch (e) { json(res, 500, { error: String(e?.message ?? e) }) }
  }})
  /* The ledger's own export: the面板 asks for a download, so it must be a real CSV body rather
     than JSON the browser has to reshape. */
  ws.register({ kind: 'exact', path: '/xiom/usage.csv', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    try {
      /* 免费版导出最近 30 天（面板上就是这个窗口）；更长的历史与自动报表属于 Pro。 */
      const asked = daysParam(url.searchParams.get('days'), 30)
      const window = asked > 30 && !proGate(FEATURES.LEDGER_EXPORT, '导出超过 30 天账本') ? 30 : asked
      const body = usage.csv(window)
      res.setHeader('content-type', 'text/csv; charset=utf-8')
      res.setHeader('content-disposition', 'attachment; filename="xiom-usage-' + new Date().toISOString().slice(0, 10) + '.csv"')
      res.end(body)
    } catch (e) { json(res, 500, { error: String(e?.message ?? e) }) }
  }})
  /* 031 轨迹逐行导出 + 033 查看计数/清除本地指标. 导出含渠道成本, 不含 prompt/密钥. */
  ws.register({ kind: 'exact', path: '/xiom/usage/traces.csv', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const asked = daysParam(url.searchParams.get('days'), 30)
    const window = asked > 30 && !proGate(FEATURES.LEDGER_EXPORT, '导出超过 30 天轨迹') ? 30 : asked
    res.setHeader('content-type', 'text/csv; charset=utf-8')
    res.setHeader('content-disposition', 'attachment; filename="xiom-traces-' + new Date().toISOString().slice(0, 10) + '.csv"')
    res.end(usage.traceCsv(window))
  }})
  ws.register({ kind: 'exact', path: '/xiom/usage/trace-viewed', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    return json(res, 200, { ok: true, traceViews: usage.noteTraceView() })
  }})
  ws.register({ kind: 'exact', path: '/xiom/usage/clear-metrics', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    return json(res, 200, { ok: true, removed: usage.clearLocalMetrics() })
  }})
  /* 报表落盘：reports/ 下一天一份，重复生成就覆盖当天的（而不是越攒越多）。
     目录建不出来 / 盘满 / 权限不对都不抛给调用方 —— 报表是附加价值，不该弄坏主流程。 */
  const writeReportFile = (days = 7) => {
    const dir = join(dataDir, 'reports')
    mkdirSync(dir, { recursive: true })
    const at = new Date()
    const two = (n) => String(n).padStart(2, '0')
    const stamp = '' + at.getFullYear() + two(at.getMonth() + 1) + two(at.getDate())
    const file = join(dir, 'xiom-report-' + stamp + '.md')
    writeFileSync(file, usage.report(days), 'utf8')
    /* 顺手清掉 90 天以前的报表：这是给人看的摘要，不是审计账本，不必永久留着。 */
    try {
      const cutoff = Date.now() - 90 * 86400000
      for (const name of readdirSync(dir)) {
        const m = /^xiom-report-(\d{4}-\d{2}-\d{2})\.md$/.exec(name)
        if (m === null) continue
        if (new Date(m[1] + 'T00:00:00').getTime() < cutoff) { try { unlinkSync(join(dir, name)) } catch {} }
      }
    } catch {}
    return { file, at: at.toISOString() }
  }
  /* 用量报表（Pro）：一份 Markdown 周报式的总结，回答「谁在用、用了多少、哪条路在坏」。
     免费版没有这一项 —— 它保留的是账本本身（30 天可导出），报表是替人做汇总的那部分活。 */
  ws.register({ kind: 'exact', path: '/xiom/report', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET') {
      const days = daysParam(url.searchParams.get('days'), 7)
      if (!proGate(FEATURES.LEDGER_EXPORT, '生成用量报表')) return proNeeded(res, FEATURES.LEDGER_EXPORT, '用量报表')
      try {
        return json(res, 200, { ok: true, days, keepDays: usage.keepDays, markdown: usage.report(days) })
      } catch (e) { return json(res, 500, { error: String(e?.message ?? e) }) }
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    /* POST = 现在生成一份存到磁盘（面板上的「导出报表」按钮）。免费的 CSV 是即时生成的，
       报表落盘是为了让「每天一份」这条承诺有实物可指。 */
    if (!proGate(FEATURES.LEDGER_EXPORT, '保存用量报表')) return proNeeded(res, FEATURES.LEDGER_EXPORT, '用量报表')
    try {
      const written = writeReportFile(daysParam(url.searchParams.get('days'), 7))
      return json(res, 200, { ok: true, file: written.file, at: written.at })
    } catch (e) { return json(res, 500, { error: String(e?.message ?? e) }) }
  }})

  // ---- ⑤ 凭据健康：谁快过期了，以及刷新到底有没有续命 ------------------------------------
  ws.register({ kind: 'exact', path: '/xiom/accounts', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
    try {
      const snap = accounts.snapshot(Date.now(), true)
      return json(res, 200, { ok: true, ...snap, notes: accounts.lines() })
    } catch (e) { return json(res, 500, { error: String(e?.message ?? e) }) }
  }})
  /* account.refresh answers {ok:true, success:true} whether or not anything moved — measured on a
     loomy account whose expiresAt did not change by a single millisecond. So the panel compares the
     expiry before and after, and this route reports the difference instead of the claim. */
  /* One refresh per account at a time: a double click used to start two RPCs, both racing to
     write the same credential, and the second answer overwrote the first panel state. */
  const refreshJobs = new Map()
  ws.register({ kind: 'exact', path: '/xiom/accounts/refresh', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    /* This body is two short strings; anything bigger is not a refresh request. Bounded like the
       gateway, so a local page cannot make the UI listener buffer megabytes. */
    const chunks = []; let size = 0
    for await (const c of req) {
      size += c.length
      if (size > 64 * 1024) return json(res, 413, { error: 'body is too large (max 64 KiB)' })
      chunks.push(c)
    }
    let body = {}
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    if (body === null || typeof body !== 'object') return json(res, 400, { error: 'body must be a JSON object' })
    const provider = String(body.provider ?? '').trim().slice(0, 40)
    const accountId = String(body.accountId ?? '').trim().slice(0, 80)
    if (provider === '' || accountId === '') return json(res, 400, { error: 'provider and accountId are required' })
    const jobKey = provider + '/' + accountId
    if (refreshJobs.has(jobKey)) {
      return json(res, 409, { ok: false, refreshed: false, provider, accountId, busy: true,
        note: '这个账号正在刷新，请等它完成后再看结果。', accounts: accounts.snapshot() })
    }
    refreshJobs.set(jobKey, Date.now())
    try {
      const before = accounts.accountOf(provider, accountId)
      let answer = null
      try {
        answer = await packRpc('http://127.0.0.1:' + (ws?.port ?? 8325), 'account.refresh', { provider, accountId }, 20000)
      } catch (e) { answer = { error: String(e?.message ?? e) } }
      /* The pool may persist the new expiresAt a moment after it answers; poll briefly so a
         working refresh is not reported as a fake success. */
      const after = await waitForExpiry((id) => accounts.accountOf(provider, id), accountId, before)
      const outcome = refreshOutcome(before, after, answer)
      const freshAccounts = accounts.snapshot(Date.now(), true)
      if (outcome.refreshed) {
        await syncPoolCatalog('账号刷新')
        poolSync.signature = accounts.signature()
      }
      return json(res, 200, { ok: true, refreshed: outcome.refreshed, provider, accountId,
        before: before === null ? null : { expiresAt: before.expiresAt, state: before.state, expiresInMs: before.expiresInMs },
        after: after === null ? null : { expiresAt: after.expiresAt, state: after.state, expiresInMs: after.expiresInMs },
        /* Fresh, not the 30s cache: the panel replaces its whole account list with this answer,
           so a cached snapshot would show the just-refreshed account as expired again. */
        upstream: answer, note: outcome.note, accounts: freshAccounts })
    } finally { refreshJobs.delete(jobKey) }
  }})

  // The catalogue: what each model was measured to do, plus the user's alias / favourite / hidden.
  ws.register({ kind: 'exact', path: '/xiom/models', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method === 'GET') {
      try {
        /* 目录里的模型不会因为登出而被删（测量数据仍然有用），但列表要标出「这个渠道已经没有
           账号」，面板默认不把它们当可用模型列出来。 */
        let live = null
        try { live = accounts?.liveProviders() ?? null } catch { /* 读不到账号就当不知道 */ }
        const models = withChannelState(catalog.list(), { live, roster: poolChannels })
        const orphanChannels = [...new Set(models.filter((row) => row.loggedOut === true).map((row) => row.channel))]
        let taskCards = []
        try { taskCards = await gateway.taskCardSummary() } catch { /* the catalogue stays usable while upstream discovery is unavailable */ }
        return json(res, 200, { ok: true, file: catalog.file, summary: catalog.summary(), models, orphanChannels, taskCards })
      }
      catch (e) { return json(res, 500, { error: String(e?.message ?? e) }) }
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    const chunks = await uiChunks(req, res)
    if (chunks === null) return
    let patch = {}
    try { patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    const id = String(patch.id ?? '').trim()
    if (id === '') return json(res, 400, { error: 'id is required' })
    if (id.length > 200) return json(res, 400, { error: 'id is too long (max 200)' })
    /* 这个接口只能改目录里已有的行。以前它会给任意 id 建一行，任何人（或误点）都能把
       catalog.json 塞成一张不存在的模型表。 */
    if (catalog.get(id) === null) {
      return json(res, 404, { error: '目录里没有这个模型：' + id, hint: '先发一次请求或跑一次体检，目录记住它之后再改别名/收藏/隐藏' })
    }
    try {
      catalog.patch(id, { alias: patch.alias, favorite: patch.favorite, hidden: patch.hidden })
      if (typeof patch.canonicalId === 'string' || patch.canonicalId === null) catalog.setIdentity(id, patch.canonicalId)
      catalog.flush()
      json(res, 200, { ok: true, model: catalog.get(id), summary: catalog.summary() })
    } catch (e) { json(res, 500, { error: String(e?.message ?? e) }) }
  }})

  // The probe is started here and polled from there: 70 models at six in parallel outlives any
  // sensible HTTP request, and the panel wants to show progress while it runs.
  const startProbe = (models, timeoutMs) => {
    const job = { running: true, startedAt: Date.now(), finishedAt: 0, total: 0, done: 0, ok: 0, failed: 0, note: '', results: [] }
    probeJob = job
    void (async () => {
      try {
        let ids = Array.isArray(models) && models.length > 0
          ? models.filter((m) => typeof m === 'string' && m.trim() !== '').map((m) => m.trim())
          : await gateway.listModels()
        ids = [...new Set(ids)].slice(0, 400)
        job.total = ids.length
        if (ids.length === 0) { job.note = '上游没有返回任何模型。'; return }
        /* Batches of six so the panel can show movement; the gateway caps the real concurrency. */
        for (let i = 0; i < ids.length; i += 6) {
          const part = await gateway.probe({ models: ids.slice(i, i + 6), concurrency: 6, timeoutMs })
          for (const row of part.results) {
            job.results.push(row)
            job.done += 1
            if (row.ok === true) job.ok += 1
            else job.failed += 1
          }
        }
        job.note = '体检完成：可用 ' + job.ok + ' 个，不可用 ' + job.failed + ' 个。'
      } catch (e) {
        job.note = '体检中断：' + String(e?.message ?? e)
      } finally {
        job.running = false
        job.finishedAt = Date.now()
        try { catalog.flush() } catch {}
      }
    })()
    return job
  }
  const probePublic = () => {
    const job = probeJob
    if (job === null) return { running: false, startedAt: 0, finishedAt: 0, total: 0, done: 0, ok: 0, failed: 0, note: '', results: [] }
    return {
      running: job.running, startedAt: job.startedAt, finishedAt: job.finishedAt,
      total: job.total, done: job.done, ok: job.ok, failed: job.failed, note: job.note,
      results: job.results.slice().sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0)),
    }
  }
  ws.register({ kind: 'exact', path: '/xiom/probe', handler: async (req, res) => {
    if (!uiTokenOk(req)) return json(res, 403, { error: 'the XIOM UI token is required' })
    if (req.method === 'GET') return json(res, 200, { ok: true, summary: catalog.summary(), job: probePublic() })
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
    if (probeJob !== null && probeJob.running === true) return json(res, 409, { error: '体检正在进行中', job: probePublic() })
    const chunks = await uiChunks(req, res)
    if (chunks === null) return
    let patch = {}
    try { patch = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return json(res, 400, { error: 'body is not JSON' }) }
    const timeoutMs = clampInt(patch.timeoutMs, 3000, 60000, 12000)
    try {
      startProbe(patch.models, timeoutMs)
      json(res, 200, { ok: true, job: probePublic() })
    } catch (e) { json(res, 500, { error: String(e?.message ?? e) }) }
  }})

  /* Downloads belong in the Downloads folder. Without a save path Electron falls back to a
     modal save dialog, which for "export the ledger as CSV" is pure noise — and while that
     dialog is up the file sits in the folder as an orphan .tmp. */
  session.defaultSession.on('will-download', (event, item) => {
    try {
      const wanted = String(item.getFilename() ?? '').replace(/[\\/:*?"<>|]/g, '_') || 'xiom-download'
      const dot = wanted.lastIndexOf('.')
      const stem = dot > 0 ? wanted.slice(0, dot) : wanted
      const ext = dot > 0 ? wanted.slice(dot) : ''
      let target = join(app.getPath('downloads'), wanted)
      for (let n = 1; existsSync(target) && n < 200; n += 1) target = join(app.getPath('downloads'), stem + ' (' + String(n) + ')' + ext)
      item.setSavePath(target)
    } catch { /* if this fails Electron uses its own routine */ }
  })

  createWindow(origin)
  createTray(origin)
}

function createWindow(origin) {
  const saved = readWindowState()
  win = new BrowserWindow({
    width: saved.width ?? 1380, height: saved.height ?? 900,
    x: saved.x, y: saved.y,
    minWidth: 1024, minHeight: 680,
    title: 'XIOM', backgroundColor: captionLight ? SURFACE_LIGHT : SURFACE, autoHideMenuBar: true,
    titleBarStyle: 'hidden', titleBarOverlay: captionOverlay(),
    icon: existsSync(ICON_ICO) ? ICON_ICO : ICON,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  })
  if (saved.maximized) win.maximize()
  win.setMenuBarVisibility(false)
  win.loadURL(origin + '/')
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' } })
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) win.on(ev, saveWindowState)
  win.on('close', (ev) => {
    saveWindowState()
    if (quitting || !closeToTray || tray === null) return
    ev.preventDefault()
    win.hide()
    if (!hideHinted) {
      hideHinted = true
      try { tray.displayBalloon({ title: 'XIOM 还在后台运行', content: '网关继续工作。要彻底退出请用托盘菜单的「退出」。' }) } catch {}
      console.log('[xiom] window hidden to tray; the gateway keeps running')
    }
  })
  win.on('closed', () => { win = null })
}

function createTray(origin) {
  if (!existsSync(ICON)) return
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }))
  tray.setToolTip('XIOM — 大模型路由')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 XIOM', click: () => { if (win === null) createWindow(origin); else { win.show(); win.focus() } } },
    { label: '网关：' + gateway.endpoint() + (gateway.state.enabled ? '' : '（已关闭）'), enabled: false },
    { label: '复制网关地址', click: () => clipboard.writeText(gateway.endpoint()) },
    { label: '复制 API Key', click: () => clipboard.writeText(gateway.state.key) },
    { label: '复制 /v1/responses 示例', click: () => clipboard.writeText('curl ' + gateway.endpoint() + '/responses -H "Authorization: Bearer ' + gateway.state.key + '" -H "Content-Type: application/json" -d "{\\"model\\":\\"buddy:hy4flash-free\\",\\"input\\":\\"你好\\"}"') },
    /* Anthropic clients (Claude Code, Cline) want x-api-key + anthropic-version, not Bearer. */
    { label: '复制 /v1/messages 示例（Claude Code）', click: () => clipboard.writeText('curl ' + gateway.endpoint() + '/messages -H "x-api-key: ' + gateway.state.key + '" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" -d "{\\"model\\":\\"buddy:hy4flash-free\\",\\"max_tokens\\":256,\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"你好\\"}]}"') },
    /* Embeddings only work with a real vector service; the pool channels have none. */
    { label: '向量接口：如何接入', click: () => {
      void dialog.showMessageBox({ type: 'info', title: '向量接口 /v1/embeddings', message: '当前没有可用的向量渠道，网关会明确返回 501。',
        detail: '要启用，请新建配置文件（UTF-8 JSON）：\n' + embeddingsFile() + '\n\n内容示例（把 base 换成你的向量服务地址）：\n{ "base": "http://127.0.0.1:11434/v1", "key": "" }\n\n保存后重启 XIOM，/v1/embeddings 就会转发到该服务（model 名称原样透传，例如 bge-m3）。' })
    } },
    /* ⑤ The silent failure this exists for: a credential expires, the channel's models disappear
       from /v1/models, and nothing anywhere says why. */
    { label: '账号凭据健康', click: () => {
      let lines = []
      try { lines = accounts === null ? ['账号监视器还没就绪'] : accounts.lines() } catch (e) { lines = [String(e?.message ?? e)] }
      let head = '凭据都还新鲜'
      try {
        const snap = accounts === null ? null : accounts.snapshot()
        if (snap !== null && snap.counts.expired > 0) head = snap.counts.expired + ' 个凭据已过期'
        else if (snap !== null && snap.counts.expiring > 0) head = snap.counts.expiring + ' 个凭据 24 小时内过期'
      } catch { /* keep the neutral headline */ }
      void dialog.showMessageBox({ type: 'info', title: '账号凭据健康', message: head, detail: lines.join('\n') +
        '\n\n过期后那个渠道的模型会从 /v1/models 消失（「模型」面板会标成「凭据过期」）。' +
        '\n到「登录通道」重新授权即可；XIOM 只读这份凭据文件，不会自己去改账号。' })
    } },
    /* 中继是 XIOM 自己的上游：它一旦没在监听，网关每个渠道调用都会 ECONNREFUSED，而界面上
       只有自检那一行会红。守护定时器 20 秒一次会自动修；这个菜单项是给「正在看着红点的人」
       一个能点的东西（顺带把原因说出来，而不是只把灯变绿）。 */
    { label: '检查 / 修复池子中继', click: () => {
      if (relayRepair === null) { void dialog.showMessageBox({ type: 'warning', title: '池子中继', message: '网关还没起来，暂时没有可检查的中继。' }); return }
      void relayRepair('tray', { force: true }).then((answer) => {
        if (answer === null) {
          void dialog.showMessageBox({ type: 'warning', title: '池子中继', message: '中继守护还没就绪，稍等片刻再试。' })
          return
        }
        if (answer.ok !== true) {
          void dialog.showMessageBox({ type: 'error', title: '池子中继', message: '池子中继修复失败',
            detail: (answer.error || '原因未知') + '\n\n详细日志在「打开日志目录」里的今天那份文件。\n' +
              '如果是端口被别的程序占用，关掉占用者后再点一次，或重启 XIOM。' })
          return
        }
        void dialog.showMessageBox({ type: 'info', title: '池子中继',
          message: answer.repaired === true
            ? ('已修复：中继现在监听 127.0.0.1:' + answer.port + (answer.moved ? '（原端口被别人占了，已换号，网关跟着改）' : ''))
            : ('中继正常：127.0.0.1:' + answer.port),
          detail: '网关会把模型请求转发到这个私有中继，它不对外暴露。\n如果这一项反复变红，说明有别的程序在改写池子的 relay 配置（~/.xdpool/aggregate.json），' +
            '把端口写成了 XIOM 网关自己在用的号。' })
      }, (e) => { void dialog.showMessageBox({ type: 'error', title: '池子中继', message: String(e?.message ?? e) }) })
    } },
    { label: '打开日志目录', click: () => { try { mkdirSync(logDir(), { recursive: true }) } catch {} void shell.openPath(logDir()) } },
    /* Whoever reports a bug is the least equipped person to collect evidence. One click, one zip,
       screenshots of every state the gateway can be in — and nothing in it that they have to
       read before posting it (masking happens inside diagnostics.mjs). */
    { label: '生成诊断包（发给维护者前先看一眼）', click: () => {
      if (diagnosticsBundle === null) { void dialog.showMessageBox({ type: 'warning', title: '生成诊断包', message: '网关还没启动，暂时生成不了诊断包。' }); return }
      void diagnosticsBundle({ includeLogs: true }).then((written) =>
        dialog.showMessageBox({
          type: 'info', title: '诊断包已生成',
          message: '已写出 ' + written.entries.length + ' 个文件（' + Math.round(written.bytes / 1024) + ' KB）',
          detail: written.file + '\n\n包内没有明文密钥：密钥类字段只保留前 4 位与后 4 位，用户名替换成 <home>。\n建议先自己解压看一眼，再连同问题描述一起发给维护者。',
          buttons: ['打开所在文件夹', '关闭'], defaultId: 0, cancelId: 1,
        }).then((box) => { if (box.response === 0) shell.showItemInFolder(written.file) }),
        (e) => dialog.showMessageBox({ type: 'error', title: '诊断包生成失败', message: String(e?.message ?? e) })
      )
    } },
    { label: '功能与边界说明', click: () => { const p = app.isPackaged ? join(process.resourcesPath, 'XIOM-功能与边界.md') : join(HERE, 'XIOM-功能与边界.md'); void shell.openPath(p) } },
    /* Compliance: ship the attribution file next to the exe and make it one click away. */
    /* Naming the upstream is both an MIT obligation and ordinary courtesy: the packaged client.js
       is a modified copy, so the attribution has to be reachable from the product itself. */
    { label: '关于 XIOM', click: () => {
      const noticesPath = app.isPackaged ? join(process.resourcesPath, 'THIRD-PARTY-NOTICES.txt') : join(HERE, 'THIRD-PARTY-NOTICES.txt')
      const guidePath = app.isPackaged ? join(process.resourcesPath, 'XIOM-功能与边界.md') : join(HERE, 'XIOM-功能与边界.md')
      const box = dialog.showMessageBox({
        type: 'info', title: '关于 XIOM',
        message: 'XIOM ' + app.getVersion() + ' — 本地大模型路由',
        detail: '许可：MIT（Copyright (c) 2026 XIOM contributors）\n\n' +
          '基于 XD Pool（XDTrees，MIT）https://github.com/XDTrees/dsh-xdpool\n' +
          '渠道适配：channel-pack（Jet，MIT）\n\n' +
          'XIOM 是独立应用，不是 XD Pool 的官方版本，也未获其背书。\n' +
          '账号与 API Key 由你自己登录、自己提供；据此产生的合规与账号风险由使用者承担。\n\n' +
          '数据目录：' + dataDir + '\n日志目录：' + logDir(),
        buttons: ['功能说明', '第三方许可', '关闭'], defaultId: 2, cancelId: 2, noLink: true,
      })
      void box.then((r) => { if (r.response === 0) void shell.openPath(guidePath); else if (r.response === 1) void shell.openPath(noticesPath) })
    } },
    { label: '第三方许可与组件声明', click: () => { const p = app.isPackaged ? join(process.resourcesPath, 'THIRD-PARTY-NOTICES.txt') : join(HERE, 'THIRD-PARTY-NOTICES.txt'); shell.openPath(p) } },
    { type: 'separator' },
    /* Only meaningful once the gateway binds 0.0.0.0; on loopback it says so instead. */
    { label: '复制局域网地址', click: () => {
      const urls = gateway.state.host === '0.0.0.0' ? lanUrls(gateway.state.port) : []
      if (urls.length === 0) {
        dialog.showMessageBox({ type: 'info', message: '网关当前只监听本机', detail: '把「网关」页的监听地址改成 0.0.0.0 后，这里会给出手机 / 其他电脑可用的地址。', buttons: ['好'] })
        return
      }
      clipboard.writeText(urls.join('\n'))
      console.log('[xiom] copied ' + urls.length + ' LAN endpoint(s)')
    } },
    { label: '开机自启', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }) },
    { type: 'separator' },
    { label: '关闭窗口时缩到托盘', type: 'checkbox', checked: closeToTray,
      click: async (item) => {
        closeToTray = item.checked
        try { if (settingsRef) await settingsRef.update('xiom', { closeToTray: item.checked }) } catch (e) { console.warn('[xiom] closeToTray not saved', e?.message) }
      } },
    { type: 'separator' },
    { label: '退出 XIOM（关闭网关）', click: () => { quitting = true; app.quit() } },
  ]))
  tray.on('click', () => { if (win === null) createWindow(origin); else { win.show(); win.focus() } })
}

// Native chrome (context menus, tooltips, message boxes) follows this, so light system
// menus cannot appear over the dark surface.
nativeTheme.themeSource = 'dark'

app.setAppUserModelId('com.xiom.app')
/* Before anything else: from now on every console line also lands in today's log file, and a
   crash leaves a stack behind instead of a window that simply disappears. */
logging.install()
app.whenReady().then(() => { boot().catch((e) => { console.error('[xiom] boot failed', e); dialog.showErrorBox('XIOM 启动失败', String(e?.stack ?? e)) }) })
app.on('second-instance', () => { if (win !== null) { if (win.isMinimized()) win.restore(); win.show(); win.focus() } })
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0 && backend) createWindow('http://127.0.0.1:' + backend.webServer.port) })
app.on('before-quit', () => { quitting = true; saveWindowState(); try { snapshots?.create('quit') } catch {} ; try { catalog?.close() } catch {} })
