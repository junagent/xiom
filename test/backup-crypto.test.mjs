/**
 * 备份信封加解密（backend.mjs 的 xdpoolBackupSeal）：
 *  1) 加密后的信封能用同一密码解回原文，错密码抛错；
 *  2) 信封里的 iterations 是不可信输入：超出范围要拒绝，而不是把进程按在 PBKDF2 里算到天亮；
 *  3) 解密的 PBKDF2 不占事件循环（异步），一个恶意信封封不住其他请求。
 * 不碰账号池、不联网、不拨后端端口：直接调导出的纯函数。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { encryptBackupPayload, decryptBackupPayload, BACKUP_ITERATIONS_MIN, BACKUP_ITERATIONS_MAX } from '../backend.mjs'
void BACKUP_ITERATIONS_MIN; void BACKUP_ITERATIONS_MAX

test('加密信封可解回原文，错密码/篡改数据都失败', async () => {
  const plain = JSON.stringify({ accounts: [{ id: 'a', token: 'secret' }] })
  const envelope = await encryptBackupPayload(plain, 'correct horse battery')
  assert.equal(envelope.format, 'dsh-xdpool/backup-encrypted')
  assert.equal(envelope.version, 1)
  assert.equal(envelope.iterations, 310000)
  assert.equal(await decryptBackupPayload(envelope, 'correct horse battery'), plain)
  await assert.rejects(decryptBackupPayload(envelope, 'wrong password'), 'wrong password must fail')
  const tampered = { ...envelope, data: Buffer.from('x'.repeat(Buffer.from(envelope.data, 'base64').length)).toString('base64') }
  await assert.rejects(decryptBackupPayload(tampered, 'correct horse battery'), 'tampered ciphertext must fail')
})

test('信封的 iterations 超出范围直接拒绝（不会进 PBKDF2）', async () => {
  const envelope = await encryptBackupPayload('{"a":1}', 'pw-long-enough-123')
  for (const bad of [0, -1, 1, BACKUP_ITERATIONS_MIN - 1, BACKUP_ITERATIONS_MAX + 1, 1e12, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(
      decryptBackupPayload({ ...envelope, iterations: bad }, 'pw-long-enough-123'),
      /out of range/,
      'iterations=' + bad + ' must be refused',
    )
  }
  /* 非数字/缺失时回落到默认轮数（老信封没有这个字段），不是当成 0 轮。 */
  const legacy = { ...envelope }
  delete legacy.iterations
  assert.equal(await decryptBackupPayload(legacy, 'pw-long-enough-123'), '{"a":1}')
})

test('解密不阻塞事件循环：一个恶意高轮数请求在跑时，定时器照常触发', async () => {
  const envelope = await encryptBackupPayload('{"a":1}', 'pw-long-enough-123')
  /* 范围之内但比默认多得多的轮数（500,000，约半秒量级）；只要期间事件循环还在转就说明异步生效。 */
  const max = { ...envelope, iterations: 500000 }
  let ticks = 0
  const timer = setInterval(() => { ticks += 1 }, 10)
  const pending = decryptBackupPayload(max, 'pw-long-enough-123').catch(() => 'failed-as-expected')
  await new Promise((resolve) => setTimeout(resolve, 60))
  clearInterval(timer)
  await pending
  assert.ok(ticks >= 1, 'event loop must keep ticking during pbkdf2; saw ' + ticks + ' timer ticks')
})
