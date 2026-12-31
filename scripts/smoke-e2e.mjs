#!/usr/bin/env node
/**
 * XIOM 最小沙箱端到端冒烟（不联网、不碰真实账号池）。
 *
 * 默认启动 release/win-unpacked/XIOM.exe（已打包的 v1.5.0 产物），把 USERPROFILE、APPDATA、
 * LOCALAPPDATA、DSH_HOME 与 PORTABLE_EXECUTABLE_DIR 全部指向临时目录，验证：
 *   - 打包资源里的 THIRD-PARTY-NOTICES.txt 与仓库根文件一致且版本正确
 *   - UI 8325、网关 8326 /health、relay 8331 就绪，日志无 uncaughtException/unhandledRejection
 *   - /xiom/clients 返回 9 个客户端；Continue 的 JSON 合并、YAML 新建、重复写入幂等与一键还原
 *   - 触发一次 xiom/auto 虚拟模型请求后，/health 与 /xiom/selfcheck 的 routingStats 同步增加
 *   - 退出后 8325/8326/8331 释放、无残留 XIOM.exe、临时沙箱删除
 *
 * 用法：node scripts/smoke-e2e.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import net from 'node:net'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const APP_EXE = join(ROOT, 'release', 'win-unpacked', 'XIOM.exe')
const UI_PORT = 8325
const GATEWAY_PORT = 8326
const RELAY_PORT = 8331
const UI = 'http://127.0.0.1:' + UI_PORT
const GATEWAY = 'http://127.0.0.1:' + GATEWAY_PORT
const PORTS = [UI_PORT, GATEWAY_PORT, RELAY_PORT]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const say = (text) => process.stdout.write(text + '\n')

if (process.platform !== 'win32') {
  console.error('[smoke] 此脚本验证 Windows 打包产物（release/win-unpacked/XIOM.exe），当前平台：' + process.platform)
  process.exit(2)
}

// release-gate.mjs 的纯函数可直接复用；它只读文件，导入时不会执行 CLI。
const { parseNotices } = await import(pathToFileURL(join(ROOT, 'scripts', 'release-gate.mjs')).href)

const results = []
function pass(name, detail) { results.push(name); say('[smoke] PASS ' + name + ' — ' + detail) }
const must = (ok, msg) => assert.ok(ok, msg)
const samePath = (a, b) => resolve(String(a)).toLowerCase() === resolve(String(b)).toLowerCase()

function isPortOpen(port) {
  return new Promise((done) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const finish = (value) => { socket.destroy(); done(value) }
    socket.setTimeout(600, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function waitFor(fn, timeoutMs, label) {
  const until = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < until) {
    try { const value = await fn(); if (value) return value } catch (error) { lastError = error }
    await sleep(250)
  }
  throw new Error('等待超时：' + label + (lastError ? '（' + lastError.message + '）' : ''))
}

function imagePids(image) {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq ' + image, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
    const re = new RegExp('"' + image.replace(/\./gu, '\\.') + '","(\\d+)"', 'giu')
    return [...out.matchAll(re)].map((m) => Number(m[1]))
  } catch { return [] }
}

async function fetchJson(url, { method = 'GET', headers = {}, body, timeoutMs = 20000 } = {}) {
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text()
  let data = null
  try { data = text === '' ? null : JSON.parse(text) } catch { data = null }
  return { status: res.status, data, text }
}

function assertStatsShape(stats, label) {
  must(stats !== null && typeof stats === 'object', label + ' 缺失 routingStats')
  must(Number.isFinite(stats.total) && stats.total >= 0, label + '.total 非数字')
  for (const key of ['aliases', 'skipReasons', 'topModels', 'topChannels', 'recent']) must(Array.isArray(stats[key]), label + '.' + key + ' 不是数组')
  must(stats.utilization !== null && typeof stats.utilization === 'object', label + '.utilization 缺失')
  for (const key of ['free', 'subscription', 'freeOrSubscription', 'paid']) must(Number.isFinite(stats.utilization[key]), label + '.utilization.' + key + ' 非数字')
}

async function cleanupSandbox(child, root, beforePids, exitState) {
  const errors = []
  if (child !== null && exitState.exited === false) {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch { /* 已经退出也无妨 */ }
    await Promise.race([new Promise((done) => child.once('exit', done)), sleep(8000)])
    exitState.exited = true
  }
  for (let i = 0; i < 40; i += 1) {
    const open = await Promise.all(PORTS.map(isPortOpen))
    if (!open.some(Boolean)) break
    await sleep(250)
  }
  const stillOpen = []
  for (const port of PORTS) if (await isPortOpen(port)) stillOpen.push(port)
  if (stillOpen.length > 0) errors.push('端口未释放：' + stillOpen.join(', '))
  const afterPids = imagePids('XIOM.exe')
  const residual = afterPids.filter((pid) => !beforePids.includes(pid))
  if (residual.length > 0) errors.push('残留 XIOM.exe PID：' + residual.join(', '))
  let removed = false
  for (let i = 0; i < 12; i += 1) {
    try { rmSync(root, { recursive: true, force: true }); removed = !existsSync(root) } catch { removed = false }
    if (removed) break
    await sleep(300)
  }
  if (!removed) errors.push('临时沙箱未能删除：' + root)
  return { errors, portsOpen: stillOpen, residual, removed }
}

async function main() {
  must(existsSync(APP_EXE), '找不到打包产物：' + APP_EXE + '（先运行 npm run dist）')
  const noticesPath = join(ROOT, 'release', 'win-unpacked', 'resources', 'THIRD-PARTY-NOTICES.txt')
  must(existsSync(noticesPath), '找不到包内许可声明：' + noticesPath)
  const packagedBuf = readFileSync(noticesPath)
  const repoBuf = readFileSync(join(ROOT, 'THIRD-PARTY-NOTICES.txt'))
  must(packagedBuf.equals(repoBuf), '包内 THIRD-PARTY-NOTICES.txt 与仓库根文件不一致')
  const notices = parseNotices(packagedBuf.toString('utf8'))
  must(notices.version === pkg.version, '包内许可声明版本=' + notices.version + '，期望 ' + pkg.version)
  must(Number.isInteger(notices.count) && notices.count > 0, '包内许可声明组件数非法：' + notices.count)
  pass('packaged-artifact', 'XIOM.exe v' + pkg.version + ' + THIRD-PARTY-NOTICES.txt ' + notices.count + ' components（与仓库逐字节一致）')

  for (const port of PORTS) must(!(await isPortOpen(port)), '端口 ' + port + ' 已被占用；沙箱冒烟需要 ' + PORTS.join('/') + ' 空闲')
  const beforePids = imagePids('XIOM.exe')
  const root = mkdtempSync(join(tmpdir(), 'xiom-e2e-'))
  const home = join(root, 'home')
  const portable = join(root, 'portable')
  const appdata = join(root, 'appdata')
  const localappdata = join(root, 'localappdata')
  for (const dir of [home, appdata, localappdata, join(home, '.dsh'), join(home, 'Desktop'), join(portable, 'XIOM-data', 'xiom', 'pool')]) mkdirSync(dir, { recursive: true })
  // 预置迁移完成标记：跳过把真实用户账号池复制进沙箱。
  writeFileSync(join(portable, 'XIOM-data', 'xiom', 'pool', 'migrated.json'), JSON.stringify({ migrated: true, at: Date.now() }))
  const env = { ...process.env }
  Object.assign(env, {
    USERPROFILE: home, HOME: home, APPDATA: appdata, LOCALAPPDATA: localappdata,
    DSH_HOME: join(home, '.dsh'), PORTABLE_EXECUTABLE_DIR: portable,
    XIOM_GATEWAY_PORT: String(GATEWAY_PORT), XIOM_UI_PORT: String(UI_PORT), XIOM_RELAY_PORT: String(RELAY_PORT),
  })
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  let out = ''
  let err = ''
  let child = null
  const exitState = { exited: false, code: null, signal: null, error: null }
  let cleanup = null
  let failure = null
  try {
    child = spawn(APP_EXE, [], { cwd: dirname(APP_EXE), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    child.once('error', (error) => { exitState.error = error; exitState.exited = true })
    child.once('exit', (code, signal) => { exitState.exited = true; exitState.code = code; exitState.signal = signal })
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8') })

    const ui = await waitFor(async () => {
      if (exitState.error) throw exitState.error
      const res = await fetch(UI + '/', { signal: AbortSignal.timeout(1500) })
      if (!res.ok) return null
      const html = await res.text()
      const m = /name="xiom-ui-token"\s+content="([^"]+)"/u.exec(html)
      return m ? { token: m[1] } : null
    }, 60000, 'UI ' + UI_PORT + ' 与 UI token')
    const uiHeaders = { 'x-xiom-ui': ui.token }
    const health = await waitFor(async () => {
      if (exitState.error) throw exitState.error
      const res = await fetch(GATEWAY + '/health', { signal: AbortSignal.timeout(1500) })
      if (!res.ok) return null
      const body = await res.json()
      return body && body.ok === true ? body : null
    }, 60000, '网关 ' + GATEWAY_PORT + ' /health')
    assertStatsShape(health.routingStats, '/health')
    must(typeof health.timeouts?.firstByteMs === 'number' && typeof health.timeouts?.streamIdleMs === 'number', '/health.timeouts 缺失')
    await waitFor(() => isPortOpen(RELAY_PORT), 30000, 'relay ' + RELAY_PORT + ' 监听')
    pass('boot', 'UI ' + UI_PORT + ' HTML+token；gateway ' + GATEWAY_PORT + ' /health ok；relay ' + RELAY_PORT + ' listening')

    const gw = await fetchJson(UI + '/xiom/gateway', { headers: uiHeaders })
    must(gw.status === 200 && gw.data?.enabled === true && gw.data?.keyRevealed === true, '/xiom/gateway 未启用或未返回明文密钥：HTTP ' + gw.status)
    must(gw.data.port === GATEWAY_PORT, '网关端口=' + gw.data.port + '，期望 ' + GATEWAY_PORT)
    must(typeof gw.data.key === 'string' && gw.data.key.length >= 8, '网关密钥长度异常')
    const apiKey = gw.data.key

    const listed = await fetchJson(UI + '/xiom/clients', { headers: uiHeaders })
    must(listed.status === 200 && listed.data?.ok === true && Array.isArray(listed.data.clients), '/xiom/clients 失败：HTTP ' + listed.status)
    const clients = listed.data.clients
    const expectedIds = ['claude-code', 'codex', 'aider', 'opencode', 'continue', 'cline', 'cursor', 'cherry-studio', 'open-webui'].sort()
    assert.deepEqual(clients.map((c) => c.id).sort(), expectedIds)
    must(clients.every((c) => c.ok === true), '存在 ok!==true 的客户端模板')
    const cline = clients.find((c) => c.id === 'cline')
    must(cline.writable === false && typeof cline.detected === 'boolean', 'cline 应为只读模板且带 detected 布尔值')
    const continuePlan = clients.find((c) => c.id === 'continue')
    must(continuePlan.writable === true && samePath(continuePlan.file, join(home, '.continue', 'config.yaml')), 'Continue 空环境应指向 config.yaml：' + continuePlan.file)
    pass('clients', '/xiom/clients 返回 9 项；continue 沙箱目标 ' + continuePlan.file + '；cline.detected=' + cline.detected)

    // ---- Continue 既有 config.json：合并、备份、幂等、还原
    const contDir = join(home, '.continue')
    mkdirSync(contDir, { recursive: true })
    const jsonPath = join(contDir, 'config.json')
    const originalJson = JSON.stringify({
      models: [{ title: 'Keep me', provider: 'openai', model: 'keep', apiBase: 'http://127.0.0.1:9/v1', apiKey: 'sk-keep' }],
      tabAutocompleteModel: { title: 'Keep Tab' },
    }, null, 2) + '\n'
    writeFileSync(jsonPath, originalJson)
    const jsonPreview = await fetchJson(UI + '/xiom/clients', { headers: uiHeaders })
    const jsonPlan = jsonPreview.data?.clients?.find((c) => c.id === 'continue')
    must(jsonPlan?.ok === true && samePath(jsonPlan.file, jsonPath), 'Continue 已有 config.json 时预览目标应为 config.json：' + jsonPlan?.file)
    must(typeof jsonPlan.content === 'string' && jsonPlan.content.includes('"title": "XIOM"'), 'Continue JSON 预览未包含 XIOM 条目')
    const applyJson = await fetchJson(UI + '/xiom/clients/apply', { method: 'POST', headers: { ...uiHeaders, 'content-type': 'application/json' }, body: { id: 'continue' } })
    must(applyJson.status === 200 && applyJson.data?.ok === true, 'Continue JSON 写入失败：' + applyJson.text.slice(0, 300))
    must(applyJson.data.unchanged === false && typeof applyJson.data.backup === 'string' && existsSync(applyJson.data.backup), '首次写入应新建时间戳备份')
    must(readFileSync(applyJson.data.backup, 'utf8') === originalJson, '备份字节与原文件不一致')
    const mergedJson = JSON.parse(readFileSync(jsonPath, 'utf8'))
    must(Array.isArray(mergedJson.models) && mergedJson.models.length === 2, '合并后 models 应包含原有条目与 XIOM 条目')
    must(mergedJson.models.some((m) => m.title === 'Keep me' && m.model === 'keep'), '原有模型被改坏')
    const xiomEntry = mergedJson.models.find((m) => m.title === 'XIOM')
    must(xiomEntry && xiomEntry.model === 'xiom/auto' && xiomEntry.apiBase === GATEWAY + '/v1' && xiomEntry.apiKey === apiKey && xiomEntry.xiomGateway === true, 'XIOM 合并条目字段不正确')
    must(mergedJson.tabAutocompleteModel?.title === 'Keep Tab', 'tabAutocompleteModel 被改坏')
    pass('continue-json-apply', '原 JSON 合并写入，保留 Keep me / Keep Tab，时间戳备份字节一致')

    const applyJson2 = await fetchJson(UI + '/xiom/clients/apply', { method: 'POST', headers: { ...uiHeaders, 'content-type': 'application/json' }, body: { id: 'continue' } })
    must(applyJson2.status === 200 && applyJson2.data?.ok === true && applyJson2.data.unchanged === true && applyJson2.data.backup === null, '重复写入应为 unchanged:true 且 backup:null：' + applyJson2.text.slice(0, 300))
    const jsonBackups = readdirSync(contDir).filter((n) => n.startsWith('config.json.xiom-backup-'))
    must(jsonBackups.length === 1, '重复写入不应新增备份，当前备份数=' + jsonBackups.length)
    pass('continue-json-idempotent', '重复写入 unchanged:true，backup:null，备份仍为 1 份')

    const revertJson = await fetchJson(UI + '/xiom/clients/revert', { method: 'POST', headers: { ...uiHeaders, 'content-type': 'application/json' }, body: { id: 'continue' } })
    must(revertJson.status === 200 && revertJson.data?.ok === true && revertJson.data.mode === 'backup', 'Continue JSON 还原失败：' + revertJson.text.slice(0, 300))
    must(samePath(revertJson.data.restoredFrom, applyJson.data.backup), '还原来源不是最新干净备份：' + revertJson.data.restoredFrom)
    must(readFileSync(jsonPath, 'utf8') === originalJson, '还原后字节与原文件不一致')
    pass('continue-json-revert', 'POST /xiom/clients/revert 恢复时间戳备份，字节一致')

    // ---- Continue 全新 config.yaml：新建、幂等、无备份时删除空文件
    for (const name of readdirSync(contDir)) if (name.startsWith('config.json')) rmSync(join(contDir, name))
    const applyYaml = await fetchJson(UI + '/xiom/clients/apply', { method: 'POST', headers: { ...uiHeaders, 'content-type': 'application/json' }, body: { id: 'continue' } })
    must(applyYaml.status === 200 && applyYaml.data?.ok === true, 'Continue YAML 写入失败：' + applyYaml.text.slice(0, 300))
    const yamlPath = join(contDir, 'config.yaml')
    must(samePath(applyYaml.data.file, yamlPath) && existsSync(yamlPath), 'Continue 应新建 config.yaml：' + applyYaml.data.file)
    must(applyYaml.data.backup === null && applyYaml.data.unchanged === false, '新建文件不应有备份，且 unchanged 应为 false')
    const yamlText = readFileSync(yamlPath, 'utf8')
    must(yamlText.includes('models:') && yamlText.includes('- name: XIOM') && yamlText.includes('model: "xiom/auto"') && yamlText.includes('apiBase: "' + GATEWAY + '/v1"') && yamlText.includes('apiKey: "' + apiKey + '"'), 'Continue YAML 内容缺少预期字段')
    pass('continue-yaml-apply', '新建 config.yaml 含 models 块列表与 XIOM 条目（gateway ' + GATEWAY + '/v1, model xiom/auto）')

    const applyYaml2 = await fetchJson(UI + '/xiom/clients/apply', { method: 'POST', headers: { ...uiHeaders, 'content-type': 'application/json' }, body: { id: 'continue' } })
    must(applyYaml2.status === 200 && applyYaml2.data?.ok === true && applyYaml2.data.unchanged === true && applyYaml2.data.backup === null, 'YAML 重复写入应为 unchanged:true 且 backup:null')
    const revertYaml = await fetchJson(UI + '/xiom/clients/revert', { method: 'POST', headers: { ...uiHeaders, 'content-type': 'application/json' }, body: { id: 'continue' } })
    must(revertYaml.status === 200 && revertYaml.data?.ok === true && revertYaml.data.mode === 'removed', '新建的 Continue YAML 还原应删除文件：' + revertYaml.text.slice(0, 300))
    must(!existsSync(yamlPath), '还原后 config.yaml 仍存在')
    pass('continue-yaml-revert', '重复写入 unchanged:true；revert 返回 mode:removed 且文件已删除')

    // ---- 虚拟模型请求 → /health 与 /xiom/selfcheck 的路由统计同步
    const beforeTotal = health.routingStats.total
    const chat = await fetch(GATEWAY + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model: 'xiom/auto', messages: [{ role: 'user', content: 'ping' }] }),
      signal: AbortSignal.timeout(30000),
    })
    const chatText = await chat.text()
    let chatBody = null
    try { chatBody = JSON.parse(chatText) } catch { chatBody = null }
    // 空账号池里可能已发现内置渠道但没有一个通过自动路由护栏（如 risk_tag），错误码随护栏原因变化，只要求 503 + 结构化错误码。
    must(chat.status === 503 && typeof chatBody?.error?.code === 'string' && chatBody.error.code.length > 0, '空账号池下 xiom/auto 应返回 503 与结构化 error.code，实际 HTTP ' + chat.status + ' ' + chatText.slice(0, 200))
    pass('virtual-request', 'POST /v1/chat/completions model=xiom/auto 返回 HTTP 503 error.code=' + chatBody.error.code)

    const healthAfter = await waitFor(async () => {
      const res = await fetch(GATEWAY + '/health', { signal: AbortSignal.timeout(3000) })
      if (!res.ok) return null
      const body = await res.json()
      const stats = body?.routingStats
      if (!stats || stats.total !== beforeTotal + 1) return null
      if (stats.recent?.[0]?.alias !== 'xiom/auto') return null
      return body
    }, 10000, '/health routingStats 增加 1 且 recent[0].alias=xiom/auto')
    assertStatsShape(healthAfter.routingStats, '/health(after)')
    const afterAlias = healthAfter.routingStats.aliases.find((a) => a.alias === 'xiom/auto')
    must(afterAlias && afterAlias.requests === 1, 'routingStats.aliases 中 xiom/auto 请求数应为 1')
    must(afterAlias.costBasis?.none === 1 || afterAlias.costBasis?.unknown === 1, '未产生费用时成本口径应为 none/unknown')
    pass('health-routing-stats', '/health routingStats total ' + beforeTotal + '→' + healthAfter.routingStats.total + '，recent[0].alias=xiom/auto，aliases[xiom/auto].requests=1')

    const selfcheck = await fetchJson(UI + '/xiom/selfcheck', { headers: uiHeaders, timeoutMs: 60000 })
    must(selfcheck.status === 200 && Array.isArray(selfcheck.data?.checks), '/xiom/selfcheck 失败：HTTP ' + selfcheck.status + ' ' + selfcheck.text.slice(0, 200))
    assertStatsShape(selfcheck.data.routingStats, '/xiom/selfcheck')
    must(selfcheck.data.routingStats.total === healthAfter.routingStats.total, '/xiom/selfcheck 与 /health 的总数不同步：' + selfcheck.data.routingStats.total + ' vs ' + healthAfter.routingStats.total)
    must(selfcheck.data.routingStats.recent?.[0]?.alias === 'xiom/auto', '/xiom/selfcheck recent[0] 不是刚触发的 xiom/auto')
    must(JSON.stringify(selfcheck.data.routingStats.recent?.[0]) === JSON.stringify(healthAfter.routingStats.recent?.[0]), '/health 与 /xiom/selfcheck 的最近决策记录不同步')
    pass('selfcheck-routing-stats', '/xiom/selfcheck routingStats.total=' + selfcheck.data.routingStats.total + ' 与 /health 同步，recent[0] 记录一致')

    must(!/uncaughtException|unhandledRejection|UnhandledPromiseRejection/iu.test(out + err), '主进程日志出现未捕获异常')
    pass('no-uncaught', 'stdout/stderr 未见 uncaughtException / unhandledRejection')
  } catch (error) {
    failure = error
  } finally {
    cleanup = await cleanupSandbox(child, root, beforePids, exitState)
  }
  const tail = (out + '\n' + err).trim().split(/\r?\n/u).slice(-30).join('\n')
  if (tail !== '') say('[smoke] --- packaged app log (tail) ---\n' + tail)
  if (failure !== null) {
    if (cleanup.errors.length > 0) say('[smoke] cleanup errors: ' + cleanup.errors.join('；'))
    throw failure
  }
  must(cleanup.errors.length === 0, '退出清理失败：' + cleanup.errors.join('；'))
  pass('cleanup', '8325/8326/8331 全部释放，无残留 XIOM.exe，临时沙箱已删除')
  say('[smoke] ALL PASS (' + results.length + ' checks)')
}

main().then(() => { process.exitCode = 0 }, (error) => {
  process.stderr.write('[smoke] FAIL: ' + (error?.stack ?? error?.message ?? String(error)) + '\n')
  process.exitCode = 1
})
