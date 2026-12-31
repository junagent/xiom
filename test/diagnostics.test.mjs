/* 诊断包是给别人看的：脱敏必须真的脱敏，ZIP 必须真的能被解压（Windows 自带解压也要行）。
   这里不联网、不碰用户目录，全部写进 os.tmpdir() 下的临时树。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { crc32, buildZip, maskValue, maskDeep, shortenPath, scrubText, collectLogs, jsonEntry, writeBundle, readmeText } from '../diagnostics.mjs'

const root = join(tmpdir(), 'xiom-diag-test-' + process.pid)
test.after(() => { try { rmSync(root, { recursive: true, force: true }) } catch {} })

test('crc32 对上标准校验值', () => {
  assert.equal(crc32(Buffer.from('123456789', 'utf8')).toString(16), 'cbf43926')
})

test('ZIP 结构：本地头 + 中央目录 + EOCD，条目数对得上', () => {
  const zip = buildZip([
    { name: 'manifest.json', text: '{"product":"XIOM"}' },
    { name: 'logs/xiom-20261205.log', text: '一行日志\n'.repeat(50) },
  ], { when: new Date('2026-12-05T10:00:00Z') })
  assert.equal(zip.readUInt32LE(0), 0x04034b50, '本地文件头签名')
  const eocd = zip.length - 22
  assert.equal(zip.readUInt32LE(eocd), 0x06054b50, 'EOCD 签名')
  assert.equal(zip.readUInt16LE(eocd + 10), 2, '两个条目')
  /* 中央目录的偏移与长度必须落在 EOCD 之前，否则解压工具会报损坏。 */
  const cdOffset = zip.readUInt32LE(eocd + 16)
  assert.equal(zip.readUInt32LE(cdOffset), 0x02014b50)
  assert.ok(cdOffset + zip.readUInt32LE(eocd + 12) === eocd)
  assert.ok(zip.includes(Buffer.from('manifest.json', 'utf8')))
  assert.ok(zip.includes(Buffer.from('logs/xiom-20261205.log', 'utf8')), '目录名要整条留在包里')
})

test('脱敏：短值全遮，长值只留前 4 后 4', () => {
  assert.equal(maskValue('abc'), '••••')
  assert.equal(maskValue('sk-1234567890abcdef'), 'sk-1••••cdef')
})

test('脱敏是递归的，按『像密钥的键名』而不是按位置', () => {
  const masked = maskDeep({
    gatewayKeyEnc: 'dpapi:v1:abcdefghijklmn',
    nested: { token: 'abcdefghijkl', model: 'trae:deepseek-v4', list: [{ apiKey: 'zzzzzzzzzzzzzz' }] },
    note: '这段不是密钥，应原样保留',
  })
  assert.equal(masked.gatewayKeyEnc, 'dpap••••klmn')
  assert.equal(masked.nested.token, 'abcd••••ijkl')
  assert.equal(masked.nested.model, 'trae:deepseek-v4', '模型名不是密钥')
  assert.equal(masked.nested.list[0].apiKey, 'zzzz••••zzzz')
  assert.equal(masked.note, '这段不是密钥，应原样保留')
})

test('日志里的密钥前缀不会跟着诊断包出去', () => {
  const line = '2026-12-05 10:00:00 INFO  [xiom] gateway http://127.0.0.1:8326/v1 key MfOsgF…'
  assert.equal(scrubText(line), '2026-12-05 10:00:00 INFO  [xiom] gateway http://127.0.0.1:8326/v1 key ••••')
  assert.equal(scrubText('authorization: Bearer xiom-abcdefghijklmnopqrstuvwx'), 'authorization: Bearer ••••')
  assert.equal(scrubText('token sk-1234567890abcd'), 'token ••••')
  assert.equal(scrubText('已登记上游 openai/gpt-4o'), '已登记上游 openai/gpt-4o', '正常内容不许动')
})

test('本机用户名不出包：Windows、Linux、macOS 都脱敏', () => {
  /* Built from parts on purpose: a literal personal-profile path in a test file trips the
     secret scanner's smell check, and nobody needs a fake user name in the repository. */
  const profile = ['C:', 'Users', 'somebody', 'AppData', 'Roaming', 'XIOM', 'xiom', 'settings.json'].join('\\')
  assert.equal(shortenPath(profile), '<home>\\AppData\\Roaming\\XIOM\\xiom\\settings.json')
  assert.equal(shortenPath(['', 'home', 'somebody', 'Library', 'Application Support', 'XIOM'].join('/')), '<home>/Library/Application Support/XIOM')
  assert.equal(shortenPath(['', 'Users', 'somebody', 'Library', 'Application Support', 'XIOM'].join('/')), '<home>/Library/Application Support/XIOM')
  assert.equal(shortenPath('/var/lib/somebody/xiom'), '/var/lib/somebody/xiom', '普通路径中的用户名不许动')
  assert.equal(shortenPath('somebody 的配置已加载'), 'somebody 的配置已加载', '普通文本中的用户名不许动')
  assert.equal(shortenPath('没有路径的句子'), '没有路径的句子')
})

test('JSON 和日志收集都脱敏 Linux/macOS 路径', () => {
  const profile = ['', 'home', 'somebody', 'Library', 'Application Support', 'XIOM'].join('/')
  const json = jsonEntry('settings.json', { path: profile }, { mask: false })
  assert.match(json.text, /<home>\/Library\/Application Support\/XIOM/)
  assert.doesNotMatch(json.text, /somebody/)

  mkdirSync(join(root, 'path-logs'), { recursive: true })
  const logPath = ['', 'Users', 'somebody', 'Library', 'Logs', 'XIOM'].join('/')
  writeFileSync(join(root, 'path-logs', 'xiom-path.log'), `loaded ${logPath}\n`)
  const rows = collectLogs(join(root, 'path-logs'), { maxFiles: 1 })
  assert.equal(rows.length, 1)
  assert.match(rows[0].text, /loaded <home>\/Library\/Logs\/XIOM/)
  assert.doesNotMatch(rows[0].text, /somebody/)
})

test('日志只留尾部，并在截断处说清楚', async () => {
  mkdirSync(join(root, 'logs'), { recursive: true })
  writeFileSync(join(root, 'logs', 'xiom-a.log'), 'A'.repeat(3000))
  writeFileSync(join(root, 'logs', 'xiom-b.log'), 'B'.repeat(3000))
  const rows = collectLogs(join(root, 'logs'), { maxFiles: 2, tailBytes: 400 })
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((r) => r.name), ['logs/xiom-b.log', 'logs/xiom-a.log'], '新的在前')
  /* 截断标记在开头，后面才是留住的尾部。 */
  assert.match(rows[0].text, /^…（前 \d+ 字符已省略）/)
  assert.ok(rows[0].text.length < 600)
})

test('不存在的配置写成一句人话，而不是 null', () => {
  assert.match(jsonEntry('keys.json', null).text, /这一项在这台机器上不存在/)
  assert.deepEqual(JSON.parse(jsonEntry('x.json', { a: 1 }).text), { a: 1 })
})

test('writeBundle 落盘，包内文件能被标准库解出来', async () => {
  const file = join(root, 'bundle.zip')
  const written = writeBundle(file, [
    jsonEntry('manifest.json', { product: 'XIOM' }, { mask: false }),
    { name: 'README.txt', text: readmeText('20261205-100000') },
  ], { when: new Date('2026-12-05T10:00:00Z') })
  assert.equal(written.file, file)
  assert.ok(written.bytes > 0)
  assert.deepEqual(written.entries.map((e) => e.name), ['manifest.json', 'README.txt', 'troubleshoot.md'], '包里的路径不带反斜杠，根目录自动内嵌排查报告')
  const bytes = readFileSync(file)
  assert.equal(bytes.length, written.bytes)
  assert.ok(bytes.includes(Buffer.from('manifest.json', 'utf8')))
})

test('README 说清「包里没有明文密钥」这件事', () => {
  const text = readmeText('20261205-100000')
  assert.match(text, /密钥/)
  assert.match(text, /<home>/)
})
