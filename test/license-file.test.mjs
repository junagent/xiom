/**
 * 授权文件读写：写盘用原子替换（断电不留半截密钥），读盘遇到瞬时占用不把付费用户降成免费。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readLicenseFile, writeLicenseFile } from '../license.mjs'

test('授权文件：写盘不留临时文件，写进去的原样读回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xiom-license-'))
  try {
    const file = join(dir, 'nested', 'license.key')
    writeLicenseFile('  header.payload.signature  ', file)
    assert.equal(readLicenseFile(file), 'header.payload.signature')
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['license.key'], 'no .tmp left behind')
    assert.ok(readFileSync(file, 'utf8').endsWith('\n'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('授权文件：不存在就是空，坏路径不抛异常', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xiom-license-'))
  try {
    assert.equal(readLicenseFile(join(dir, 'missing.key')), '')
    const junk = join(dir, 'junk.key')
    writeFileSync(junk, 'not a token')
    assert.equal(readLicenseFile(junk), 'not a token', 'the caller decides whether it verifies')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
