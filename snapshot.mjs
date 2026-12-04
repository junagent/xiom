// XIOM configuration snapshots.
//
// Three documents cannot be rebuilt once they are gone: the 聚合渠道 aggregate, the channel-pack
// account index and the per-channel usage strategy. The pool rewrites them from its own in-memory
// snapshot, so a stray plugin write (an import, a save from another window, a repair run) silently
// replaces the user's configuration with something older. This module keeps a rolling timeline of
// exact byte copies plus the metadata needed to tell them apart, and restores one on demand.
//
// It is deliberately plain Node (no electron import) so it can be exercised from a script, and it
// never reads credentials: only these three configuration documents are ever copied.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

// The upstream code resolves these paths from two different bases: the aggregate store uses
// process.env.DSH_HOME ?? homedir() while the pack and the usage table use
// $DSH_HOME (default ~/.dsh). Both are listed so a snapshot covers whichever one the running
// process actually writes.
export function defaultFiles(dshHome, home) {
  const aggregateHome = join(home, '.xdpool', 'aggregate.json')
  const aggregateDsh = join(dshHome, '.xdpool', 'aggregate.json')
  const files = [
    { id: 'aggregate', label: '聚合渠道', path: aggregateHome },
    { id: 'accounts', label: '账号索引', path: join(dshHome, 'channel-pack', 'state.json') },
    { id: 'usage', label: '渠道策略', path: join(dshHome, '.xdpool', 'channel-usage.json') },
  ]
  if (aggregateDsh !== aggregateHome) files.push({ id: 'aggregate-dsh', label: '聚合渠道（DSH 宿主）', path: aggregateDsh })
  return files
}

export function createSnapshots({ files, dir, keep = 40 }) {
  const dirOf = (fileId) => join(dir, fileId)
  const readEnvelope = (fileId, name) => {
    try { return JSON.parse(readFileSync(join(dirOf(fileId), name), 'utf8')) } catch { return null }
  }
  function currentOf(file) {
    try {
      const st = statSync(file.path)
      const text = readFileSync(file.path, 'utf8')
      return { exists: true, size: st.size, mtime: st.mtime.toISOString(), text, sha256: sha(text) }
    } catch { return { exists: false, size: 0, mtime: null, text: null, sha256: null } }
  }
  function listFor(fileId) {
    let names = []
    try { names = readdirSync(dirOf(fileId)) } catch { return [] }
    const out = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const e = readEnvelope(fileId, name)
      if (e === null) continue
      out.push({ id: fileId + '/' + name, fileId, label: e.label, path: e.path, reason: e.reason, createdAt: e.createdAt, size: e.size, sha256: e.sha256, absent: e.absent === true })
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }
  function list() {
    const out = []
    for (const f of files) for (const s of listFor(f.id)) out.push(s)
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }
  function prune() {
    for (const f of files) {
      let names = []
      try { names = readdirSync(dirOf(f.id)).filter((n) => n.endsWith('.json')).sort() } catch { continue }
      while (names.length > keep) {
        const old = names.shift()
        try { rmSync(join(dirOf(f.id), old), { force: true }) } catch {}
      }
    }
  }
  // 'auto' and 'boot' are skipped when nothing changed; a manual snapshot is always taken, so the
  // user can pin the current state even when it matches the previous copy.
  function takeOne(file, reason) {
    const cur = currentOf(file)
    const prev = listFor(file.id)[0]
    if (prev !== undefined && reason !== 'manual' && reason !== 'pre-restore') {
      const unchanged = cur.exists === false ? prev.absent === true : prev.absent === false && prev.sha256 === cur.sha256
      if (unchanged) return null
    }
    const createdAt = Date.now()
    const tag = cur.exists ? cur.sha256.slice(0, 8) : 'absent'
    const name = String(createdAt) + '-' + reason + '-' + tag + '.json'
    const envelope = { fileId: file.id, label: file.label, path: file.path, reason, createdAt, size: cur.size, mtime: cur.mtime, sha256: cur.sha256, absent: !cur.exists, content: cur.text }
    mkdirSync(dirOf(file.id), { recursive: true })
    writeFileSync(join(dirOf(file.id), name), JSON.stringify(envelope), 'utf8')
    return { id: file.id + '/' + name, fileId: file.id, label: file.label, path: file.path, reason, createdAt, size: cur.size, sha256: cur.sha256, absent: !cur.exists }
  }
  function create(reason = 'auto') {
    const created = []
    for (const f of files) {
      try { const s = takeOne(f, reason); if (s !== null) created.push(s) } catch (e) { console.warn('[xiom] snapshot failed for ' + f.id, e && e.message) }
    }
    if (created.length > 0) { try { prune() } catch {} }
    return created
  }
  function status() {
    return files.map((f) => {
      const cur = currentOf(f)
      const prev = listFor(f.id)[0]
      let changed = cur.exists
      if (prev !== undefined) changed = cur.exists === false ? prev.absent === false : prev.absent === true || prev.sha256 !== cur.sha256
      return { id: f.id, label: f.label, path: f.path, exists: cur.exists, size: cur.size, mtime: cur.mtime, sha256: cur.sha256, changed }
    })
  }
  function restore(id) {
    const cut = String(id === undefined || id === null ? '' : id).indexOf('/')
    if (cut <= 0) throw new Error('bad snapshot id')
    const fileId = String(id).slice(0, cut)
    const name = String(id).slice(cut + 1)
    if (name.length === 0 || name.indexOf('..') !== -1 || /[\\/]/.test(name)) throw new Error('bad snapshot id')
    const file = files.find((f) => f.id === fileId)
    if (file === undefined) throw new Error('unknown snapshot target: ' + fileId)
    const envelope = readEnvelope(fileId, name)
    if (envelope === null) throw new Error('snapshot not found: ' + id)
    // Always keep the state we are about to overwrite, so a restore is itself undoable.
    const pre = takeOne(file, 'pre-restore')
    if (envelope.absent === true) {
      try { rmSync(file.path, { force: true }) } catch {}
    } else {
      mkdirSync(dirname(file.path), { recursive: true })
      const tmp = file.path + '.xiom-restore-tmp'
      writeFileSync(tmp, envelope.content, 'utf8')
      renameSync(tmp, file.path)
    }
    return {
      file: { id: file.id, label: file.label, path: file.path },
      restoredFrom: { id: fileId + '/' + name, createdAt: envelope.createdAt, reason: envelope.reason, size: envelope.size, absent: envelope.absent === true },
      preSnapshot: pre === null ? null : pre.id,
    }
  }
  function remove(id) {
    const cut = String(id === undefined || id === null ? '' : id).indexOf('/')
    if (cut <= 0) throw new Error('bad snapshot id')
    const fileId = String(id).slice(0, cut)
    const name = String(id).slice(cut + 1)
    if (name.indexOf('..') !== -1 || /[\\/]/.test(name)) throw new Error('bad snapshot id')
    rmSync(join(dirOf(fileId), name), { force: true })
    return { id }
  }
  mkdirSync(dir, { recursive: true })
  return { dir, keep, files, list, status, create, restore, remove, prune, auto: () => create('auto') }
}
