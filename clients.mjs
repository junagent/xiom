/* 主流客户端一键配置：把 XIOM 网关的地址与密钥写成客户端认识的环境变量或配置文件。
   纯 Node、无 Electron 依赖，可单测。两条规则：
     1. 写入前先按时间戳备份原文件（同秒重名自动加序号），备份失败就不写。
     2. 合并写入幂等：本工具管理的片段用标记块包住，重复执行只替换自己那一段；
        现有 JSON 解析不了就拒绝写入，绝不覆盖一份读不懂的配置。 */
import { existsSync, mkdirSync, readFileSync, copyFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

const BLOCK_START = '# >>> xiom gateway >>>'
const BLOCK_END = '# <<< xiom gateway <<<'
const BLOCK_RE = /# >>> xiom gateway >>>[\s\S]*?# <<< xiom gateway <<<\r?\n?/g

export function cleanCtx(ctx = {}) {
  const src = ctx !== null && typeof ctx === 'object' ? ctx : {}
  return {
    baseUrl: String(src.baseUrl ?? 'http://127.0.0.1:8326').replace(/\/+$/, ''),
    apiKey: String(src.apiKey ?? '').trim(),
    model: String(src.model ?? '').trim(),
  }
}

export const backupStamp = (when = new Date()) => {
  const d = when instanceof Date ? when : new Date(when)
  const p = (n) => String(n).padStart(2, '0')
  return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}

export function backupPathFor(file, when = new Date(), exists = existsSync) {
  const base = file + '.xiom-backup-' + backupStamp(when)
  let candidate = base
  let n = 1
  while (exists(candidate)) { candidate = base + '-' + String(n); n += 1 }
  return candidate
}

/* ---- 合并工具 ------------------------------------------------------------------------ */
function mergeJsonEnv(existingText, patch) {
  let doc = {}
  if (existingText !== null && existingText.trim() !== '') {
    try { doc = JSON.parse(existingText) } catch { return { error: '现有配置文件不是合法 JSON，未写入（原文件未改动）' } }
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return { error: '现有配置文件不是 JSON 对象，未写入（原文件未改动）' }
  const env = doc.env !== null && typeof doc.env === 'object' && !Array.isArray(doc.env) ? { ...doc.env } : {}
  for (const [k, v] of Object.entries(patch)) { if (v !== '') env[k] = v }
  doc.env = env
  return { text: JSON.stringify(doc, null, 2) + '\n' }
}

/* OpenCode：provider.xiom 指向本地网关，顶层 model 选中它；其余 provider、主题、MCP 等设置原样保留。
   只覆盖 xiom 这一个 provider 条目与顶层 model，不碰其他键。 */
function mergeOpencode(existingText, c) {
  let doc = {}
  if (existingText !== null && existingText.trim() !== '') {
    try { doc = JSON.parse(existingText) } catch { return { error: '现有配置文件不是合法 JSON，未写入（原文件未改动）' } }
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return { error: '现有配置文件不是 JSON 对象，未写入（原文件未改动）' }
  const modelKey = c.model === '' ? 'xiom/auto' : c.model
  const providers = doc.provider !== null && typeof doc.provider === 'object' && !Array.isArray(doc.provider) ? { ...doc.provider } : {}
  const prev = providers.xiom !== null && typeof providers.xiom === 'object' && !Array.isArray(providers.xiom) ? providers.xiom : {}
  const prevModels = prev.models !== null && typeof prev.models === 'object' && !Array.isArray(prev.models) ? prev.models : {}
  providers.xiom = {
    ...prev,
    npm: '@ai-sdk/openai-compatible',
    name: 'XIOM',
    options: { baseURL: c.baseUrl + '/v1', apiKey: c.apiKey },
    models: { ...prevModels, [modelKey]: { name: modelKey } },
  }
  doc.provider = providers
  doc.model = 'xiom/' + modelKey
  return { text: JSON.stringify(doc, null, 2) + '\n' }
}

const stripBlock = (text) => String(text ?? '').replace(BLOCK_RE, '')

function stripTomlConflicts(text) {
  const out = []
  let inTable = false
  let skipping = false
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.trim()
    if (t.startsWith('[')) {
      inTable = true
      skipping = /^\[\[?model_providers\.xiom\]\]?$/.test(t)
      if (!skipping) out.push(line)
      continue
    }
    if (skipping) continue
    if (!inTable && /^(model_provider|model)\s*=/.test(t)) continue
    out.push(line)
  }
  return out.join('\n').replace(/^\n+/, '')
}

function stripYamlConflicts(text, dropModel) {
  /* 只看顶格写的键：缩进在别的映射下面的 model: 是用户自己的子项，不能连带删掉。 */
  const re = dropModel ? /^(openai-api-base|openai-api-key|model)\s*:/ : /^(openai-api-base|openai-api-key)\s*:/
  return String(text ?? '').split(/\r?\n/).filter((line) => !re.test(line)).join('\n').replace(/^\n+/, '')
}

function block(lines) { return [BLOCK_START, ...lines, BLOCK_END].join('\n') + '\n' }

/* ---- 客户端清单 ---------------------------------------------------------------------- */
const DEFS = [
  { id: 'claude-code', name: 'Claude Code', kind: '编码代理', protocol: 'Anthropic Messages', format: 'json', writable: true,
    file: (home) => join(home, '.claude', 'settings.json') },
  { id: 'codex', name: 'Codex CLI', kind: '编码代理', protocol: 'OpenAI Responses', format: 'toml', writable: true,
    file: (home) => join(home, '.codex', 'config.toml') },
  { id: 'aider', name: 'Aider', kind: '编码代理', protocol: 'OpenAI Chat Completions', format: 'yaml', writable: true,
    file: (home) => join(home, '.aider.conf.yml') },
  { id: 'opencode', name: 'OpenCode', kind: '编码代理', protocol: 'OpenAI Compatible', format: 'json', writable: true,
    file: (home) => join(home, '.config', 'opencode', 'opencode.json') },
  { id: 'cline', name: 'Cline / Roo Code', kind: '编码代理（VS Code）', protocol: 'OpenAI Compatible', format: 'snippet', writable: false },
  { id: 'continue', name: 'Continue', kind: '编码代理（IDE）', protocol: 'OpenAI Compatible', format: 'snippet', writable: false },
  { id: 'cursor', name: 'Cursor', kind: '编码代理（IDE）', protocol: 'OpenAI Compatible', format: 'snippet', writable: false },
  { id: 'cherry-studio', name: 'Cherry Studio', kind: '对话客户端', protocol: 'OpenAI Compatible', format: 'snippet', writable: false },
  { id: 'open-webui', name: 'Open WebUI', kind: '对话客户端', protocol: 'OpenAI Compatible', format: 'snippet', writable: false },
]

export function listClients() {
  return DEFS.map((d) => ({ id: d.id, name: d.name, kind: d.kind, protocol: d.protocol, writable: d.writable === true }))
}

export function genericEnv(ctx) {
  const c = cleanCtx(ctx)
  return {
    OPENAI_BASE_URL: c.baseUrl + '/v1',
    OPENAI_API_KEY: c.apiKey,
    ANTHROPIC_BASE_URL: c.baseUrl,
    ANTHROPIC_AUTH_TOKEN: c.apiKey,
  }
}

function snippetFor(def, c) {
  const v1 = c.baseUrl + '/v1'
  const model = c.model || 'xiom/auto'
  switch (def.id) {
    case 'cline': return ['Cline / Roo Code：设置 → API Configuration', '  API Provider: OpenAI Compatible', '  Base URL: ' + v1, '  API Key: ' + c.apiKey, '  Model ID: ' + model].join('\n')
    case 'continue': return ['# ~/.continue/config.yaml 的 models 段加入：', 'models:', '  - name: XIOM', '    provider: openai', '    model: ' + model, '    apiBase: ' + v1, '    apiKey: ' + c.apiKey].join('\n')
    case 'cursor': return ['Cursor：Settings → Models', '  OpenAI API Key: ' + c.apiKey, '  Override OpenAI Base URL: ' + v1, '  Model: ' + model].join('\n')
    case 'cherry-studio': return ['Cherry Studio：设置 → 模型服务 → 添加提供商', '  类型: OpenAI', '  API 地址: ' + v1, '  API 密钥: ' + c.apiKey, '  模型: ' + model].join('\n')
    case 'open-webui': return ['Open WebUI 启动环境变量：', '  OPENAI_API_BASE_URL=' + v1, '  OPENAI_API_KEY=' + c.apiKey].join('\n')
    default: return ''
  }
}

/* 返回合并后的文本；无法安全合并时给 error 而不是硬写。 */
function render(def, c, existing) {
  const v1 = c.baseUrl + '/v1'
  if (def.id === 'claude-code') {
    return mergeJsonEnv(existing, { ANTHROPIC_BASE_URL: c.baseUrl, ANTHROPIC_AUTH_TOKEN: c.apiKey, ANTHROPIC_MODEL: c.model })
  }
  if (def.id === 'codex') {
    const body = ['model_provider = "xiom"']
    if (c.model !== '') body.push('model = ' + JSON.stringify(c.model))
    body.push('[model_providers.xiom]', 'name = "XIOM"', 'base_url = ' + JSON.stringify(v1), 'env_key = "XIOM_API_KEY"', 'wire_api = "responses"')
    const rest = stripTomlConflicts(stripBlock(existing ?? ''))
    return { text: block(body) + (rest.trim() === '' ? '' : '\n' + rest.replace(/\n*$/, '\n')) }
  }
  if (def.id === 'opencode') return mergeOpencode(existing, c)
  if (def.id === 'aider') {
    const body = ['openai-api-base: ' + v1, 'openai-api-key: ' + c.apiKey]
    if (c.model !== '') body.push('model: openai/' + c.model)
    const rest = stripYamlConflicts(stripBlock(existing ?? ''), c.model !== '')
    return { text: block(body) + (rest.trim() === '' ? '' : '\n' + rest.replace(/\n*$/, '\n')) }
  }
  return { error: '该客户端没有可写配置文件' }
}

const defOf = (id) => DEFS.find((d) => d.id === id)

export function clientPlan(id, ctx, options = {}) {
  const def = defOf(String(id ?? ''))
  if (def === undefined) return { ok: false, error: '未知客户端：' + String(id ?? '') }
  const home = String(options.home ?? homedir())
  const c = cleanCtx(ctx)
  const env = genericEnv(c)
  if (def.writable !== true) {
    return { ok: true, id: def.id, name: def.name, kind: def.kind, protocol: def.protocol, writable: false, file: null, env, content: snippetFor(def, c), note: '该客户端把配置存在自己的界面或应用数据库里，没有可安全改写的文件：按预览手动填写，或使用环境变量。' }
  }
  const file = def.file(home)
  let existing = null
  try { existing = existsSync(file) ? readFileSync(file, 'utf8') : null } catch (e) { return { ok: false, error: '读取现有配置失败：' + String(e?.message ?? e) } }
  const rendered = render(def, c, existing)
  if (rendered.error !== undefined) return { ok: false, error: rendered.error }
  return { ok: true, id: def.id, name: def.name, kind: def.kind, protocol: def.protocol, writable: true, file, exists: existing !== null, env, content: rendered.text, note: (existing === null ? '将新建配置文件。' : '将先按时间戳备份原文件，再合并写入。') + (def.id === 'codex' ? ' Codex 从环境变量 XIOM_API_KEY 读密钥，需把它设为网关密钥。' : '') }
}

export function applyClient(id, ctx, options = {}) {
  const def = defOf(String(id ?? ''))
  if (def === undefined) return { ok: false, error: '未知客户端：' + String(id ?? '') }
  if (def.writable !== true) return { ok: false, error: def.name + ' 没有可直接改写的配置文件，请按预览手动填写' }
  const c = cleanCtx(ctx)
  if (c.apiKey === '') return { ok: false, error: '网关密钥为空：先在「网关」页开启网关并生成密钥' }
  if (/[\r\n]/.test(c.apiKey)) return { ok: false, error: '网关密钥含换行，拒绝写入配置文件' }
  const home = String(options.home ?? homedir())
  const when = options.now instanceof Date ? options.now : new Date()
  const file = def.file(home)
  let existing = null
  try { existing = existsSync(file) ? readFileSync(file, 'utf8') : null } catch (e) { return { ok: false, error: '读取现有配置失败：' + String(e?.message ?? e) } }
  const rendered = render(def, c, existing)
  if (rendered.error !== undefined) return { ok: false, error: rendered.error }
  let backup = null
  try {
    mkdirSync(dirname(file), { recursive: true })
    if (existing !== null) { backup = backupPathFor(file, when); copyFileSync(file, backup) }
    /* 先写同目录临时文件再改名替换：写到一半断电或被杀进程时，原配置要么完整保留、要么已被备份，
       不会留下半截 JSON/TOML 让客户端起不来。 */
    const temp = file + '.xiom-tmp-' + process.pid
    try {
      writeFileSync(temp, rendered.text, 'utf8')
      renameSync(temp, file)
    } catch (inner) {
      try { rmSync(temp, { force: true }) } catch { /* 临时文件清不掉不影响原文件 */ }
      throw inner
    }
  } catch (e) { return { ok: false, error: '写入失败：' + String(e?.message ?? e) + (backup === null ? '' : '（原文件已备份到 ' + backup + '）') } }
  return { ok: true, id: def.id, name: def.name, file, backup, bytes: Buffer.byteLength(rendered.text, 'utf8') }
}
