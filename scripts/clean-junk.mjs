#!/usr/bin/env node
/**
 * XIOM — list (and with --apply, delete) the throw-away build litter in the checkout.
 *
 * The working directory accumulates things that are never committed and can always be regenerated:
 *   - release/            electron-builder output from past runs (multi-GB)
 *   - *.log               build logs a shell redirect left at the root
 *   - *.bak-* / *.orig-*  hand-made snapshot copies; git history is the real record
 *   - ui-*.png/shot-*.png acceptance screenshots
 *   - audit/*             one-off probes (only audit/lib.mjs and audit/wmclose.ps1 are kept)
 *   - %SystemDrive%/      a literal unexpanded variable directory from an accidental copy
 *
 * Dry run by default: prints every item with its size and the total, deletes nothing. Pass --apply
 * to actually remove them; pass --keep <name> (repeatable) to spare an entry, e.g. release/. Anything git tracks is never touched: the plan checks `git ls-files`
 * first and drops every entry that is still tracked (that is a mistake in the checkout, not junk).
 * `node_modules/` and `.git/` are never candidates.
 */
import { readdirSync, statSync, rmSync, existsSync } from 'node:fs'
import { join, dirname, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const ROOT_PATTERNS = [
  /^release$/, /^dist$/,
  /\.log$/,
  /\.bak-/, /\.orig-/,
  /^ui-.*\.png$/, /^shot-.*\.png$/,
  /^%SystemDrive%$/,
]
const NEVER = new Set(['node_modules', '.git'])
const AUDIT_KEEP = new Set(['lib.mjs', 'wmclose.ps1'])

function sizeOf(path) {
  let st
  try { st = statSync(path) } catch { return 0 }
  if (!st.isDirectory()) return st.size
  let total = 0
  for (const name of readdirSync(path)) total += sizeOf(join(path, name))
  return total
}

/** Tracked paths under `root` (relative, forward slashes); [] when git is unavailable. */
function trackedPaths(root) {
  try {
    const out = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return out.split('\0').filter(Boolean)
  } catch { return [] }
}

/**
 * Build the cleanup plan for a checkout. Returns [{ rel, bytes, reason }]; `rel` uses forward slashes.
 * Tracked files are never included. `options.keep` names entries (or prefixes like 'audit/') to leave
 * alone — e.g. `--keep release` when the last installers are still waiting to be uploaded.
 */
export function planJunk(root = ROOT, { keep = [] } = {}) {
  const kept = (rel) => keep.some((k) => k !== '' && (rel === k || rel.startsWith(k.replace(/\/+$/, '') + '/')))
  const tracked = trackedPaths(root)
  const isTracked = (rel) => tracked.some((t) => t === rel || t.startsWith(rel + '/'))
  const plan = []
  let names = []
  try { names = readdirSync(root) } catch { return plan }
  for (const name of names) {
    if (NEVER.has(name)) continue
    if (kept(name)) continue
    const looksJunk = ROOT_PATTERNS.some((re) => re.test(name))
    const isAudit = name === 'audit'
    if (!looksJunk && !isAudit) continue
    const full = join(root, name)
    if (isAudit) {
      for (const child of readdirSync(full)) {
        if (AUDIT_KEEP.has(child)) continue
        const rel = 'audit/' + child
        if (isTracked(rel) || kept(rel)) continue
        plan.push({ rel, bytes: sizeOf(join(full, child)), reason: 'audit/ 一次性探针与中间数据' })
      }
      continue
    }
    if (isTracked(name)) continue
    const reason = name === 'release' || name === 'dist' ? '构建产物'
      : name.endsWith('.log') ? '构建日志'
        : /\.(bak|orig)-/.test(name) ? '手写快照备份（git 历史才是记录）'
          : /\.png$/.test(name) ? '验收截图'
            : '未展开变量的意外目录'
    plan.push({ rel: name, bytes: sizeOf(full), reason })
  }
  return plan
}

/** Delete the planned items. Returns { removed, bytes }. */
export function applyClean(plan, root = ROOT) {
  let removed = 0
  let bytes = 0
  for (const item of plan) {
    const full = join(root, item.rel)
    if (!existsSync(full)) continue
    rmSync(full, { recursive: true, force: true })
    removed += 1
    bytes += item.bytes
  }
  return { removed, bytes }
}

export function formatPlan(plan) {
  const lines = plan.map((i) => `  ${i.rel}  (${(i.bytes / 1024 / 1024).toFixed(1)} MB)  — ${i.reason}`)
  const total = plan.reduce((a, i) => a + i.bytes, 0)
  lines.push(`共 ${plan.length} 项，${(total / 1024 / 1024).toFixed(1)} MB`)
  return lines.join('\n')
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const apply = process.argv.includes('--apply')
  const rootArg = process.argv.indexOf('--root')
  const root = rootArg === -1 ? ROOT : resolve(process.argv[rootArg + 1])
  /* --keep release  (repeatable, or comma-separated) leaves those entries untouched. */
  const keep = []
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === '--keep' && process.argv[i + 1] !== undefined) {
      keep.push(...process.argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean))
      i += 1
    }
  }
  const plan = planJunk(root, { keep })
  console.log(`[clean] ${apply ? '删除' : '试运行（加 --apply 才会删除）'} 于 ${relative(process.cwd(), root) || '.'}：`)
  console.log(formatPlan(plan))
  if (apply) {
    const { removed, bytes } = applyClean(plan, root)
    console.log(`[clean] 已删除 ${removed} 项，释放 ${(bytes / 1024 / 1024).toFixed(1)} MB`)
  }
}
