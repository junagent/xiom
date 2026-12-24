/**
 * 登录通道账号索引修复：只补缺行、不碰已有行；过期时间与可刷新标志必须来自凭据本身。
 *
 * 真实现场：CODEARTS 的 expires_at 是 ISO 字符串，LOOMY 没有 refresh_token。旧修复把前者
 * 丢成 0（显示「无期限」，过期也不告警），把后者硬编码成可刷新（点「试刷新」必然失败）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import { inspectChannelAccounts, repairChannelAccounts } from '../repair-accounts.mjs'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'xiom-repair-'))
  const home = join(dir, 'dsh')
  const pack = join(home, 'channel-pack')
  mkdirSync(pack, { recursive: true })
  const iso = '2026-12-14T21:37:52.058Z'
  const refs = {
    TRAE_ACCOUNT_11111111: JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: '1797710133335', nickname: '老账号' }),
    CODEARTS_ACCOUNT_0882B3EB: JSON.stringify({ access_key_id: 'k', refresh_token: 'r', expires_at: iso }),
    LOOMY_ACCOUNT_704F93BC: JSON.stringify({ access_token: 'a', expires_at: 1797626602281, nickname: 'L' }),
    BUDDY_ACCOUNT_D254BA11: JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: '1799419017000', nickname: 'B' }),
    DEEPSEEK_API_KEY: 'not-an-account-ref',
  }
  const stateFile = join(pack, 'state.json')
  writeFileSync(join(home, '.credentials.yaml'), YAML.stringify({ version: 1, records: {}, refs }), 'utf8')
  writeFileSync(stateFile, JSON.stringify({
    version: 3,
    accounts: [{ id: 'trae-old', provider: 'trae', credentialRef: 'TRAE_ACCOUNT_11111111', enabled: true, refreshable: true, nickname: '老账号', createdAt: 1, expiresAt: 1797710133335 }],
  }), 'utf8')
  return { dir, home, stateFile, iso }
}

test('修复索引：只补缺行，ISO 过期时间与 refreshable 都从凭据里读', () => {
  const f = fixture()
  try {
    const before = inspectChannelAccounts(f.home)
    assert.equal(before.accounts, 1)
    assert.equal(before.credentialRefs, 4)
    assert.equal(before.missing.length, 3)
    assert.equal(before.extra.length, 0)

    const dry = repairChannelAccounts(f.home, { dryRun: true })
    assert.equal(dry.added.length, 3)
    assert.equal(JSON.parse(readFileSync(f.stateFile, 'utf8')).accounts.length, 1, 'dry-run must not write')

    const codearts = dry.added.find((row) => row.provider === 'codearts')
    assert.equal(codearts.expiresAt, Date.parse(f.iso), 'ISO expires_at must become epoch ms')
    assert.equal(codearts.refreshable, true)
    const buddy = dry.added.find((row) => row.provider === 'buddy')
    assert.equal(buddy.expiresAt, 1799419017000)
    assert.equal(buddy.refreshable, true)
    const loomy = dry.added.find((row) => row.provider === 'loomy')
    assert.equal(loomy.expiresAt, 1797626602281)
    assert.equal(loomy.refreshable, false, 'LOOMY has no refresh_token')
    assert.equal(dry.added.some((row) => row.provider === 'deepseek'), false, 'plain API keys are not accounts')

    const applied = repairChannelAccounts(f.home)
    assert.equal(applied.added.length, 3)
    assert.equal(applied.total, 4)
    assert.ok(existsSync(f.stateFile + '.before-repair.bak'), 'repair keeps a backup first')
    const stored = JSON.parse(readFileSync(f.stateFile, 'utf8'))
    assert.equal(stored.accounts.length, 4)
    assert.equal(stored.accounts.find((row) => row.id === 'trae-old').nickname, '老账号', 'existing rows stay untouched')
    assert.equal(stored.accounts.find((row) => row.provider === 'codearts').expiresAt, Date.parse(f.iso))

    assert.equal(repairChannelAccounts(f.home).added.length, 0, 'second run is a no-op')
    const after = inspectChannelAccounts(f.home)
    assert.equal(after.accounts, 4)
    assert.equal(after.missing.length, 0)
    assert.equal(after.extra.length, 0)
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('修复索引：备份只写一次，坏结构（数组）不半写', () => {
  const f = fixture()
  try {
    const first = repairChannelAccounts(f.home)
    assert.equal(first.added.length, 3)
    const backup = readFileSync(f.stateFile + '.before-repair.bak', 'utf8')
    assert.equal(JSON.parse(backup).accounts.length, 1, 'backup is the state from before the repair')

    /* Empty the index again with different content: the first backup must survive, because it is
       the copy from before the break. */
    writeFileSync(f.stateFile, JSON.stringify({ version: 3, accounts: [] }), 'utf8')
    const second = repairChannelAccounts(f.home)
    assert.equal(second.added.length, 4)
    assert.equal(readFileSync(f.stateFile + '.before-repair.bak', 'utf8'), backup, 'first backup is kept')

    /* Valid JSON, wrong shape: refuse instead of writing numeric keys into state.json. */
    writeFileSync(f.stateFile, JSON.stringify([{ id: 'x' }]), 'utf8')
    const arrayState = repairChannelAccounts(f.home)
    assert.deepEqual(arrayState.added, [])
    assert.equal(arrayState.reason, 'index is not an object')
    assert.equal(readFileSync(f.stateFile, 'utf8'), '[{"id":"x"}]', 'nothing is written')
    assert.equal(inspectChannelAccounts(f.home).reason, 'index is not an object')
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})

test('修复索引：坏文件给出原因而不是抛异常', () => {
  const f = fixture()
  try {
    writeFileSync(f.stateFile, '{ broken json', 'utf8')
    const badState = repairChannelAccounts(f.home)
    assert.deepEqual(badState.added, [])
    assert.match(badState.reason, /index unreadable/u)
    assert.match(inspectChannelAccounts(f.home).reason, /index unreadable/u)

    writeFileSync(f.stateFile, JSON.stringify({ version: 3, accounts: [] }), 'utf8')
    writeFileSync(join(f.home, '.credentials.yaml'), 'refs: [unclosed', 'utf8')
    const badCreds = repairChannelAccounts(f.home)
    assert.deepEqual(badCreds.added, [])
    assert.match(badCreds.reason, /credentials unreadable/u)
    assert.match(inspectChannelAccounts(f.home).reason, /credentials unreadable/u)
  } finally {
    rmSync(f.dir, { recursive: true, force: true })
  }
})
