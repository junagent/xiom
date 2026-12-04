import { mkdirSync, writeFileSync, readFileSync, rmSync, cpSync } from 'node:fs'
import { join } from 'node:path'
import { defaultFiles, createSnapshots } from 'file:///C:/Users/16400/xiom/snapshot.mjs'
const root = 'C:/Users/16400/xiom/.tmp-snap'
rmSync(root, { recursive: true, force: true })
const home = join(root, 'home'), dsh = join(home, '.dsh')
mkdirSync(join(home, '.xdpool'), { recursive: true }); mkdirSync(join(dsh, 'channel-pack'), { recursive: true }); mkdirSync(join(dsh, '.xdpool'), { recursive: true })
writeFileSync(join(home, '.xdpool', 'aggregate.json'), '{"combos":[]}', 'utf8')
writeFileSync(join(dsh, 'channel-pack', 'state.json'), '{"accounts":[{"id":"a"}]}', 'utf8')
writeFileSync(join(dsh, '.xdpool', 'channel-usage.json'), '{"trae":"priority"}', 'utf8')
const files = defaultFiles(dsh, home)
console.log('files', files.map((f) => f.id + ':' + f.path.split(/[\\/]/).slice(-3).join('/')).join(' | '))
const s = createSnapshots({ files, dir: join(root, 'snapshots') })
console.log('boot create', s.create('boot').length, 'expect 3 (aggregate-dsh absent -> still recorded)')
console.log('boot again (dedupe)', s.create('boot').length, 'expect 0')
console.log('manual (always)', s.create('manual').length, 'expect', files.length)
writeFileSync(join(dsh, '.xdpool', 'channel-usage.json'), '{"trae":"round-robin"}', 'utf8')
console.log('auto after change', s.create('auto').map((x) => x.fileId + '@' + x.reason).join(','))
const st = s.status()
console.log('status', st.map((x) => x.id + ':' + (x.exists ? 'present' : 'absent') + ':' + (x.changed ? 'CHANGED' : 'same')).join(' | '))
const target = s.list().find((x) => x.fileId === 'usage' && x.reason === 'auto')
console.log('restore', JSON.stringify(s.restore(target.id)))
console.log('usage now', readFileSync(join(dsh, '.xdpool', 'channel-usage.json'), 'utf8'))
console.log('pre-restore present', s.list().some((x) => x.reason === 'pre-restore' && x.fileId === 'usage'))
console.log('bad id rejected', (() => { try { s.restore('usage/../../evil'); return 'NO' } catch (e) { return 'yes' } })())
console.log('absent-target restore', (() => { const a = s.list().find((x) => x.fileId === 'aggregate-dsh' && x.absent); if (!a) return 'no absent snapshot'; s.restore(a.id); return 'ok' })())
// prune keeps the newest 2
const s2 = createSnapshots({ files, dir: join(root, 'snapshots2'), keep: 2 })
for (let i = 0; i < 5; i++) { writeFileSync(join(dsh, '.xdpool', 'channel-usage.json'), '{"n":' + i + '}', 'utf8'); s2.create('auto') }
console.log('prune kept', s2.list().filter((x) => x.fileId === 'usage').length, 'expect 2')
rmSync(root, { recursive: true, force: true })