// O-17 Phase 2: nashiri collector runners (shadow build, sync disabled).
//
// Node standard library only. This module is the entrance and exit around
// code that already exists and is not reimplemented here:
//   scripts/withings-sync.ts            the Withings sync itself
//   scripts/o17-canon/canon.mjs         publish / restore / display update
//   scripts/o17-canon/rclone_transport.py  byte-exact Drive deploy / fetch
//
// Shape (design: O-17 nashiri collector / Drive canon):
//   sync runner     guard -> outbox capacity -> withings-sync -> on a
//                   committed, content-changed state, one complete source
//                   bundle into the persistent outbox, atomically
//   publish runner  latest outbox bundle -> local canon tree -> rclone
//                   deploy; --dry-run reads the local tree only and writes
//                   nothing anywhere
//   display runner  rclone fetch of the canon subtree (or a named local
//                   tree) -> o17-canon display update
//   verify          read-only collector state verification
//   retention       dry-run only; there is no delete path in this file for
//                   collector runs, by design
//
// Withings acquisition and Drive publication stay decoupled: a Drive outage
// leaves complete bundles in the outbox, and the sync stops when the outbox
// reaches its capacity instead of quietly dropping an unpublished state.
// Summaries and errors carry counts, sizes, IDs, hashes and times only --
// never health-data bodies, secrets, child stderr or parser messages.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  POINTER, assertMonotonic, checkSnapshotMarkers, commitPointer, generationDir, generationIdFor,
  objectPath, parsePointer, pointerTuple, prepareStatus, publish, readPointer, readStatus,
  updateDisplay, verifyGraph, walkFiles,
} from '../o17-canon/canon.mjs'
import { durableDirectory, durableRemove, durableWrite, syncDir as flushDirectory, withLocalLock } from '../o17-canon/durable.mjs'
import { LocalStorage } from '../o17-canon/storage.mjs'
import {
  CanonError, assertSafeId, encodeJson, isHex64, isObject, isTime,
  parseJsonObject, requireString, semanticHash, sha256,
} from '../o17-canon/util.mjs'

export { CanonError }
const DAY = /^\d{4}-\d{2}-\d{2}$/
const SAFE_CODE = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,127}$/
export const DEFAULT_OUTBOX_MAX_BYTES = 5 * 1024 ** 3
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * Configuration from explicit overrides, then the process environment, then
 * defaults derived from the data directory. The systemd units set every
 * path explicitly; the defaults only keep a hand-run checkout usable.
 *
 *   HEALTH_IMPORT_DATA_DIR               server-data equivalent (existing
 *                                        display/API variable, reused)
 *   SLEEP_COMPASS_WITHINGS_SECRETS_DIR   Withings config/tokens (sync only)
 *   SLEEP_COMPASS_COLLECTOR_ENABLED      exactly "1" allows a real sync or
 *                                        a Drive deploy; anything else, no
 *   SLEEP_COMPASS_OUTBOX_DIR             unpublished complete bundles
 *   SLEEP_COMPASS_CANON_TREE_DIR         publisher's local canon tree
 *   SLEEP_COMPASS_DISPLAY_DIR            display copy root
 *   SLEEP_COMPASS_DRIVE_REMOTE           rclone remote, e.g. gdrive:...
 *   SLEEP_COMPASS_COLLECTOR_NAME         name recorded in the canon
 *   SLEEP_COMPASS_CODE_COMMIT            else `git rev-parse HEAD` in repo
 *   SLEEP_COMPASS_OUTBOX_MAX_BYTES       sync stops at this outbox size
 *   SLEEP_COMPASS_REPO_DIR               repo checkout (else this file's)
 */
export function collectorConfig(overrides = {}, env = process.env) {
  const cwd = overrides.cwd ?? process.cwd()
  const pick = (key, envKey, fallback) => {
    const value = overrides[key] ?? (envKey ? env[envKey]?.trim() || undefined : undefined)
    return value ?? fallback
  }
  const path = (key, envKey, fallback) => {
    const value = pick(key, envKey, fallback)
    return value ? resolve(cwd, value) : null
  }
  const dataDir = path('dataDir', 'HEALTH_IMPORT_DATA_DIR', 'server-data')
  const beside = (name) => join(dirname(dataDir), name)
  const max = Number(pick('outboxMaxBytes', 'SLEEP_COMPASS_OUTBOX_MAX_BYTES',
    DEFAULT_OUTBOX_MAX_BYTES))
  if (!Number.isInteger(max) || max <= 0) throw new CanonError('invalid-field', 'outboxMaxBytes')
  const outboxDir = path('outboxDir', 'SLEEP_COMPASS_OUTBOX_DIR', beside('outbox'))
  return {
    repoDir: path('repoDir', 'SLEEP_COMPASS_REPO_DIR', REPO),
    dataDir,
    secretsDir: path('secretsDir', 'SLEEP_COMPASS_WITHINGS_SECRETS_DIR', join(cwd, 'runtime-secrets', 'withings')),
    outboxDir,
    stateDir: path('stateDir', 'SLEEP_COMPASS_STATE_DIR', beside('state')),
    displaySnapshotDir: path('displaySnapshotDir', 'SLEEP_COMPASS_DISPLAY_SNAPSHOT_DIR', null),
    canonTreeDir: path('canonTreeDir', 'SLEEP_COMPASS_CANON_TREE_DIR', beside('canon-tree')),
    displayDir: path('displayDir', 'SLEEP_COMPASS_DISPLAY_DIR', beside('display')),
    remote: pick('remote', 'SLEEP_COMPASS_DRIVE_REMOTE', 'gdrive:Sleep Compass'),
    collector: pick('collector', 'SLEEP_COMPASS_COLLECTOR_NAME', hostname()),
    codeCommit: pick('codeCommit', 'SLEEP_COMPASS_CODE_COMMIT', null),
    outboxMaxBytes: max,
    enabled: overrides.enabled ?? env.SLEEP_COMPASS_COLLECTOR_ENABLED === '1',
    python: overrides.python ?? 'python3',
    rclone: overrides.rclone ?? null,
    syncArgs: overrides.syncArgs ?? [],
  }
}

// ---------------------------------------------------------------- helpers --
const statOrNull = (p) => lstat(p).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)))
async function readJsonFile(path, label) {
  const bytes = await readFile(path).catch((e) => {
    if (e.code === 'ENOENT') throw new CanonError('missing', label)
    throw e
  })
  return { bytes, value: parseJsonObject(bytes, 'invalid-json', label) }
}
async function optionalJson(path, label) {
  return (await statOrNull(path)) ? (await readJsonFile(path, label)).value : null
}
async function writeJsonAtomic(path, value) {
  await durableWrite(path, encodeJson(value))
}
/** Bytes under a directory; symlinks are never followed. Absent is zero. */
export async function directoryBytes(root) {
  const info = await statOrNull(root)
  if (!info) return 0
  if (!info.isDirectory()) throw new CanonError('not-a-directory', root)
  let total = 0
  for (const e of await readdir(root, { withFileTypes: true })) {
    const p = join(root, e.name)
    if (e.isDirectory()) total += await directoryBytes(p)
    else if (e.isFile()) total += (await lstat(p)).size
  }
  return total
}
/**
 * One collector lock for sync and publish, so a bundle is never captured
 * while a publish is removing entries and two runners never race the
 * outbox. systemd already serialises each service; this covers hand runs
 * too. A systemd timeout can kill a runner before its finally block, so a
 * lock whose recorded PID is provably dead is reclaimed -- a live or
 * unreadable lock is never stolen. (The canon publish lock keeps the
 * stricter never-steal rule; it is held for one local publish only.)
 */
async function withCollectorLock(config, run) {
  await mkdir(config.outboxDir, { recursive: true, mode: 0o700 })
  return withLocalLock(join(config.outboxDir, 'collector.lock'),
    () => new CanonError('collector-locked'), run)
}

/** Run a child, capture bounded output, never let its stderr travel. */
function runChild(file, args, { cwd, env } = {}) {
  return new Promise((resolveChild, reject) => {
    const child = spawn(file, args, { cwd, env, windowsHide: true })
    const out = [], err = []
    let size = 0
    const keep = (list) => (chunk) => {
      size += chunk.length
      if (size <= 4 * 1024 ** 2) list.push(chunk)
    }
    child.stdout.on('data', keep(out))
    child.stderr.on('data', keep(err))
    child.on('error', () => reject(new CanonError('child-unavailable', file)))
    child.on('close', (code) => resolveChild({
      code, stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
    }))
  })
}
const safeCode = (v) => (typeof v === 'string' && SAFE_CODE.test(v) ? v : null)

// ------------------------------------------------------------ state check --
function checkCurrent(current) {
  const c = current
  if (!isObject(c) || c.version !== 1 || !isObject(c.days)) throw new CanonError('invalid-current')
  assertSafeId(c.revision, 'revision'); assertSafeId(c.snapshot, 'snapshot')
  requireString(c.from, 'from')
  if (!isTime(c.processedAt)) throw new CanonError('invalid-field', 'processedAt')
  if (!isHex64(c.contentHash)) throw new CanonError('invalid-field', 'contentHash')
  for (const [day, ref] of Object.entries(c.days)) {
    if (!DAY.test(day) || !isObject(ref) || ref.day !== day || !isHex64(ref.hash)) {
      throw new CanonError('invalid-day-ref', day)
    }
    assertSafeId(ref.run, 'run')
  }
  return c
}

/**
 * Verify one complete Withings state, wherever it sits (collector data
 * directory or an outbox source bundle): current/status/source-selection
 * agree, every referenced raw day is present with its semantic hash (the
 * sync's own SHA-256(JSON.stringify(JSON.parse(file)))) and file SHA-256,
 * and the snapshot is complete by the canon's manifest/complete rules.
 * Read-only; bodies are hashed, never reported.
 */
async function readState({ currentPath, statusPath, selectionPath, rawFile, snapshotDir, pendingPath = null }) {
  const current = await readJsonFile(currentPath, 'current.json')
  const status = await readJsonFile(statusPath, 'status.json')
  const selection = await readJsonFile(selectionPath, 'source-selection.json')
  const c = checkCurrent(current.value)
  if (selection.value.provider !== 'withings') {
    throw new CanonError('invalid-field', 'source-selection provider')
  }
  if (status.value.snapshot !== undefined && status.value.snapshot !== null &&
      status.value.snapshot !== c.snapshot) {
    throw new CanonError('status-snapshot-mismatch', c.snapshot)
  }
  const raw = []
  for (const day of Object.keys(c.days).sort()) {
    const ref = c.days[day]
    const path = rawFile(day, ref)
    const bytes = await readFile(path).catch((e) => {
      if (e.code === 'ENOENT') throw new CanonError('missing-raw', day)
      throw e
    })
    if (semanticHash(bytes) !== ref.hash) throw new CanonError('raw-semantic-hash-mismatch', day)
    raw.push({ day, run: ref.run, hash: ref.hash, bytes: bytes.length, sha256: sha256(bytes), path })
  }
  if (!(await statOrNull(snapshotDir))?.isDirectory()) {
    throw new CanonError('missing-snapshot', c.snapshot)
  }
  const snapshotFiles = new Map()
  for (const name of await walkFiles(snapshotDir)) {
    snapshotFiles.set(name, await readFile(join(snapshotDir, ...name.split('/'))))
  }
  checkSnapshotMarkers(snapshotFiles, c.snapshot)
  const snapshot = [...snapshotFiles].map(([name, bytes]) => ({
    name, bytes: bytes.length, sha256: sha256(bytes),
    path: join(snapshotDir, ...name.split('/')),
  }))
  let pending = null
  if (pendingPath && await statOrNull(pendingPath)) {
    pending = (await readJsonFile(pendingPath, 'pending.json')).value
    assertSafeId(pending.id, 'pending id')
  }
  const summary = {
    ok: true,
    revision: c.revision, snapshotId: c.snapshot, contentHash: c.contentHash,
    generationId: generationIdFor(c.revision, c.contentHash),
    processedAt: c.processedAt, from: c.from,
    cursor: Number.isInteger(c.cursor) ? c.cursor : null,
    pending: Boolean(pending), pendingId: pending?.id ?? null,
    syncState: safeCode(status.value.state),
    rawDays: raw.length, rawObjects: new Set(raw.map((e) => e.hash)).size,
    rawBytes: raw.reduce((n, e) => n + e.bytes, 0),
    rawSha256: sha256(raw.map((e) => `${e.day} ${e.hash} ${e.sha256}\n`).join('')),
    snapshotFiles: snapshot.length,
    snapshotBytes: snapshot.reduce((n, e) => n + e.bytes, 0),
    snapshotSha256: sha256(snapshot.map((e) => `${e.name} ${e.sha256}\n`).join('')),
    currentSha256: sha256(current.bytes), statusSha256: sha256(status.bytes),
    sourceSelectionSha256: sha256(selection.bytes),
  }
  return { current, status, selection, raw, snapshot, pending, summary,
    paths: { currentPath, statusPath, selectionPath, snapshotDir } }
}

const syncDir = (config) => join(config.dataDir, 'withings', 'sync')
async function readCollector(config) {
  const sync = syncDir(config)
  // The snapshot directory is named by current.json, so current is read
  // (and structurally checked) before the full verification.
  const c = checkCurrent((await readJsonFile(join(sync, 'current.json'), 'current.json')).value)
  return readState({
    currentPath: join(sync, 'current.json'),
    statusPath: join(sync, 'status.json'),
    selectionPath: join(config.dataDir, 'withings', 'source-selection.json'),
    rawFile: (day, ref) => join(sync, 'runs', ref.run, `${day}.json`),
    snapshotDir: join(sync, 'processed', 'snapshots', c.snapshot),
    pendingPath: join(sync, 'pending.json'),
  })
}
/** Read-only collector state verification; counts, hashes and IDs only. */
export async function verifyCollector(config) {
  return { command: 'verify', ...(await readCollector(config)).summary }
}
const readBundle = (source) => readState({
  currentPath: join(source, 'current.json'),
  statusPath: join(source, 'status.json'),
  selectionPath: join(source, 'source-selection.json'),
  rawFile: (day, ref) => join(source, 'raw', ref.run, `${day}.json`),
  snapshotDir: join(source, 'snapshot'),
})

// ----------------------------------------------------------------- outbox --
const entriesDir = (config) => join(config.outboxDir, 'entries')
/**
 * Outbox entries, oldest first. One entry is one complete o17-canon source
 * bundle plus its record:
 *   outbox/entries/<processedAt>-<revision>/entry.json
 *   outbox/entries/<processedAt>-<revision>/source/{metadata,current,
 *     status,source-selection}.json, raw/<run>/<day>.json, snapshot/...
 *   outbox/published.json      last deployed generation
 *   outbox/status-latest.json  freshness of the last successful sync
 * A malformed entry stops the run: an outbox nobody can read is not an
 * empty outbox.
 */
export async function listOutboxEntries(config) {
  const root = entriesDir(config)
  if (!(await statOrNull(root))) return []
  const entries = []
  for (const e of await readdir(root, { withFileTypes: true })) {
    if (!e.isDirectory()) throw new CanonError('unexpected-outbox-entry', e.name)
    assertSafeId(e.name, 'outbox entry')
    const record = (await readJsonFile(join(root, e.name, 'entry.json'), 'entry.json')).value
    if (record.entryId !== e.name || !isTime(record.processedAt) ||
        !isHex64(record.contentHash)) {
      throw new CanonError('invalid-outbox-entry', e.name)
    }
    assertSafeId(record.revision, 'revision'); assertSafeId(record.snapshotId, 'snapshotId')
    entries.push({ ...record, dir: join(root, e.name), source: join(root, e.name, 'source') })
  }
  return entries.sort((a, b) =>
    Date.parse(a.processedAt) - Date.parse(b.processedAt) || a.entryId.localeCompare(b.entryId))
}

async function copyInto(from, to) {
  await mkdir(dirname(to), { recursive: true, mode: 0o700 })
  await copyFile(from, to, constants.COPYFILE_EXCL)
  const file = await open(to, 'r')
  try { await file.sync() } finally { await file.close() }
  await flushDirectory(dirname(to))
}

async function createEntry(config, state, { capturedAt, codeCommit }) {
  const c = state.current.value
  const stamp = new Date(c.processedAt).toISOString().replace(/[:.]/g, '-')
  const entryId = assertSafeId(`${stamp}-${c.revision}`, 'outbox entry')
  const target = join(entriesDir(config), entryId)
  const existing = (await listOutboxEntries(config)).find((e) => e.entryId === entryId)
  if (existing) {
    if (existing.contentHash !== c.contentHash || existing.snapshotId !== c.snapshot) {
      throw new CanonError('outbox-entry-conflict', entryId)
    }
    return { ...existing, created: false }
  }
  await mkdir(entriesDir(config), { recursive: true, mode: 0o700 })
  const staging = join(config.outboxDir, `.staging-${randomUUID()}`)
  try {
    const source = join(staging, 'source')
    await mkdir(source, { recursive: true, mode: 0o700 })
    await writeFile(join(source, 'metadata.json'), encodeJson({
      codeCommit, collector: config.collector, capturedAt,
    }), { flag: 'wx', mode: 0o600 })
    await copyInto(state.paths.currentPath, join(source, 'current.json'))
    await copyInto(state.paths.statusPath, join(source, 'status.json'))
    await copyInto(state.paths.selectionPath, join(source, 'source-selection.json'))
    for (const e of state.raw) await copyInto(e.path, join(source, 'raw', e.run, `${e.day}.json`))
    for (const f of state.snapshot) await copyInto(f.path, join(source, 'snapshot', ...f.name.split('/')))
    // A sync that bypassed this runner could have committed meanwhile;
    // a bundle mixed from two states must never reach the outbox.
    const after = await readFile(state.paths.currentPath)
    if (sha256(after) !== state.summary.currentSha256) {
      throw new CanonError('state-changed-during-capture', c.revision)
    }
    const record = {
      version: 1, entryId, revision: c.revision, contentHash: c.contentHash,
      snapshotId: c.snapshot, processedAt: c.processedAt, capturedAt,
      collector: config.collector, codeCommit,
      rawDays: state.summary.rawDays, rawBytes: state.summary.rawBytes,
      snapshotFiles: state.summary.snapshotFiles,
      snapshotBytes: state.summary.snapshotBytes,
    }
    await writeFile(join(staging, 'entry.json'), encodeJson(record), { flag: 'wx', mode: 0o600 })
    await rename(staging, target) // atomic: an entry exists whole or not at all
    await flushDirectory(entriesDir(config))
    return { ...record, dir: target, source: join(target, 'source'), created: true }
  } catch (e) { await rm(staging, { recursive: true, force: true }); throw e }
}

/** Capture the current collector state into the outbox (lock held inside). */
export async function createOutboxEntry(config, deps = {}) {
  const codeCommit = config.codeCommit ?? await resolveCodeCommit(config, deps)
  return withCollectorLock(config, async () => {
    if (await statOrNull(planPath(config))) throw new CanonError('publish-recovery-required')
    const state = await readCollector(config)
    if (state.pending) throw new CanonError('pending-present', state.pending.id)
    const entry = await createEntry(config, state, {
      capturedAt: deps.now?.() ?? new Date().toISOString(), codeCommit,
    })
    const { dir, source, ...record } = entry
    return record
  })
}

async function resolveCodeCommit(config, deps = {}) {
  if (config.codeCommit && deps.executeSync) return requireString(config.codeCommit, 'codeCommit')
  if (config.codeCommit && !config.enabled) return requireString(config.codeCommit, 'codeCommit')
  const git = deps.git ?? (() => runChild('git', ['-C', config.repoDir, 'rev-parse', 'HEAD']))
  const { code, stdout } = await git().catch(() => ({ code: 1, stdout: '' }))
  const commit = stdout.trim()
  if (code !== 0 || !/^[a-f0-9]{7,64}$/.test(commit)) {
    // Before any sync: a generation whose code is unknown is not published,
    // and finding that out after Withings was called helps nobody.
    throw new CanonError('code-commit-unknown')
  }
  if (config.codeCommit && config.codeCommit !== commit) throw new CanonError('cutover-commit-mismatch')
  if (!deps.git) {
    // HEAD alone pins nothing: a modified sync script at an unchanged HEAD
    // must not execute under the permitted commit.
    const status = await runChild('git', ['-C', config.repoDir, 'status', '--porcelain'])
      .catch(() => ({ code: 1, stdout: '' }))
    if (status.code !== 0 || status.stdout.trim()) throw new CanonError('worktree-not-clean')
  }
  return commit
}

// ------------------------------------------------------------------- sync --
async function executeSyncScript(config, claim) {
  const { NODE_OPTIONS, NODE_PATH, ...inherited } = process.env
  const env = {
    ...inherited,
    HEALTH_IMPORT_DATA_DIR: config.dataDir,
    SLEEP_COMPASS_COLLECTOR_ENABLED: '1',
    SLEEP_COMPASS_REQUIRE_SYNC_AUTHORIZATION: '1',
    SLEEP_COMPASS_STATE_DIR: config.stateDir,
    SLEEP_COMPASS_SYNC_CLAIM: claim.path,
    SLEEP_COMPASS_SYNC_NONCE: claim.nonce,
    ...(config.secretsDir ? { SLEEP_COMPASS_WITHINGS_SECRETS_DIR: config.secretsDir } : {}),
  }
  const { code, stdout } = await runChild(process.execPath,
    ['--import', 'tsx', join(config.repoDir, 'scripts', 'withings-sync.ts'), ...config.syncArgs],
    { cwd: config.repoDir, env })
  if (code !== 0) {
    // The sync records its own fixed error kind in status.json; that kind,
    // never the child's stderr, is what travels.
    const status = await optionalJson(join(syncDir(config), 'status.json'), 'status.json')
      .catch(() => null)
    throw new CanonError('sync-failed', safeCode(status?.error) ?? `exit ${code}`)
  }
  const results = stdout.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { return null }
  }).filter((v) => isObject(v) && typeof v.committed === 'boolean')
  if (!results.length) throw new CanonError('sync-output-invalid')
  const last = results.at(-1)
  return {
    committed: last.committed,
    fetched: Number.isInteger(last.fetched) ? last.fetched : null,
    remaining: Number.isInteger(last.remaining) ? last.remaining : null,
    contentChanged: typeof last.contentChanged === 'boolean' ? last.contentChanged : null,
  }
}

/**
 * The guard requires exactly SLEEP_COMPASS_COLLECTOR_ENABLED=1: unset, 0
 * or anything else and this returns an error before a lock, a directory, a
 * token or Withings is touched. The sync script itself also requires the
 * guard and this runner's one-run claim, so it is not an entry point; the
 * pre-cutover yui checkout is a different, older tree.
 *
 * A committed state whose contentHash and snapshot are already the latest
 * outbox entry (or the published generation) gets no new bundle -- the
 * design makes a generation when content changes, not every ten minutes --
 * but its freshness is recorded for the publish runner's status-only path.
 */

/**
 * Sync monitoring ledger (stateDir/sync-monitor.json): last attempt, last
 * success and the consecutive failure count, so a publish success can
 * never be read as a collection success. The sync script's own status
 * carries attempt/success times but no failure count, and a failed sync
 * used to publish nothing at all. Pre-flight refusals (plan recovery,
 * outbox full, authorization) are not sync attempts and are not counted.
 */
const monitorPath = (config) => join(config.stateDir, 'sync-monitor.json')
async function recordMonitor(config, patch, now) {
  const old = await optionalJson(monitorPath(config), 'sync-monitor').catch(() => null) ?? {}
  const monitor = {
    lastAttemptAt: isTime(old.lastAttemptAt) ? old.lastAttemptAt : null,
    lastSuccessAt: isTime(old.lastSuccessAt) ? old.lastSuccessAt : null,
    consecutiveFailures: Number.isSafeInteger(old.consecutiveFailures) && old.consecutiveFailures >= 0
      ? old.consecutiveFailures : 0,
    lastErrorCode: typeof old.lastErrorCode === 'string' ? old.lastErrorCode : null,
    ...patch(old),
  }
  await writeJsonAtomic(monitorPath(config), { version: 1, ...monitor, updatedAt: now })
  return monitor
}

/**
 * A failed sync reaches the canon only as a status-only update, and only
 * when it cannot step on unpublished work: no queued bundle, no existing
 * status-latest, and the canon tree pointer already holds exactly the
 * committed current. Otherwise the failure stays in the monitor ledger
 * and the next tick (after the pending success publishes) delivers it.
 * Best effort by design: recording the failure must never replace the
 * sync error itself.
 */
async function recordSyncFailure(config, codeCommit, monitor, capturedAt) {
  try {
    if ((await listOutboxEntries(config)).length ||
        await statOrNull(join(config.outboxDir, 'status-latest.json'))) return false
    const sync = syncDir(config)
    const c = checkCurrent((await readJsonFile(join(sync, 'current.json'), 'current.json')).value)
    const status = (await readJsonFile(join(sync, 'status.json'), 'status.json')).value
    if (status.snapshot !== undefined && status.snapshot !== null && status.snapshot !== c.snapshot) return false
    const pointer = await readPointer(new LocalStorage(config.canonTreeDir))
    if (!pointer || pointer.contentHash !== c.contentHash || pointer.snapshotId !== c.snapshot) return false
    await writeJsonAtomic(join(config.outboxDir, 'status-latest.json'), {
      version: 1, revision: c.revision, contentHash: c.contentHash,
      snapshotId: c.snapshot, processedAt: c.processedAt, capturedAt,
      collector: config.collector, codeCommit,
      // The sync may have died before writing its own failure status; a
      // failure is never delivered as the previous ready.
      sync: { ...status, state: 'retry-needed', error: status.error ?? monitor.lastErrorCode,
        lastAttemptAt: monitor.lastAttemptAt, o17Monitor: monitor },
    })
    return true
  } catch { return false }
}

export async function runSync(config, deps = {}) {
  if (!config.enabled) throw new CanonError('collector-disabled')
  const codeCommit = await resolveCodeCommit(config, deps)
  return withCollectorLock(config, async () => {
    if (await statOrNull(planPath(config))) throw new CanonError('publish-recovery-required')
    const outboxBytes = await directoryBytes(entriesDir(config))
    const queued = await listOutboxEntries(config)
    // Reserve roughly one more complete bundle, sized by the latest queued
    // one, so the limit is not crossed by the sync it was meant to stop.
    // An empty outbox always syncs: one bundle may exceed a small limit.
    const reserve = queued.length
      ? (queued.at(-1).rawBytes ?? 0) + (queued.at(-1).snapshotBytes ?? 0) : 0
    if (outboxBytes >= config.outboxMaxBytes ||
        (queued.length && outboxBytes + reserve > config.outboxMaxBytes)) {
      throw new CanonError('outbox-full', `${outboxBytes} + ${reserve} > ${config.outboxMaxBytes}`)
    }
    const claim = await authorizeSync(config, codeCommit, deps)
    const attemptAt = deps.now?.() ?? new Date().toISOString()
    await recordMonitor(config, () => ({ lastAttemptAt: attemptAt }), attemptAt).catch(() => null) // ledger never blocks a sync
    let result
    try { result = await (deps.executeSync ?? executeSyncScript)(config, claim) }
    catch (error) {
      const at = deps.now?.() ?? new Date().toISOString()
      const monitor = await recordMonitor(config, (old) => ({
        lastAttemptAt: attemptAt,
        consecutiveFailures: (Number.isSafeInteger(old.consecutiveFailures) ? old.consecutiveFailures : 0) + 1,
        lastErrorCode: error instanceof CanonError ? error.code : 'sync-failed',
      }), at).catch(() => null)
      if (monitor) await recordSyncFailure(config, codeCommit, monitor, at)
      throw error
    }
    finally {
      await durableRemove(claim.path)
      await durableRemove(`${claim.path}.taken`)
    }
    const successAt = deps.now?.() ?? new Date().toISOString()
    const monitor = await recordMonitor(config, () => ({
      lastAttemptAt: attemptAt, lastSuccessAt: successAt,
      consecutiveFailures: 0, lastErrorCode: null,
    }), successAt).catch(() => null)
    if (!result.committed) {
      return { command: 'sync', ...result, bundleCreated: false,
        reason: 'not-committed', outboxBytes }
    }
    const state = await readCollector(config)
    if (state.pending) throw new CanonError('pending-present', state.pending.id)
    const capturedAt = deps.now?.() ?? new Date().toISOString()
    const c = state.current.value
    // The one-shot succeeded once the committed state verifies. Record it
    // before capture, so a crash in the handoff can be finished locally
    // (capture, then publish) without another OAuth call or a lost success.
    await recordSyncSuccess(config, claim)
    await writeJsonAtomic(join(config.outboxDir, 'status-latest.json'), {
      version: 1, revision: c.revision, contentHash: c.contentHash,
      snapshotId: c.snapshot, processedAt: c.processedAt, capturedAt,
      collector: config.collector, codeCommit, sync: { ...state.status.value, ...(monitor ? { o17Monitor: monitor } : {}) },
    })
    const entries = await listOutboxEntries(config)
    // The fetched canon tree is the last reference: a collector restored
    // from the canon must not bundle the generation the canon already
    // holds (under a new collector name it would only conflict).
    const reference = entries.at(-1) ??
      await optionalJson(join(config.outboxDir, 'published.json'), 'published.json') ??
      await readPointer(new LocalStorage(config.canonTreeDir)).catch(() => null)
    if (reference && reference.contentHash === c.contentHash &&
        reference.snapshotId === c.snapshot) {
      return { command: 'sync', ...result, bundleCreated: false, reason: 'unchanged',
        revision: c.revision, snapshotId: c.snapshot, contentHash: c.contentHash,
        outboxEntries: entries.length, outboxBytes: await directoryBytes(entriesDir(config)) }
    }
    const entry = await createEntry(config, state, { capturedAt, codeCommit })
    return { command: 'sync', ...result, bundleCreated: entry.created,
      entryId: entry.entryId, revision: c.revision, snapshotId: c.snapshot,
      contentHash: c.contentHash, rawDays: state.summary.rawDays,
      outboxEntries: (await listOutboxEntries(config)).length,
      outboxBytes: await directoryBytes(entriesDir(config)) }
  })
}

// ---------------------------------------------------------------- publish --
async function transport(config, args, deps = {}) {
  if (deps.transport) return deps.transport(args)
  const { code, stdout, stderr } = await runChild(config.python,
    [join(config.repoDir, 'scripts', 'o17-canon', 'rclone_transport.py'), ...args],
    { cwd: config.repoDir,
      env: { ...process.env, SLEEP_COMPASS_COLLECTOR_ENABLED: config.enabled ? '1' : '0' } })
  if (code !== 0) {
    let failure = null
    try { failure = JSON.parse(stderr) } catch { /* fixed code below */ }
    const detail = typeof failure?.detail === 'string' &&
      failure.detail.length <= 300 && !/[\u0000-\u001f]/.test(failure.detail)
      ? failure.detail : `exit ${code}`
    throw new CanonError(safeCode(failure?.error) ?? 'transport-failed', detail)
  }
  try { return JSON.parse(stdout) } catch { throw new CanonError('transport-output-invalid') }
}
const rcloneArgs = (config) => (config.rclone ? ['--rclone', config.rclone] : [])

/** What publishing this entry would add to the local tree. Reads only. */
async function analysePublish(config, entry) {
  const state = await readBundle(entry.source)
  const c = state.current.value
  if (c.revision !== entry.revision || c.contentHash !== entry.contentHash) {
    throw new CanonError('outbox-entry-mismatch', entry.entryId)
  }
  const backend = new LocalStorage(config.canonTreeDir)
  const pointer = await readPointer(backend)
  const generationId = generationIdFor(c.revision, c.contentHash)
  const objects = [...new Map(state.raw.map((e) => [e.hash, e])).values()]
  const missing = async (paths) => {
    const out = []
    for (const p of paths) if (!(await backend.stat(p.path))) out.push(p)
    return out
  }
  const newObjects = await missing(objects.map((e) => ({ path: objectPath(e.hash), bytes: e.bytes })))
  const newSnapshot = await missing(state.snapshot.map((f) => ({
    path: `canon/withings/snapshots/${c.snapshot}/${f.name}`, bytes: f.bytes,
  })))
  const dir = generationDir(generationId)
  const generationFiles = [`${dir}/current.json`, `${dir}/source-selection.json`, `${dir}/manifest.json`]
  const newGeneration = await missing(generationFiles.map((path) => ({ path, bytes: 0 })))
  const manifestMissing = newGeneration.some((f) => f.path.endsWith('/manifest.json'))
  // Same generation is not enough: the immutable manifest also pins the
  // collector name and code commit, so a shadow capture of a restored
  // generation would be refused by a real publish. Say so here.
  let manifestConflict = false
  if (!manifestMissing) {
    const manifest = parseJsonObject(await backend.read(`${dir}/manifest.json`),
      'invalid-manifest', generationId)
    const metadata = (await readJsonFile(join(entry.source, 'metadata.json'), 'metadata.json')).value
    manifestConflict = manifest.collector !== metadata.collector ||
      manifest.codeCommit !== metadata.codeCommit ||
      manifest.revision !== c.revision || manifest.contentHash !== c.contentHash ||
      manifest.snapshotId !== c.snapshot
  }
  const sameGeneration = pointer?.generationId === generationId
  return {
    entryId: entry.entryId, generationId, revision: c.revision,
    snapshotId: c.snapshot, contentHash: c.contentHash, processedAt: c.processedAt,
    treeInitialized: Boolean(pointer),
    currentPublication: pointer?.publication ?? null,
    currentGenerationId: pointer?.generationId ?? null,
    nextPublication: !pointer ? 1 : sameGeneration ? pointer.publication : pointer.publication + 1,
    sameGeneration,
    sameContent: pointer?.contentHash === c.contentHash && pointer?.snapshotId === c.snapshot,
    manifestConflict,
    wouldReject: manifestConflict ? 'generation-conflict'
      : pointer && !sameGeneration && isTime(pointer.processedAt) &&
        Date.parse(c.processedAt) <= Date.parse(pointer.processedAt) ? 'old-generation' : null,
    rawDays: state.summary.rawDays, rawObjects: objects.length,
    newRawObjects: newObjects.length,
    newRawBytes: newObjects.reduce((n, f) => n + f.bytes, 0), // uncompressed
    snapshotFiles: state.snapshot.length, newSnapshotFiles: newSnapshot.length,
    newSnapshotBytes: newSnapshot.reduce((n, f) => n + f.bytes, 0),
    newGenerationFiles: newGeneration.length,
    checkpointToCreate: manifestMissing,
    estimatedNewFiles: newObjects.length + newSnapshot.length +
      newGeneration.length + (manifestMissing ? 1 : 0),
  }
}

const planPath = (config) => join(config.outboxDir, 'publish-plan.json')

async function localPointer(backend) {
  const bytes = await backend.read(POINTER)
  return bytes ? { ...pointerTuple(parsePointer(bytes)), pointerSha256: sha256(bytes) } : null
}

export async function readRemotePointer(config, deps) {
  const { pointer } = await transport(config, ['read-pointer', '--remote', config.remote, ...rcloneArgs(config)], deps)
  if (pointer === null) return null
  if (!isObject(pointer) || !isHex64(pointer.pointerSha256) ||
      !isHex64(pointer.manifestSha256) || !Number.isSafeInteger(pointer.publication) ||
      !Number.isSafeInteger(pointer.statusRevision)) throw new CanonError('transport-output-invalid')
  assertSafeId(pointer.generationId, 'generationId')
  return pointer
}

const authPath = (c) => join(c.stateDir, 'authorization.json')
const periodicPath = (c) => join(c.stateDir, 'periodic.json')
const consumedPath = (c, id) => join(c.stateDir, `consumed-${assertSafeId(id, 'cutoverId')}.json`)
const successPath = (c, id) => join(c.stateDir, `success-${assertSafeId(id, 'cutoverId')}.json`)
const samePointer = (a, b) => a === null || b === null ? a === b :
  ['publication', 'generationId', 'manifestSha256', 'statusRevision', 'pointerSha256']
    .every((key) => a[key] === b[key])
const matchesPermit = (p, permit) => Boolean(p && ['publication', 'generationId', 'manifestSha256']
  .every((key) => p[key] === permit[key]))

async function exclusiveJson(path, value, code) {
  try { await durableWrite(path, encodeJson(value), { exclusive: true }) }
  catch (error) { if (error.code === 'EEXIST') throw new CanonError(code); throw error }
}

export async function issueOneShot(config, { cutoverId, publication, generationId, manifestSha256, codeCommit }) {
  assertSafeId(cutoverId, 'cutoverId')
  assertSafeId(generationId, 'generationId')
  assertSafeId(codeCommit, 'codeCommit')
  if (!Number.isSafeInteger(publication) || publication < 1 || !isHex64(manifestSha256)) {
    throw new CanonError('invalid-expected-pointer')
  }
  return withCollectorLock(config, async () => {
    if (await statOrNull(consumedPath(config, cutoverId))) throw new CanonError('permit-consumed')
    if (await statOrNull(periodicPath(config))) throw new CanonError('authorization-exists')
    await exclusiveJson(authPath(config), { cutoverId, publication, generationId, manifestSha256, codeCommit },
      'authorization-exists')
    return { authorized: true, cutoverId }
  })
}

export async function authorizationStatus(config) {
  const permit = await optionalJson(authPath(config), 'authorization')
  const periodic = await optionalJson(periodicPath(config), 'periodic')
  const names = await readdir(config.stateDir).catch((e) => (e.code === 'ENOENT' ? [] : Promise.reject(e)))
  const consumed = names.some((name) => /^consumed-[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(name))
  const permitConsumed = permit && names.includes(`consumed-${permit.cutoverId}.json`)
  return { oneShot: Boolean(permit && !permitConsumed), periodic: Boolean(periodic), consumed }
}

export async function oauthState(config) {
  const exists = async (path) => Boolean(await statOrNull(path))
  return {
    pending: await exists(join(syncDir(config), 'pending.json')),
    marker: await exists(join(config.secretsDir, 'refresh-in-progress.json')),
    operationLock: await exists(join(config.secretsDir, 'operation.lock')),
  }
}

export async function setPeriodic(config, cutoverId, deps = {}) {
  return withCollectorLock(config, async () => {
    const consumed = await optionalJson(consumedPath(config, cutoverId), 'consumed')
    const success = await optionalJson(successPath(config, cutoverId), 'success')
    if (consumed?.cutoverId !== cutoverId || success?.cutoverId !== cutoverId ||
        await statOrNull(planPath(config)) || (await listOutboxEntries(config)).length ||
        await statOrNull(join(config.outboxDir, 'status-latest.json')) ||
        Object.values(await oauthState(config)).some(Boolean)) {
      throw new CanonError('cutover-reconciliation-required')
    }
    const local = await localPointer(new LocalStorage(config.canonTreeDir))
    if (!local || !samePointer(local, await readRemotePointer(config, deps))) {
      throw new CanonError('cutover-pointer-mismatch')
    }
    try { await verifyRemote(config, { planned: local }, deps) }
    catch { throw new CanonError('committed-but-invalid') }
    await exclusiveJson(periodicPath(config), { cutoverId }, 'authorization-exists')
    return { periodic: true, cutoverId }
  })
}

async function authorizeSync(config, codeCommit, deps) {
  const oauth = await oauthState(config)
  if (oauth.marker || oauth.operationLock) throw new CanonError('oauth-state-blocked')
  const periodic = await optionalJson(periodicPath(config), 'periodic')
  let cutoverId = null
  if (periodic) {
    if (!(await optionalJson(consumedPath(config, periodic.cutoverId), 'consumed')) ||
        !(await optionalJson(successPath(config, periodic.cutoverId), 'success'))) {
      throw new CanonError('sync-authorization-required')
    }
  } else {
    const permit = await optionalJson(authPath(config), 'authorization')
    if (!permit) throw new CanonError('sync-authorization-required')
    cutoverId = permit.cutoverId
    if (await statOrNull(consumedPath(config, cutoverId))) throw new CanonError('permit-consumed')
    if (oauth.pending) throw new CanonError('pending-present')
    if (permit.codeCommit !== codeCommit) throw new CanonError('cutover-commit-mismatch')
    const local = await localPointer(new LocalStorage(config.canonTreeDir))
    if (!matchesPermit(local, permit)) throw new CanonError('cutover-pointer-mismatch')
    if (!samePointer(local, await readRemotePointer(config, deps))) throw new CanonError('cutover-pointer-mismatch')
    // Matching pointer bytes are not a valid canon: a lost Drive object
    // must stop the cutover before the permit is consumed. (Periodic sync
    // deliberately does not do this; a Drive outage must not block
    // collection, and publish recovery verifies the graph it commits.)
    try { await verifyRemote(config, { planned: local }, deps) }
    catch { throw new CanonError('committed-but-invalid') }
    await exclusiveJson(consumedPath(config, cutoverId), { ...permit, consumedAt: new Date().toISOString() },
      'permit-consumed')
    await durableRemove(authPath(config))
  }
  const nonce = randomUUID()
  const path = join(config.stateDir, `claim-${nonce}.json`)
  await durableWrite(path, encodeJson({ nonce, parentPid: process.pid }), { exclusive: true })
  return { path, nonce, cutoverId }
}

async function recordSyncSuccess(config, claim) {
  if (claim.cutoverId) await exclusiveJson(successPath(config, claim.cutoverId),
    { cutoverId: claim.cutoverId }, 'cutover-already-reconciled')
}

async function verifyRemote(config, plan, deps) {
  if (deps.verifyRemote) return deps.verifyRemote(plan.planned)
  const staging = join(config.outboxDir, `.verify-${randomUUID()}`)
  await mkdir(staging, { mode: 0o700 })
  try {
    const tree = join(staging, 'tree')
    await transport(config, ['fetch', '--remote', config.remote, '--dest', tree,
      '--subpath', 'canon', ...rcloneArgs(config)], deps)
    const backend = new LocalStorage(tree)
    if (!samePointer(await localPointer(backend), plan.planned)) throw new CanonError('pointer-mismatch')
    await verifyGraph(backend)
  } finally { await rm(staging, { recursive: true, force: true }) }
}

export async function promoteCollectorSnapshot(config) {
  return withCollectorLock(config, async () => {
    if (await statOrNull(planPath(config))) throw new CanonError('publish-recovery-required')
    const pointer = await localPointer(new LocalStorage(config.canonTreeDir))
    if (!pointer || !samePointer(pointer, await readRemotePointer(config))) {
      throw new CanonError('unexpected-remote-pointer')
    }
    try { await verifyRemote(config, { planned: pointer }, {}) }
    catch { throw new CanonError('committed-but-invalid') }
    const { promoteDisplaySnapshot } = await import('../o17-cutover/display.mjs')
    return promoteDisplaySnapshot(config.canonTreeDir, config.displaySnapshotDir, pointer.pointerSha256)
  })
}

function validatePlan(plan) {
  const bytes = Buffer.from(plan.planned.pointerBase64, 'base64')
  const pointer = parsePointer(bytes)
  if (!samePointer({ ...pointerTuple(pointer), pointerSha256: sha256(bytes) }, plan.planned) ||
      pointer.statusPath !== plan.planned.statusPath || pointer.statusSha256 !== plan.planned.statusSha256) {
    throw new CanonError('invalid-publish-plan')
  }
  assertMonotonic(plan.expectedOld, pointer)
  return { bytes, pointer }
}

async function applyLocalPlan(backend, plan) {
  const { bytes, pointer } = validatePlan(plan)
  await commitLocalPlan(backend, plan, bytes)
  return { command: 'publish', localOnly: true, ...pointerTuple(pointer),
    snapshotId: pointer.snapshotId, contentHash: pointer.contentHash,
    outboxEntriesRetained: plan.entryIds.length }
}

async function commitLocalPlan(backend, plan, bytes) {
  const local = await localPointer(backend)
  if (!samePointer(local, plan.expectedOld) && !samePointer(local, plan.planned)) {
    throw new CanonError('unexpected-local-pointer')
  }
  // Validate the planned graph using pinned bytes before moving even the local pointer.
  await verifyGraph({
    read: (path) => path === POINTER ? bytes : backend.read(path),
    stat: (path) => backend.stat(path),
    hash: (path) => backend.hash(path),
  })
  if (!samePointer(local, plan.planned)) await commitPointer(backend, bytes)
}

async function finishPublish(config, backend, plan, deps) {
  const { bytes, pointer } = validatePlan(plan)
  const remote = await readRemotePointer(config, deps)
  const committed = samePointer(remote, plan.planned)
  if (!committed && !samePointer(remote, plan.expectedOld)) throw new CanonError('unexpected-remote-pointer')
  if (committed) {
    try { await verifyRemote(config, plan, deps) }
    catch { throw new CanonError('committed-but-invalid') }
  }
  await commitLocalPlan(backend, plan, bytes)
  let deploy
  if (!committed) {
    deploy = await transport(config, ['deploy', '--tree', config.canonTreeDir,
      '--remote', config.remote, '--plan', planPath(config), ...rcloneArgs(config)], deps)
    if (!samePointer(await readRemotePointer(config, deps), plan.planned)) {
      throw new CanonError('pointer-readback-mismatch')
    }
    try { await verifyRemote(config, plan, deps) }
    catch { throw new CanonError('committed-but-invalid') }
  }
  if (config.displaySnapshotDir) {
    const { promoteDisplaySnapshot } = await import('../o17-cutover/display.mjs')
    await promoteDisplaySnapshot(config.canonTreeDir, config.displaySnapshotDir, plan.planned.pointerSha256)
  }
  await writeJsonAtomic(join(config.outboxDir, 'published.json'), {
    version: 1, ...pointerTuple(pointer), revision: pointer.revision, snapshotId: pointer.snapshotId,
    contentHash: pointer.contentHash, deployedAt: new Date().toISOString(),
  })
  // Move published entries to a retained archive. Recovery can repeat this
  // after a crash without deleting the source bundles.
  if (plan.entryIds.length) {
    const archive = join(config.outboxDir, 'published-entries', String(pointer.statusRevision))
    await durableDirectory(archive)
    for (const id of plan.entryIds) {
      const entry = join(entriesDir(config), assertSafeId(id, 'outbox entry'))
      if (await statOrNull(entry)) {
        await rename(entry, join(archive, id))
        await flushDirectory(archive)
        await flushDirectory(entriesDir(config))
      }
    }
  }
  const latestPath = join(config.outboxDir, 'status-latest.json')
  if (plan.latestSha256 && await statOrNull(latestPath) &&
      sha256(await readFile(latestPath)) === plan.latestSha256) {
    // Preserve later freshness written after this plan was pinned.
    const archive = join(config.outboxDir, 'published-status')
    await durableDirectory(archive)
    await rename(latestPath, join(archive, `${pointer.statusRevision}-${plan.latestSha256}.json`))
    await flushDirectory(archive)
    await flushDirectory(config.outboxDir)
  }
  await durableRemove(planPath(config))
  return { command: 'publish', changed: true, statusOnly: plan.kind === 'status-only',
    ...pointerTuple(pointer), snapshotId: pointer.snapshotId, outboxEntriesPublished: plan.entryIds.length, deploy }
}

export async function runPublish(config, { dryRun = false, localOnly = false, allowEmptyTree = false } = {}, deps = {}) {
  if (dryRun) {
    const entries = await listOutboxEntries(config)
    const pointer = await readPointer(new LocalStorage(config.canonTreeDir))
    if (!entries.length) {
      const latest = await optionalJson(join(config.outboxDir, 'status-latest.json'), 'status-latest.json')
      return { command: 'publish', dryRun: true, outboxEntries: 0, entryId: null,
        treeInitialized: Boolean(pointer), currentPublication: pointer?.publication ?? null,
        currentGenerationId: pointer?.generationId ?? null,
        statusOnlyPending: Boolean(latest),
        statusMatchesGeneration: Boolean(latest && pointer &&
          pointer.contentHash === latest.contentHash && pointer.snapshotId === latest.snapshotId) }
    }
    return { command: 'publish', dryRun: true, outboxEntries: entries.length,
      ...(await analysePublish(config, entries.at(-1))) }
  }
  if (!localOnly && !config.enabled) throw new CanonError('collector-disabled')
  return withCollectorLock(config, async () => {
    const backend = new LocalStorage(config.canonTreeDir)
    const existing = await optionalJson(planPath(config), 'publish-plan')
    if (existing) {
      if (localOnly) return applyLocalPlan(backend, existing)
      return finishPublish(config, backend, existing, deps)
    }
    const entries = await listOutboxEntries(config)
    const latestPath = join(config.outboxDir, 'status-latest.json')
    const latest = await statOrNull(latestPath) ? await readJsonFile(latestPath, 'status-latest') : null
    if (!entries.length && !latest) return { command: 'publish', changed: false, reason: 'outbox-empty' }
    const before = await readPointer(backend)
    const expectedOld = await localPointer(backend)
    if (!before && (!allowEmptyTree || !entries.length)) throw new CanonError('canon-tree-not-initialized')
    if (!localOnly && !samePointer(await readRemotePointer(config, deps), expectedOld)) {
      throw new CanonError('unexpected-remote-pointer')
    }
    let prepared
    if (entries.length) {
      prepared = await publish(backend, entries.at(-1).source, { prepareOnly: true, latest: latest?.value })
    } else {
      if (before.contentHash !== latest.value.contentHash || before.snapshotId !== latest.value.snapshotId) {
        throw new CanonError('status-generation-mismatch')
      }
      const oldStatus = await readStatus(backend, before)
      prepared = await prepareStatus(backend, before, { ...oldStatus,
        version: 1, snapshotId: before.snapshotId, capturedAt: latest.value.capturedAt,
        publishedAt: latest.value.capturedAt, sync: latest.value.sync })
    }
    const { pointer, bytes } = prepared
    const plan = {
      version: 1, expectedOld,
      planned: { ...pointerTuple(pointer), statusPath: pointer.statusPath,
        pointerSha256: sha256(bytes), pointerBase64: bytes.toString('base64') },
      kind: pointer.publication === before?.publication ? 'status-only' : 'generation',
      entryIds: entries.map((entry) => entry.entryId),
      // A generation plan also retires the freshness record it was pinned
      // against, matching or superseded; a later record differs in hash
      // and is preserved by finishPublish.
      latestSha256: latest && (entries.length ||
        (latest.value.contentHash === pointer.contentHash &&
         latest.value.snapshotId === pointer.snapshotId)) ? sha256(latest.bytes) : null,
      createdAt: new Date().toISOString(),
    }
    await exclusiveJson(planPath(config), plan, 'publish-recovery-required')
    if (localOnly) return applyLocalPlan(backend, plan)
    return finishPublish(config, backend, plan, deps)
  })
}

// ---------------------------------------------------------------- display --
/**
 * Update the display copy from the Drive canon (fetched fresh into a
 * staging sibling and discarded afterwards) or from a named local tree.
 * The display never reads the collector work area or any secret; a broken
 * or rolled-back generation leaves `active` where it was (o17-canon).
 */
export async function runDisplayUpdate(config, { tree = null, force = false, includeRaw = false } = {}, deps = {}) {
  if (tree) {
    return { command: 'display-update', source: 'local-tree',
      ...(await updateDisplay(new LocalStorage(resolve(tree)), config.displayDir,
        { force, includeRaw })) }
  }
  await mkdir(config.displayDir, { recursive: true, mode: 0o700 })
  // A fresh 0700 parent whatever the display directory's own mode or the
  // caller's umask: the fetched canon holds raw health objects, and rclone
  // creates them with ordinary permissions.
  const staging = join(config.displayDir, `.canon-fetch-${randomUUID()}`)
  await mkdir(staging, { mode: 0o700 })
  const dest = join(staging, 'tree')
  try {
    const fetched = await transport(config, ['fetch', '--remote', config.remote,
      '--dest', dest, '--subpath', 'canon', ...rcloneArgs(config)], deps)
    return { command: 'display-update', source: 'remote',
      fetchedFiles: fetched.files ?? null, fetchedBytes: fetched.bytes ?? null,
      ...(await updateDisplay(new LocalStorage(dest), config.displayDir, { force, includeRaw })) }
  } finally { await rm(staging, { recursive: true, force: true }) }
}

// -------------------------------------------------------------- retention --
/**
 * Retention dry-run, and only a dry-run: this file contains no code that
 * deletes a collector run. References are traced from current.json, from
 * pending.json (whose whole run is untouchable, done days included) and
 * from every outbox bundle's current.json; a referenced or pending file is
 * never a candidate whatever its age. Candidates are the remaining files
 * under runs/ older than the limit, reported as counts and bytes only.
 * Malformed state stops the run instead of shrinking the reference set.
 */
export async function retentionDryRun(config, { now = new Date(), minAgeDays = 7 } = {}) {
  if (!Number.isInteger(minAgeDays) || minAgeDays < 0) {
    throw new CanonError('invalid-field', 'minAgeDays')
  }
  const sync = syncDir(config)
  const referenced = new Set()
  const addRefs = (current) => {
    for (const [day, ref] of Object.entries(checkCurrent(current).days)) {
      referenced.add(`${ref.run}/${day}.json`)
    }
  }
  addRefs((await readJsonFile(join(sync, 'current.json'), 'current.json')).value)
  const entries = await listOutboxEntries(config)
  for (const entry of entries) {
    addRefs((await readJsonFile(join(entry.source, 'current.json'), 'current.json')).value)
  }
  const pending = await optionalJson(join(sync, 'pending.json'), 'pending.json')
  const pendingRuns = new Set()
  if (pending) {
    pendingRuns.add(assertSafeId(pending.id, 'pending id'))
    if (!isObject(pending.done ?? {})) throw new CanonError('invalid-pending')
    for (const [day, ref] of Object.entries(pending.done ?? {})) {
      if (!DAY.test(day) || !isObject(ref)) throw new CanonError('invalid-pending', day)
      referenced.add(`${assertSafeId(ref.run, 'run')}/${day}.json`)
    }
  }
  const cutoff = now.getTime() - minAgeDays * 86400000
  const counts = {
    runDirs: 0, files: 0, bytes: 0, referencedFiles: 0, referencedBytes: 0,
    pendingFiles: 0, pendingBytes: 0, candidateFiles: 0, candidateBytes: 0,
    recentFiles: 0, recentBytes: 0, skippedEntries: 0,
  }
  const candidateRuns = new Set(), present = new Set()
  const runs = join(sync, 'runs')
  const walk = async (root, run, prefix) => {
    for (const e of await readdir(root, { withFileTypes: true })) {
      const p = join(root, e.name)
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      if (e.isDirectory()) { await walk(p, run, rel); continue }
      if (!e.isFile()) { counts.skippedEntries++; continue }
      const info = await lstat(p)
      counts.files++; counts.bytes += info.size
      present.add(`${run}/${rel}`)
      if (referenced.has(`${run}/${rel}`)) {
        counts.referencedFiles++; counts.referencedBytes += info.size
      } else if (pendingRuns.has(run)) {
        counts.pendingFiles++; counts.pendingBytes += info.size
      } else if (info.mtimeMs < cutoff) {
        counts.candidateFiles++; counts.candidateBytes += info.size
        candidateRuns.add(run)
      } else { counts.recentFiles++; counts.recentBytes += info.size }
    }
  }
  if (await statOrNull(runs)) {
    for (const e of await readdir(runs, { withFileTypes: true })) {
      if (!e.isDirectory()) { counts.skippedEntries++; continue }
      counts.runDirs++
      await walk(join(runs, e.name), e.name, '')
    }
  }
  return {
    command: 'retention-dry-run', dryRun: true, minAgeDays,
    cutoff: new Date(cutoff).toISOString(),
    pending: Boolean(pending), outboxEntries: entries.length,
    referencedTotal: referenced.size,
    missingReferencedFiles: [...referenced].filter((r) => !present.has(r)).length,
    candidateRuns: candidateRuns.size, ...counts,
  }
}
