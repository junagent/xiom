/**
 * Where XIOM keeps the account pool's own files.
 *
 * The pool plugin resolves everything from `DSH_HOME` (default `~/.dsh`) and, for the aggregate
 * document, from `DSH_HOME ?? homedir()`. Until this change XIOM left `DSH_HOME` unset, so it read
 * and wrote `~/.dsh` and `~/.xdpool` — the same folders any other host on the machine uses. Two
 * hosts in one folder means one app's save can replace the other's accounts.
 *
 * XIOM now owns `<dataDir>/pool`. `DSH_HOME` is pointed there before the plugin loads, and the old
 * files are COPIED over once. The originals stay where they are: a downgrade still works, and
 * nothing is ever deleted by a migration step.
 */
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const POOL_DIR_NAME = 'pool'
export const MIGRATION_FILE = 'migrated.json'

/** `<dataDir>/pool`: XIOM's own home for the pool plugin. */
export function poolHomeOf(dataDir) {
  return join(dataDir, POOL_DIR_NAME)
}

/**
 * What may be copied, in order. Earlier entries win: a later copy never overwrites a file that is
 * already in the new home, so the aggregate document that was actually in use is the one that lands.
 */
export function legacySources({ home = homedir(), legacyDshHome = join(home, '.dsh') } = {}) {
  return [
    /* The aggregate store (路由、API Key) that the running install writes when DSH_HOME is unset. */
    { from: join(home, '.xdpool'), to: '.xdpool' },
    /* Channel strategy and the pool's own account file, under the plugin's default home. */
    { from: join(legacyDshHome, '.xdpool'), to: '.xdpool' },
    /* Account index repaired from the credential document at every boot. */
    { from: join(legacyDshHome, 'channel-pack'), to: 'channel-pack' },
    /* Login-channel secrets: without this file every channel reads as logged out. */
    { from: join(legacyDshHome, '.credentials.yaml'), to: '.credentials.yaml' },
  ]
}

/**
 * Point `DSH_HOME` at XIOM's own pool folder, copying legacy files once.
 *
 * Returns `{ home, migrated, copied, error }`. On a copy error it leaves `DSH_HOME` alone and
 * returns the legacy home, so a half-copied migration never becomes the live directory.
 */
export function ensurePoolHome(options) {
  const {
    dataDir, home = homedir(),
    env = process.env, copy = cpSync, log = () => {},
  } = options
  const poolHome = poolHomeOf(dataDir)
  /* The legacy home must never be XIOM's own pool folder. After the first launch DSH_HOME points
     there, so taking it at face value would "migrate" the folder onto itself and report a copy
     failure on every start of a machine where the marker file could not be written. */
  const envHome = String(env.DSH_HOME ?? '')
  const legacyDshHome = options.legacyDshHome ?? (envHome !== '' && envHome !== poolHome ? envHome : join(home, '.dsh'))
  try {
    mkdirSync(poolHome, { recursive: true })
  } catch (error) {
    const message = String(error?.message ?? error)
    log('pool home ' + poolHome + ' 建不出来（' + message + '），继续用旧目录 ' + legacyDshHome)
    return { home: legacyDshHome, migrated: false, copied: [], error: message }
  }
  const marker = join(poolHome, MIGRATION_FILE)
  if (existsSync(marker)) {
    env.DSH_HOME = poolHome
    return { home: poolHome, migrated: false, copied: [], error: '' }
  }
  const copied = []
  try {
    for (const source of legacySources({ home, legacyDshHome })) {
      if (!existsSync(source.from)) continue
      copy(source.from, join(poolHome, source.to), { recursive: true, force: false, errorOnExist: false })
      copied.push(source.to)
    }
  } catch (error) {
    const message = String(error?.message ?? error)
    log('池子数据迁移失败（' + message + '），继续用旧目录 ' + legacyDshHome)
    return { home: legacyDshHome, migrated: false, copied, error: message }
  }
  try {
    writeFileSync(marker, JSON.stringify({ at: Date.now(), from: { home, legacyDshHome }, copied }, null, 2))
  } catch { /* the marker only saves a second scan; a read-only disk must not stop the app */ }
  env.DSH_HOME = poolHome
  return { home: poolHome, migrated: copied.length > 0, copied, error: '' }
}
