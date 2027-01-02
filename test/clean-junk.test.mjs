/**
 * 清理脚本 scripts/clean-junk.mjs：
 *  1) 只列构建垃圾（release/、*.log、*.bak-*、ui-*.png、%SystemDrive%/、audit/ 里的一次性探针），不碰源码、node_modules、.git；
 *  2) 试运行不删任何东西；apply 后垃圾清空、源码与 audit 的两个工具仍在；
 *  3) 被 git 跟踪的文件即使名字像垃圾也不会被列入（那是仓库写错了，不是垃圾）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { planJunk, applyClean } from '../scripts/clean-junk.mjs'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'xiom-clean-'))
  const put = (rel, text = 'x') => {
    const full = join(root, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, text)
  }
  put('release/XIOM Setup 1.0.0.exe', 'bin')
  put('build.log')
  put('main.mjs.bak-p2')
  put('gateway.mjs.orig-keys')
  put('ui-accept.png')
  put('shot-gateway.png')
  put('%SystemDrive%/ProgramData/Caches/a.db')
  put('audit/lib.mjs')
  put('audit/wmclose.ps1')
  put('audit/ui-old.png')
  put('main.mjs', 'source')
  put('node_modules/pkg/index.js')
  put('.git/HEAD')
  return root
}

test('清理计划只含构建垃圾，不含源码、node_modules、.git 与 audit 的两个工具', () => {
  const root = fixture()
  try {
    const rels = planJunk(root).map((i) => i.rel).sort()
    assert.deepEqual(rels, [
      '%SystemDrive%',
      'audit/ui-old.png',
      'build.log',
      'gateway.mjs.orig-keys',
      'main.mjs.bak-p2',
      'release',
      'shot-gateway.png',
      'ui-accept.png',
    ])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('apply 后垃圾消失，源码与 audit 工具还在；计划里任何一项都不被 git 跟踪时才会执行', () => {
  const root = fixture()
  try {
    const plan = planJunk(root)
    const { removed } = applyClean(plan, root)
    assert.equal(removed, plan.length)
    assert.deepEqual(readdirSync(root).sort(), ['.git', 'audit', 'main.mjs', 'node_modules'])
    assert.equal(existsSync(join(root, 'release')), false)
    assert.equal(existsSync(join(root, 'build.log')), false)
    assert.equal(existsSync(join(root, 'main.mjs')), true)
    assert.equal(existsSync(join(root, 'node_modules/pkg/index.js')), true)
    assert.equal(existsSync(join(root, '.git/HEAD')), true)
    assert.equal(existsSync(join(root, 'audit/lib.mjs')), true)
    assert.equal(existsSync(join(root, 'audit/wmclose.ps1')), true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('--keep 可以留下指定条目（如 release/），其余照清', () => {
  const root = fixture()
  try {
    const rels = planJunk(root, { keep: ['release'] }).map((i) => i.rel)
    assert.ok(!rels.includes('release'), 'release 被 --keep 留下了')
    assert.ok(rels.includes('build.log'))
    const onlyOne = planJunk(root, { keep: ['audit/ui-old.png'] }).map((i) => i.rel)
    assert.ok(!onlyOne.includes('audit/ui-old.png'))
    assert.ok(onlyOne.includes('release'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('名字像垃圾但被 git 跟踪的文件不会被列入清理计划', () => {
  const root = fixture()
  try {
    try {
      execFileSync('git', ['-C', root, 'init', '-q'], { stdio: 'ignore' })
      execFileSync('git', ['-C', root, 'add', '-f', 'build.log'], { stdio: 'ignore' })
    } catch { return } /* 没装 git 的机器上跳过这一条 */
    const rels = planJunk(root).map((i) => i.rel)
    assert.ok(!rels.includes('build.log'), 'git 跟踪的 build.log 不该被删')
    assert.ok(rels.includes('release'))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
