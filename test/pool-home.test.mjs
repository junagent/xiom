/**
 * 账号池的数据目录：XIOM 自己的 `<dataDir>/pool`，以及从旧位置的一次性拷贝。
 *
 * 盯的是三件事：旧文件会被拷过来（否则所有登录通道都读成未登录）、新目录里的同名文件不会被旧
 * 文件盖掉、拷贝失败时宁可留在旧目录也不拿半份数据当活的。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MIGRATION_FILE, ensurePoolHome, legacySources, poolHomeOf } from '../pool-home.mjs'

const temp = () => mkdtempSync(join(tmpdir(), 'xiom-pool-'))

function seedLegacy(root) {
  const home = join(root, 'home')
  const legacy = join(home, '.dsh')
  mkdirSync(join(home, '.xdpool'), { recursive: true })
  mkdirSync(join(legacy, 'channel-pack'), { recursive: true })
  writeFileSync(join(home, '.xdpool', 'aggregate.json'), '{"combos":[{"id":"live"}]}')
  writeFileSync(join(legacy, 'channel-pack', 'state.json'), '{"accounts":[{"id":"a"}]}')
  writeFileSync(join(legacy, '.credentials.yaml'), 'refs:\n  a: secret\n')
  return { home, legacy }
}

test('全新安装：建出池子目录，标记写一次，DSH_HOME 指向它', () => {
  const root = temp()
  try {
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const env = {}
    const result = ensurePoolHome({ dataDir: join(root, 'data'), home, env })
    assert.equal(result.home, poolHomeOf(join(root, 'data')))
    assert.equal(result.migrated, false)
    assert.equal(env.DSH_HOME, result.home)
    assert.ok(existsSync(join(result.home, MIGRATION_FILE)))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('迁移：凭证、账号索引、聚合渠道都拷过来，原目录不动', () => {
  const root = temp()
  try {
    const { home, legacy } = seedLegacy(root)
    const dataDir = join(root, 'data')
    const env = {}
    const result = ensurePoolHome({ dataDir, home, legacyDshHome: legacy, env })
    assert.equal(result.error, '')
    assert.equal(result.home, poolHomeOf(dataDir))
    assert.equal(env.DSH_HOME, result.home)
    assert.deepEqual(result.copied, ['.xdpool', 'channel-pack', '.credentials.yaml'])
    assert.match(readFileSync(join(result.home, '.credentials.yaml'), 'utf8'), /secret/u)
    assert.match(readFileSync(join(result.home, 'channel-pack', 'state.json'), 'utf8'), /"id":"a"/u)
    assert.match(readFileSync(join(result.home, '.xdpool', 'aggregate.json'), 'utf8'), /live/u)
    assert.ok(existsSync(join(home, '.xdpool', 'aggregate.json')), '旧文件必须留着')
    assert.ok(existsSync(join(legacy, '.credentials.yaml')), '旧凭据必须留着')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('新目录里已有的文件不会被旧位置覆盖', () => {
  const root = temp()
  try {
    const { home, legacy } = seedLegacy(root)
    const dataDir = join(root, 'data')
    mkdirSync(join(poolHomeOf(dataDir), '.xdpool'), { recursive: true })
    writeFileSync(join(poolHomeOf(dataDir), '.xdpool', 'aggregate.json'), '{"combos":[{"id":"new"}]}')
    const env = {}
    const result = ensurePoolHome({ dataDir, home, legacyDshHome: legacy, env })
    assert.match(readFileSync(join(result.home, '.xdpool', 'aggregate.json'), 'utf8'), /new/u)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('再次启动：标记存在就不再扫旧目录', () => {
  const root = temp()
  try {
    const { home, legacy } = seedLegacy(root)
    const dataDir = join(root, 'data')
    const env = {}
    ensurePoolHome({ dataDir, home, legacyDshHome: legacy, env })
    writeFileSync(join(home, '.xdpool', 'aggregate.json'), '{"combos":[]}')
    const again = ensurePoolHome({ dataDir, home, legacyDshHome: legacy, env })
    assert.equal(again.migrated, false)
    assert.deepEqual(again.copied, [])
    assert.match(readFileSync(join(again.home, '.xdpool', 'aggregate.json'), 'utf8'), /live/u)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('拷贝失败：不切目录，继续用旧位置并在 env 里不留半份东西', () => {
  const root = temp()
  try {
    const { home, legacy } = seedLegacy(root)
    const env = { DSH_HOME: legacy }
    const result = ensurePoolHome({ dataDir: join(root, 'data'), home, legacyDshHome: legacy, env,
      copy: () => { throw new Error('disk full') } })
    assert.equal(result.home, legacy)
    assert.match(result.error, /disk full/u)
    assert.equal(env.DSH_HOME, legacy)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('旧位置清单只包含真的属于池子的东西', () => {
  const list = legacySources({ home: '/home/u', legacyDshHome: '/home/u/.dsh' })
  const targets = list.map((x) => x.to)
  assert.deepEqual(targets, ['.xdpool', '.xdpool', 'channel-pack', '.credentials.yaml'])
})

test('DSH_HOME 已经指向新的 pool 目录时，不把它当旧目录再拷一遍', () => {
  const root = temp()
  try {
    const home = join(root, 'home')
    const dataDir = join(root, 'data')
    const poolHome = poolHomeOf(dataDir)
    const env = { DSH_HOME: poolHome }
    const result = ensurePoolHome({ dataDir, home, env })
    assert.equal(result.error, '', '不能把 pool 目录拷到自身')
    assert.equal(result.home, poolHome)
    rmSync(join(poolHome, MIGRATION_FILE), { force: true })
    /* 标记文件丢了也不能自拷：旧位置退回 ~/.dsh。 */
    const again = ensurePoolHome({ dataDir, home, env })
    assert.equal(again.error, '')
    assert.equal(env.DSH_HOME, poolHome)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
