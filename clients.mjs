/* 主流客户端一键配置：把 XIOM 网关的地址与密钥写成客户端认识的环境变量或配置文件。
   纯 Node、无 Electron 依赖，可单测。三条规则：
     1. 写入前先按时间戳备份原文件（同秒重名自动加序号），备份失败就不写。
     2. 合并写入幂等：本工具管理的片段用标记块包住，重复执行只替换自己那一段；
        JSON 客户端用 xiomGateway:true 标记自己的模型条目；现有文件解析不了就拒绝写入。
     3. 还原只做两件事：恢复最近一次时间戳备份，或移除本工具写入的标记块/字段。 */
import { existsSync, mkdirSync, readFileSync, copyFileSync, writeFileSync, renameSync, rmSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { homedir } from 'node:os'

const BLOCK_START = '# >>> xiom gateway >>>'
const BLOCK_END = '# <<< xiom gateway <<<'
const BLOCK_RE = /^[ \t]*# >>> xiom gateway >>>[^\n]*\n[\s\S]*?^[ \t]*# <<< xiom gateway <<<[^\n]*(?:\n|$)/gm
const JSON_ERROR = '现有配置文件不是合法 JSON，未写入（原文件未改动）'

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

function backupsOf(file) {
  const dir = dirname(file)
  if (!existsSync(dir)) return []
  const prefix = basename(file) + '.xiom-backup-'
  return readdirSync(dir)
    .filter((name) => name.startsWith(prefix))
    .map((name) => {
      const path = join(dir, name)
      let mtime = 0
      try { mtime = statSync(path).mtimeMs } catch { /* vanished between listing and stat */ }
      return { path, name, mtime }
    })
    .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name))
    .map((entry) => entry.path)
}

/* 先写同目录临时文件再改名替换：写到一半断电或被杀进程时，原配置要么完整保留、要么已被备份，
   不会留下半截 JSON/TOML/YAML 让客户端起不来。 */
function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = file + '.xiom-tmp-' + process.pid
  try {
    writeFileSync(temp, text, 'utf8')
    renameSync(temp, file)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* 临时文件清不掉不影响原文件 */ }
    throw error
  }
}

/* ---- 合并工具 ------------------------------------------------------------------------ */
function parseJsonObject(existingText) {
  let doc = {}
  if (existingText !== null && existingText.trim() !== '') {
    try { doc = JSON.parse(existingText) } catch { return { error: JSON_ERROR } }
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return { error: '现有配置文件不是 JSON 对象，未写入（原文件未改动）' }
  return { doc }
}

function mergeJsonEnv(existingText, patch) {
  const parsed = parseJsonObject(existingText)
  if (parsed.error !== undefined) return parsed
  const doc = parsed.doc
  const env = doc.env !== null && typeof doc.env === 'object' && !Array.isArray(doc.env) ? { ...doc.env } : {}
  for (const [k, v] of Object.entries(patch)) { if (v !== '') env[k] = v }
  doc.env = env
  return { text: JSON.stringify(doc, null, 2) + '\n' }
}

/* OpenCode：provider.xiom 指向本地网关，顶层 model 选中它；其余 provider、主题、MCP 等设置原样保留。
   只覆盖 xiom 这一个 provider 条目与顶层 model，不碰其他键。 */
function mergeOpencode(existingText, c) {
  const parsed = parseJsonObject(existingText)
  if (parsed.error !== undefined) return parsed
  const doc = parsed.doc
  /* OpenCode addresses a model as <provider>/<model key>; the key itself must not repeat the provider. */
  const modelKey = c.model === '' ? 'auto' : c.model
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

/* Continue 的 JSON 配置（旧版 ~/.continue/config.json）：models 是数组，用 xiomGateway:true 认自己的条目。 */
function mergeContinueJson(existingText, c) {
  const parsed = parseJsonObject(existingText)
  if (parsed.error !== undefined) return parsed
  const doc = parsed.doc
  if (doc.models !== undefined && !Array.isArray(doc.models)) return { error: '现有 config.json 的 models 不是数组，未写入（原文件未改动）' }
  const model = c.model === '' ? 'xiom/auto' : c.model
  const models = (Array.isArray(doc.models) ? doc.models : []).filter((entry) => !(entry !== null && typeof entry === 'object' && entry.xiomGateway === true))
  models.push({ title: 'XIOM', provider: 'openai', model, apiBase: c.baseUrl + '/v1', apiKey: c.apiKey, xiomGateway: true })
  doc.models = models
  return { text: JSON.stringify(doc, null, 2) + '\n' }
}

/* Continue 的 YAML 配置（新版 ~/.continue/config.yaml）：models 必须是块列表。
   把带标记的列表项插进现有 models 段；行内数组（models: [ ... ]）无法安全改写，交回预览让用户手动合并。 */
function continueYamlItem(c, indent) {
  const model = c.model === '' ? 'xiom/auto' : c.model
  return [
    indent + BLOCK_START,
    indent + '- name: XIOM',
    indent + '  provider: openai',
    indent + '  model: ' + JSON.stringify(model),
    indent + '  apiBase: ' + JSON.stringify(c.baseUrl + '/v1'),
    indent + '  apiKey: ' + JSON.stringify(c.apiKey),
    indent + BLOCK_END,
  ]
}

function mergeContinueYaml(existingText, c) {
  const base = stripBlock(existingText ?? '').replace(/\r\n/g, '\n')
  const lines = base.split('\n')
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  const at = lines.findIndex((line) => /^models\s*:/.test(line))
  let out
  if (at === -1) {
    out = [...lines, ...(lines.length > 0 ? [''] : []), 'models:', ...continueYamlItem(c, '  ')]
  } else {
    const inline = (/^models\s*:\s*(.*)$/.exec(lines[at])?.[1] ?? '').replace(/#.*$/, '').trim()
    if (inline !== '' && inline !== '[]') {
      return { error: '现有 config.yaml 的 models 是行内数组，无法安全合并；请按预览手动添加（原文件未改动）' }
    }
    if (inline === '[]') {
      out = [...lines.slice(0, at), 'models:', ...continueYamlItem(c, '  '), ...lines.slice(at + 1)]
    } else {
      let end = at + 1
      while (end < lines.length) {
        const line = lines[end]
        if (line.trim() === '' || /^\s/.test(line) || /^-(\s|$)/.test(line) || /^#/.test(line)) { end += 1; continue }
        break
      }
      out = [...lines.slice(0, end), ...continueYamlItem(c, '  '), ...lines.slice(end)]
    }
  }
  return { text: out.join('\n').replace(/\n*$/, '\n') }
}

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
  { id: 'continue', name: 'Continue', kind: '编码代理（IDE）', protocol: 'OpenAI Compatible', format: 'json/yaml', writable: true,
    file: (home) => {
      const dir = join(home, '.continue')
      const yaml = join(dir, 'config.yaml')
      const json = join(dir, 'config.json')
      if (existsSync(yaml)) return yaml
      if (existsSync(json)) return json
      return yaml
    } },
  { id: 'cline', name: 'Cline / Roo Code', kind: '编码代理（VS Code）', protocol: 'OpenAI Compatible', format: 'snippet', writable: false },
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

/* Cline / Roo Code 的配置存在 VS Code 扩展的全局状态数据库里（state.vscdb），没有可安全改写的文本文件。
   这里只检测扩展目录，用来把提示说准：装过就告诉用户去哪里点，没装也不假装能写。 */
function detectCline(home) {
  const roots = [
    join(home, '.vscode', 'extensions'),
    join(home, '.vscode-insiders', 'extensions'),
    join(home, '.cursor', 'extensions'),
    join(home, '.windsurf', 'extensions'),
  ]
  const prefixes = ['saoudrizwan.claude-dev-', 'rooveterinaryinc.roo-cline-', 'rooveterinaryinc.roo-code-']
  for (const root of roots) {
    if (!existsSync(root)) continue
    try {
      if (readdirSync(root).some((name) => prefixes.some((prefix) => name.startsWith(prefix)))) return true
    } catch { /* unreadable extensions dir is just "not detected" */ }
  }
  return false
}

function snippetFor(def, c) {
  const v1 = c.baseUrl + '/v1'
  const model = c.model || 'xiom/auto'
  switch (def.id) {
    case 'cline': return ['Cline / Roo Code：设置 → API Configuration', '  API Provider: OpenAI Compatible', '  Base URL: ' + v1, '  API Key: ' + c.apiKey, '  Model ID: ' + model].join('\n')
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

/* 文件里是否已经有本工具写入的配置。重复写入时不再拿「已含 XIOM 配置的文件」当备份，
   否则最新一份备份也带着 XIOM 标记，一键还原会把刚写入的配置原样恢复回来。 */
function managedByUs(def, text) {
  if (text === null) return false
  if (def.id === 'claude-code' || def.id === 'opencode') {
    let doc
    try { doc = JSON.parse(text) } catch { return false }
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return false
    if (def.id === 'claude-code') {
      const env = doc.env
      return env !== null && typeof env === 'object' && typeof env.ANTHROPIC_AUTH_TOKEN === 'string' && typeof env.ANTHROPIC_BASE_URL === 'string'
    }
    const xiom = doc.provider?.xiom
    return xiom !== null && typeof xiom === 'object' && xiom.npm === '@ai-sdk/openai-compatible' && xiom.name === 'XIOM'
      && typeof doc.model === 'string' && doc.model.startsWith('xiom/')
  }
  if (def.id === 'continue' && text.trimStart().startsWith('{')) {
    try {
      const doc = JSON.parse(text)
      return Array.isArray(doc?.models) && doc.models.some((entry) => entry !== null && typeof entry === 'object' && entry.xiomGateway === true)
    } catch { return false }
  }
  return String(text).includes(BLOCK_START)
}

export function clientPlan(id, ctx, options = {}) {
  const def = defOf(String(id ?? ''))
  if (def === undefined) return { ok: false, error: '未知客户端：' + String(id ?? '') }
  const home = String(options.home ?? homedir())
  const c = cleanCtx(ctx)
  const env = genericEnv(c)
  if (def.writable !== true) {
    const detected = def.id === 'cline' ? detectCline(home) : null
    const baseNote = def.id === 'cline'
      ? (detected === true
        ? '检测到本机已安装 Cline / Roo Code 扩展；它的配置存在 VS Code 的扩展状态数据库里，没有可安全改写的文本文件：按预览手动填写，或使用环境变量。'
        : '未检测到 Cline / Roo Code 的 VS Code 扩展目录；如果装在别的编辑器里，按预览手动填写，或使用环境变量。')
      : '该客户端把配置存在自己的界面或应用数据库里，没有可安全改写的文件：按预览手动填写，或使用环境变量。'
    return { ok: true, id: def.id, name: def.name, kind: def.kind, protocol: def.protocol, writable: false, file: null, env, content: snippetFor(def, c), detected, note: baseNote }
  }
  const file = def.file(home)
  let existing = null
  try { existing = existsSync(file) ? readFileSync(file, 'utf8') : null } catch (e) { return { ok: false, error: '读取现有配置失败：' + String(e?.message ?? e) } }
  /* Continue 的格式由目标文件决定：config.json 走 JSON 合并，config.yaml 走 YAML 块列表。 */
  let rendered
  if (def.id === 'continue') rendered = /config\.json$/i.test(file) ? mergeContinueJson(existing, c) : mergeContinueYaml(existing, c)
  else rendered = render(def, c, existing)
  if (rendered.error !== undefined) return { ok: false, error: rendered.error }
  return { ok: true, id: def.id, name: def.name, kind: def.kind, protocol: def.protocol, writable: true, file, exists: existing !== null, env, content: rendered.text,
    note: (existing === null ? '将新建配置文件。' : '将先按时间戳备份原文件，再合并写入。') + (def.id === 'codex' ? ' Codex 从环境变量 XIOM_API_KEY 读密钥，需把它设为网关密钥。' : '') }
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
  let rendered
  if (def.id === 'continue') rendered = /config\.json$/i.test(file) ? mergeContinueJson(existing, c) : mergeContinueYaml(existing, c)
  else rendered = render(def, c, existing)
  if (rendered.error !== undefined) return { ok: false, error: rendered.error }
  let backup = null
  const managed = existing !== null && managedByUs(def, existing)
  const unchanged = managed && existing === rendered.text
  try {
    mkdirSync(dirname(file), { recursive: true })
    /* 只有「首次接管」才备份：这份备份是用户原文件，也是还原时的目标。 */
    if (existing !== null && !managed) { backup = backupPathFor(file, when); copyFileSync(file, backup) }
    if (!unchanged) writeAtomic(file, rendered.text)
  } catch (e) { return { ok: false, error: '写入失败：' + String(e?.message ?? e) + (backup === null ? '' : '（原文件已备份到 ' + backup + '）') } }
  return { ok: true, id: def.id, name: def.name, file, backup, unchanged, bytes: Buffer.byteLength(rendered.text, 'utf8') }
}

/* 去掉本工具写入的字段（没有备份可用时）。返回 null 表示文件里找不到 XIOM 写入的痕迹。 */
function stripManaged(def, text) {
  if (def.id === 'claude-code') {
    const parsed = parseJsonObject(text)
    if (parsed.error !== undefined) return { error: parsed.error }
    const doc = parsed.doc
    if (doc.env === null || typeof doc.env !== 'object' || Array.isArray(doc.env)) return null
    const env = { ...doc.env }
    let touched = false
    for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL']) {
      if (Object.prototype.hasOwnProperty.call(env, key)) { delete env[key]; touched = true }
    }
    if (!touched) return null
    if (Object.keys(env).length === 0) delete doc.env
    else doc.env = env
    return { text: JSON.stringify(doc, null, 2) + '\n', emptyAfter: Object.keys(doc).length === 0 }
  }
  if (def.id === 'opencode') {
    const parsed = parseJsonObject(text)
    if (parsed.error !== undefined) return { error: parsed.error }
    const doc = parsed.doc
    let touched = false
    if (doc.provider !== null && typeof doc.provider === 'object' && !Array.isArray(doc.provider) && Object.prototype.hasOwnProperty.call(doc.provider, 'xiom')) {
      delete doc.provider.xiom
      if (Object.keys(doc.provider).length === 0) delete doc.provider
      touched = true
    }
    if (typeof doc.model === 'string' && doc.model.startsWith('xiom/')) { delete doc.model; touched = true }
    if (!touched) return null
    return { text: JSON.stringify(doc, null, 2) + '\n', emptyAfter: Object.keys(doc).length === 0 }
  }
  if (def.id === 'continue') {
    if (text.trimStart().startsWith('{')) {
      const parsed = parseJsonObject(text)
      if (parsed.error !== undefined) return { error: parsed.error }
      const doc = parsed.doc
      if (!Array.isArray(doc.models)) return null
      const kept = doc.models.filter((entry) => !(entry !== null && typeof entry === 'object' && entry.xiomGateway === true))
      if (kept.length === doc.models.length) return null
      if (kept.length === 0) delete doc.models
      else doc.models = kept
      return { text: JSON.stringify(doc, null, 2) + '\n', emptyAfter: Object.keys(doc).length === 0 }
    }
    const stripped = stripBlock(text)
    if (stripped === text) return null
    return { text: stripped, emptyAfter: stripped.replace(/^models\s*:\s*$/m, '').trim() === '' }
  }
  /* Codex / Aider 的全部写入都在标记块内；没有备份说明文件是新建的，去掉块后空了就删除。 */
  const stripped = stripBlock(text)
  if (stripped === text) return null
  return { text: stripped, emptyAfter: stripped.trim() === '' }
}

/* 一键还原：优先恢复最近一次可读的时间戳备份（多次写入时取最新一份）；
   没有备份就只移除本工具写入的标记块/字段，文件清空则删除。不动用户自己的其他配置。 */
export function revertClient(id, ctx, options = {}) {
  const def = defOf(String(id ?? ''))
  if (def === undefined) return { ok: false, error: '未知客户端：' + String(id ?? '') }
  if (def.writable !== true) return { ok: false, error: def.name + ' 是只读模板，没有可还原的配置文件' }
  const home = String(options.home ?? homedir())
  const file = def.file(home)
  if (!existsSync(file)) return { ok: false, error: '没有找到可还原的配置文件：' + file }
  let current
  try { current = readFileSync(file, 'utf8') } catch (e) { return { ok: false, error: '读取现有配置失败：' + String(e?.message ?? e) } }
  const backups = backupsOf(file)
  for (let i = backups.length - 1; i >= 0; i -= 1) {
    const backup = backups[i]
    let text
    try { text = readFileSync(backup, 'utf8') } catch { continue }
    /* 旧版本重复写入可能留下含 XIOM 配置的备份；它不是「原文件」，跳过它继续找更早的干净备份。 */
    if (managedByUs(def, text)) continue
    try { writeAtomic(file, text) } catch (e) { return { ok: false, error: '还原备份失败：' + String(e?.message ?? e) + '（备份仍在 ' + backup + '）' } }
    return { ok: true, id: def.id, name: def.name, file, mode: 'backup', restoredFrom: backup, bytes: Buffer.byteLength(text, 'utf8') }
  }
  const stripped = stripManaged(def, current)
  if (stripped === null) return { ok: false, error: '没有找到 XIOM 写入的配置或可恢复的备份' }
  if (stripped.error !== undefined) return { ok: false, error: stripped.error }
  try {
    if (stripped.emptyAfter === true) rmSync(file, { force: true })
    else writeAtomic(file, stripped.text)
  } catch (e) { return { ok: false, error: '移除 XIOM 配置失败：' + String(e?.message ?? e) } }
  return { ok: true, id: def.id, name: def.name, file, mode: stripped.emptyAfter === true ? 'removed' : 'block', bytes: stripped.emptyAfter === true ? 0 : Buffer.byteLength(stripped.text, 'utf8') }
}
