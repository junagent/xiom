/**
 * Write XIOM's model list into DeepSeek Harness's profile.
 *
 * DSH keeps its provider table in `<profile>/cordis.patch.yml`, and that table is what decides
 * whether a picker shows a model at all, and whether it shows a thinking dial: pi-ai treats an
 * entry without `reasoningEfforts` as "does not reason". Regenerating just the `models:` list of
 * the `xiom` provider keeps everything else in the file — including comments and the other
 * providers — exactly as the user left it.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

/** Quote every string, so an id containing ':' or '#' can never be read as YAML syntax. */
const quote = (text) => JSON.stringify(String(text))

/** How the block is worded when it has to be inserted by hand. */
export const BLOCK_NOTE = '这是一段 YAML，用来替换 DeepSeek Harness profile 里 llm-pi-ai 的 xiom provider。'

/**
 * The `models:` list, one entry per model, indented for a provider that sits at `baseIndent`.
 * Fields are written only when known: a wrong contextWindow is worse than none.
 */
export function renderModels(models, baseIndent = 6) {
  const modelsIndent = ' '.repeat(baseIndent + 2)
  const entryIndent = ' '.repeat(baseIndent + 4)
  const fieldIndent = ' '.repeat(baseIndent + 6)
  const lines = [modelsIndent + 'models:']
  for (const model of models) {
    lines.push(entryIndent + '- id: ' + quote(model.id))
    lines.push(fieldIndent + 'name: ' + quote(model.name ?? model.id))
    if (Number.isFinite(model.contextWindow) && model.contextWindow > 0) lines.push(fieldIndent + 'contextWindow: ' + Math.round(model.contextWindow))
    if (Number.isFinite(model.maxTokens) && model.maxTokens > 0) lines.push(fieldIndent + 'maxTokens: ' + Math.round(model.maxTokens))
    const input = Array.isArray(model.input) && model.input.length > 0 ? model.input : ['text']
    lines.push(fieldIndent + 'input: [' + input.join(', ') + ']')
    if (Array.isArray(model.efforts) && model.efforts.length > 0) {
      lines.push(fieldIndent + 'reasoningEfforts:')
      /* off: null is how pi-ai is told "reasoning is real, but this rung sends nothing". */
      lines.push(fieldIndent + '  off: null')
      for (const rung of model.efforts) lines.push(fieldIndent + '  ' + rung + ': ' + rung)
    }
  }
  return lines
}

/**
 * Replace the `models:` list of one provider map key in a patch file, leaving every other byte
 * alone. Returns `{ text, baseIndent }`; throws when the anchor is missing or ambiguous.
 */
export function spliceModels(text, models, providerKey = 'xiom') {
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(newline)
  const keyAt = []
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s+)([A-Za-z0-9_.-]+):\s*$/.exec(lines[index])
    if (match !== null && match[2] === providerKey) keyAt.push(index)
  }
  if (keyAt.length === 0) throw new Error('profile 里找不到 ' + providerKey + ': 这一段')
  if (keyAt.length > 1) throw new Error('profile 里有 ' + keyAt.length + ' 个 ' + providerKey + ': 段，无法确定该改哪一个')
  const keyIndex = keyAt[0]
  const baseIndent = /^(\s*)/.exec(lines[keyIndex])[1].length
  /* The block ends at the first line that is less indented than its key (and is not blank or a
     comment) — that is where the next entry of the surrounding sequence starts. */
  let end = lines.length
  for (let index = keyIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const indent = /^(\s*)/.exec(line)[1].length
    if (indent <= baseIndent) { end = index; break }
  }
  let modelsIndex = -1
  for (let index = keyIndex + 1; index < end; index += 1) {
    if (/^\s*models:\s*$/.test(lines[index])) { modelsIndex = index; break }
  }
  const block = renderModels(models, baseIndent)
  const insertAt = modelsIndex === -1 ? end : modelsIndex
  const removeCount = modelsIndex === -1 ? 0 : end - modelsIndex
  const out = [...lines.slice(0, insertAt), ...block, ...lines.slice(insertAt + removeCount)]
  return { text: out.join(newline), baseIndent, replaced: modelsIndex !== -1, count: models.length }
}

/** Parse a patch file with js-yaml when it is present; the check is a guard, not a dependency. */
async function parseYaml(text) {
  try {
    const module = await import('js-yaml')
    const load = module.default?.load ?? module.load
    return load(text)
  } catch { return null }
}

/**
 * Structural assertions on the parsed profile: the xiom provider must exist, carry the models we
 * just wrote, and give every reasoning model a rung table. Anything else aborts before the write.
 */
export function assertProfile(parsed, models, providerKey = 'xiom') {
  if (parsed == null) return { parsed: false }
  if (!Array.isArray(parsed)) throw new Error('profile 不是 YAML 数组')
  const entry = parsed.find((item) => item?.config?.providers?.[providerKey] !== undefined)
  if (entry === undefined) throw new Error('解析后找不到 ' + providerKey + ' provider')
  const provider = entry.config.providers[providerKey]
  const written = Array.isArray(provider?.models) ? provider.models : []
  if (written.length !== models.length) throw new Error('写入 ' + models.length + ' 个模型，解析回来却是 ' + written.length + ' 个')
  for (const model of written) {
    if (typeof model?.id !== 'string' || model.id === '') throw new Error('解析后有条目缺少 id')
    if (model.reasoningEfforts !== undefined && model.reasoningEfforts !== null && typeof model.reasoningEfforts !== 'object') {
      throw new Error('reasoningEfforts 不是映射：' + model.id)
    }
  }
  return { parsed: true, provider: Object.keys(provider).join(','), count: written.length }
}

/**
 * Splice, validate, back up, then write. A validation failure restores the original bytes, so a
 * broken profile is never left on disk.
 */
export async function syncProfile({ profilePath, models, providerKey = 'xiom', backupPath }) {
  const before = readFileSync(profilePath, 'utf8')
  const spliced = spliceModels(before, models, providerKey)
  const parsed = await parseYaml(spliced.text)
  const checked = assertProfile(parsed, models, providerKey)
  const backup = backupPath ?? (profilePath + '.bak-xiom-models')
  copyFileSync(profilePath, backup)
  try {
    writeFileSync(profilePath, spliced.text)
  } catch (error) {
    writeFileSync(profilePath, before)
    throw error
  }
  /* Re-read with a parser: a file that only looks right in memory is not evidence. */
  const reread = await parseYaml(readFileSync(profilePath, 'utf8'))
  assertProfile(reread, models, providerKey)
  return { ok: true, path: profilePath, backup, bytes: Buffer.byteLength(spliced.text), count: spliced.count,
    replaced: spliced.replaced, verified: checked.parsed, exists: existsSync(profilePath) }
}
