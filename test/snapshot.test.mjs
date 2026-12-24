/**
 * 配置快照：变化才存、恢复可撤销、内容损坏拒绝写回、删除不能越出快照目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSnapshots, defaultFiles } from '../snapshot.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const fixture = (keep = 40) => {
  const root = mkdtempSync(join(tmpdir(), 'xiom-snap-'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const file = join(dataDir, 'aggregate.json')
  writeFileSync(file, '{"chains":["one"]}', 'utf8')
  const snaps = createSnapshots({ files: [{ id: 'aggregate', label: '聚合渠道', path: file }], dir: join(root, 'snapshots'), keep })
  return { root, dataDir, file, snaps, close: () => rmSync(root, { recursive: true, force: true }) }
}

test('快照：变化才新增、恢复写回原文并留下 pre-restore、缺失也能还原', async () => {
  const f = fixture()
  try {
    const first = f.snaps.create('boot')
    assert.equal(first.length, 1)
    assert.equal(f.snaps.create('auto').length, 0, 'unchanged content should not create another copy')
    writeFileSync(f.file, '{"chains":["one","two"]}', 'utf8')
    assert.equal(f.snaps.status()[0].changed, true)
    const second = f.snaps.create('auto')
    assert.equal(second.length, 1)
    const all = f.snaps.list()
    assert.equal(all.length, 2)
    const older = all.find((s) => s.sha256 === first[0].sha256)
    const restored = f.snaps.restore(older.id)
    assert.equal(readFileSync(f.file, 'utf8'), '{"chains":["one"]}')
    assert.ok(restored.preSnapshot !== null)
    const pre = f.snaps.list().find((s) => s.id === restored.preSnapshot)
    assert.equal(pre.reason, 'pre-restore')

    rmSync(f.file)
    await sleep(3)
    const absent = f.snaps.create('auto')
    assert.equal(absent.length, 1)
    assert.equal(absent[0].absent, true)
    assert.equal(f.snaps.restore(absent[0].id).restoredFrom.absent, true)
    assert.equal(existsSync(f.file), false)
  } finally { f.close() }
})

test('恢复前校验内容校验和；损坏的快照不能覆盖当前配置', () => {
  const f = fixture()
  try {
    const snap = f.snaps.create('manual')[0]
    writeFileSync(f.file, '{"chains":["current"]}', 'utf8')
    const [fileId, name] = snap.id.split('/')
    const envelopeFile = join(f.snaps.dir, fileId, name)
    const envelope = JSON.parse(readFileSync(envelopeFile, 'utf8'))
    envelope.content = '{"chains":["tampered"]}'
    writeFileSync(envelopeFile, JSON.stringify(envelope), 'utf8')
    assert.throws(() => f.snaps.restore(snap.id), /checksum mismatch/u)
    assert.equal(readFileSync(f.file, 'utf8'), '{"chains":["current"]}')
  } finally { f.close() }
})

test('remove 只允许已知快照目标内的 .json，不能借 ../ 删到目录外', () => {
  const f = fixture()
  try {
    const victim = join(f.root, 'victim.json')
    writeFileSync(victim, 'keep', 'utf8')
    assert.throws(() => f.snaps.remove('../victim.json'), /bad snapshot id|unknown snapshot target/u)
    assert.equal(existsSync(victim), true, 'a sibling of the snapshot directory must survive')
    assert.throws(() => f.snaps.remove('unknown/a.json'), /unknown snapshot target/u)
    assert.throws(() => f.snaps.remove('aggregate/not-json.txt'), /bad snapshot id/u)
    const snap = f.snaps.create('manual')[0]
    f.snaps.remove(snap.id)
    assert.equal(f.snaps.list().some((s) => s.id === snap.id), false)
  } finally { f.close() }
})

test('元数据缓存：重复 list 命中缓存，envelope 被外部改写后按 mtime/size 失效', async () => {
  const f = fixture()
  try {
    const snap = f.snaps.create('manual')[0]
    assert.equal(f.snaps.list()[0].label, '聚合渠道')
    assert.equal(f.snaps.list()[0].label, '聚合渠道', 'second list hits the metadata cache')

    const envelopeFile = join(f.snaps.dir, snap.fileId, snap.name ?? snap.id.split('/')[1])
    await sleep(6) // 保证 mtime 变化；label 同时变长令 size 也变，双保险都该触发失效
    const envelope = JSON.parse(readFileSync(envelopeFile, 'utf8'))
    envelope.label = '聚合渠道（外部改写后的新标签，更长）'
    writeFileSync(envelopeFile, JSON.stringify(envelope), 'utf8')

    assert.equal(f.snaps.list()[0].label, envelope.label, 'list must notice the edited envelope, not serve a stale cached row')
  } finally { f.close() }
})

test('defaultFiles 只列 XIOM 自己池子目录下的三份配置', () => {
  const list = defaultFiles('/tmp/pool')
  assert.equal(list.length, 3)
  assert.ok(list.some((x) => x.id === 'aggregate' && x.path === join('/tmp/pool', '.xdpool', 'aggregate.json')))
  assert.ok(list.some((x) => x.id === 'accounts' && x.path === join('/tmp/pool', 'channel-pack', 'state.json')))
  assert.ok(list.some((x) => x.id === 'usage' && x.path === join('/tmp/pool', '.xdpool', 'channel-usage.json')))
})
