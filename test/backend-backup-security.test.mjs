import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sealBackupExportResponse } from '../backend.mjs'

const password = 'correct horse battery staple'
const credentials = { refs: { ACCESS_TOKEN: 'secret-live-token' }, sessions: [{ token: 'secret-session-token' }] }

test('backup.export 成功时只返回可封装 envelope，不返回明文凭据', () => {
  const source = { type: 'server-response', rpcId: 'ok-1', result: { ok: true, value: { payload: credentials, warnings: [] } } }
  const answer = sealBackupExportResponse(Buffer.from(JSON.stringify(source)), password)
  assert.equal(answer.sealed, true)
  assert.equal(answer.body.toString('utf8').includes('secret-live-token'), false)
  assert.equal(answer.body.toString('utf8').includes('secret-session-token'), false)
  const parsed = JSON.parse(answer.body)
  assert.equal(parsed.rpcId, 'ok-1')
  assert.equal(typeof parsed.result.value.envelope.data, 'string')
  assert.equal(parsed.result.value.envelope.format, 'dsh-xdpool/backup-encrypted')
})

test('backup.export 响应 JSON 损坏时安全失败，不返回原始凭据', () => {
  const raw = Buffer.from('{"result":{"value":{"payload":{"token":"secret-live-token"}}}')
  const answer = sealBackupExportResponse(raw, password)
  assert.equal(answer.sealed, false)
  assert.equal(answer.body.toString('utf8').includes('secret-live-token'), false)
  assert.equal(JSON.parse(answer.body).result.ok, false)
})

test('backup.export 响应缺少 payload 时安全失败，不返回原始凭据', () => {
  const source = { type: 'server-response', rpcId: 'missing-1', result: { ok: true, value: { warnings: [], token: 'secret-live-token' } } }
  const answer = sealBackupExportResponse(Buffer.from(JSON.stringify(source)), password)
  assert.equal(answer.sealed, false)
  const parsed = JSON.parse(answer.body)
  assert.equal(parsed.rpcId, 'missing-1')
  assert.equal(parsed.result.ok, false)
  assert.equal(answer.body.toString('utf8').includes('secret-live-token'), false)
})

test('打包补丁要求后端 envelope，renderer 不再对明文做 fallback 加密', () => {
  const root = join(import.meta.dirname, '..')
  const temp = mkdtempSync(join(tmpdir(), 'xiom-backup-patch-'))
  const target = join(temp, 'client.js')
  try {
    copyFileSync(join(root, 'node_modules', 'dsh-xdpool', 'lib', 'client.js'), target)
    execFileSync(process.execPath, [join(root, 'scripts', 'patch-backup-crypto.mjs'), target], { cwd: root })
    const patched = readFileSync(target, 'utf8')
    assert.match(patched, /if \(value\?\.envelope === void 0\)/)
    assert.match(patched, /const envelope = value\.envelope; \/\* xdpoolBackupSeal \*\//)
    assert.doesNotMatch(patched, /value\?\.envelope \?\? await encryptBackup/)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
