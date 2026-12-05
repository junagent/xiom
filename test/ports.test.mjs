/** Port bookkeeping is what turns "the gateway silently did nothing" into "8326 被 XIOM.exe
    （PID 56556）占用" — so the parsing and the fallback are tested, with netstat/tasklist/wmic
    faked out (the real ones describe whatever this machine happens to be doing right now). */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { portIsFree, findFreePort, portPid, portOwner, describeOwner, occupiedOwnerOf } from '../ports.mjs'

const WINDOWS = process.platform === 'win32'

const NETSTAT = [
  '',
  'Active Connections',
  '',
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    127.0.0.1:8325         0.0.0.0:0              LISTENING       56556',
  '  TCP    127.0.0.1:8326         0.0.0.0:0              LISTENING       56556',
  '  TCP    127.0.0.1:9000         127.0.0.1:51234        ESTABLISHED     11668',
  '  TCP    127.0.0.1:9326         0.0.0.0:0              LISTENING       5656',
  '  TCP    [::1]:8331             [::]:0                 LISTENING       42576',
  '',
].join('\r\n')

const run = (file, args) => {
  if (file === 'netstat') return NETSTAT
  if (file === 'tasklist') return '"XIOM.exe","56556","Console","1","180,000 K"\r\n'
  if (file === 'wmic') return '\r\r\nExecutablePath=C:\\Users\\16400\\AppData\\Local\\Programs\\XIOM\\XIOM.exe\r\r\n'
  throw new Error('unexpected command: ' + file + ' ' + args.join(' '))
}

test('netstat 只把 LISTENING 当占用，且端口要整段匹配', { skip: WINDOWS ? false : 'Windows only' }, () => {
  assert.equal(portPid(8326, { run }), 56556, '8326 的监听者')
  assert.equal(portPid(8331, { run }), 42576, 'IPv6 监听也算')
  assert.equal(portPid(9000, { run }), null, 'ESTABLISHED 不是占用')
  assert.equal(portPid(326, { run }), null, '9326 的尾巴不算 326')
  assert.equal(portPid(8327, { run }), null, '没人监听就是 null')
})

test('portOwner 拿得到进程名与可执行路径', { skip: WINDOWS ? false : 'Windows only' }, () => {
  assert.deepEqual(portOwner(8326, { run }), {
    pid: 56556, name: 'XIOM.exe', path: 'C:\\Users\\16400\\AppData\\Local\\Programs\\XIOM\\XIOM.exe',
  })
  assert.equal(portOwner(8327, { run }), null, '空闲端口没有占用者')
})

test('命令失败时不崩，只是问不出是谁', { skip: WINDOWS ? false : 'Windows only' }, () => {
  const blind = (file) => (file === 'netstat' ? NETSTAT : '')
  assert.deepEqual(portOwner(8326, { run: blind }), { pid: 56556, name: '', path: '' })
})

test('describeOwner 说人话，问不出来就什么都不说', () => {
  assert.equal(describeOwner({ pid: 56556, name: 'XIOM.exe', path: '' }), 'XIOM.exe（PID 56556）')
  assert.equal(describeOwner({ pid: 7, name: '', path: '' }), 'PID 7', '问不出名字就只说 PID')
  assert.equal(describeOwner(null), '')
  assert.equal(describeOwner({}), '')
})

test('occupiedOwnerOf 把端口和占用者连起来', { skip: WINDOWS ? false : 'Windows only' }, () => {
  assert.equal(occupiedOwnerOf(8326, { run }), 'XIOM.exe（PID 56556）')
  assert.equal(occupiedOwnerOf(8327, { run }), '')
})

test('portIsFree 对真的被占用的端口说不', async () => {
  const held = createServer()
  await new Promise((resolve) => held.listen(0, '127.0.0.1', resolve))
  const port = held.address().port
  try {
    assert.equal(await portIsFree(port), false, '自己占着的端口当然不空闲')
  } finally {
    await new Promise((resolve) => held.close(resolve))
  }
  assert.equal(await portIsFree(port), true, '放开之后就空闲了')
})

test('findFreePort 绕开 skip 里的端口，一个都不剩时返回 null', async () => {
  const first = await findFreePort(45600, { span: 20 })
  assert.ok(Number.isInteger(first) && first >= 45600 && first < 45620, '落在区间内：' + first)
  const second = await findFreePort(45600, { span: 20, skip: [first] })
  assert.ok(second !== first, '跳过调用方自己已经要用的那个')
  assert.equal(await findFreePort(45600, { span: 20, skip: Array.from({ length: 20 }, (_, i) => 45600 + i) }), null, '扫完没有就 null')
})
