// O-17 display updater (nashiri side): promoted snapshot -> display copy.
//
// The only input is the snapshot the publisher promoted AFTER the Drive
// read-back verification (scripts/o17-cutover/display.mjs). This module
// never reads the collector work area, any secret or Drive, and writes
// only under its own display root, so the display UID needs no Drive
// credential and nothing flows back to the collector. The older
// updateDisplay in o17-canon stays untouched for the yui tailnet path;
// it rewrites marker/status inside the active generation and never
// re-verifies a same-tuple active, which is why this entrance exists.
//
// Tuple spec, read from the publisher code (never guessed from IDs):
//   publication     >= 1; +1 only when the generation changes
//   generationId    gen-<revision>-<contentHash>; carries no order
//   manifestSha256  pins the generation manifest
//   statusRevision  previous + 1 on every publish, across publications
//                   too (prepareStatus); it never resets, legacy is 0
//   statusSha256    pins the immutable status object
// Acceptance is assertMonotonic plus pointerSha256: a lower publication
// or statusRevision is a rollback, the same publication/revision with
// different content is a conflict, and a new publication with a reset
// revision cannot occur from this publisher and is refused as a rollback.
// An intentional return to a past canon generation is NOT a normal
// update and has no flag here: it is a manual recovery (see README.md),
// done with the updater stopped so the accepted floor is changed
// deliberately, never by a timer.
//
// Every accepted tuple, status-only included, becomes a new immutable
// directory; `active` is switched by atomic symlink rename only after
// the whole directory verifies. A same-tuple active is hash-verified on
// every run and rebuilt under a fresh name when broken. Summaries and
// state carry counts, IDs, hashes and times only -- never bodies.
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, statfs, symlink } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { assertMonotonic, readPointer, readStatus, restore } from '../o17-canon/canon.mjs'
import { durableWrite, syncDir, withLocalLock } from '../o17-canon/durable.mjs'
import { LocalStorage } from '../o17-canon/storage.mjs'
import { CanonError, assertSafeId, encodeJson, isHex64, isObject, isTime, parseJsonObject, safeErrorCode, sha256File } from '../o17-canon/util.mjs'
import { currentSnapshot, verifySnapshot } from '../o17-cutover/display.mjs'

export const DISPLAY_MARKER = 'o17-display.json'
const GENERATION = /^(\d+)-(\d+)-([a-f0-9]{16})(?:-r[a-f0-9]{8})?$/
const TUPLE_KEYS = ['publication', 'generationId', 'manifestSha256', 'statusRevision', 'statusSha256']
export const DEFAULT_RESERVE_BYTES = 5 * 1024 ** 3
export const DEFAULT_KEEP = 3 // completed generations besides active

const statOrNull = (p) => lstat(p).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)))
const tupleOf = (v) => Object.fromEntries(TUPLE_KEYS.map((k) => [k, v[k] ?? (k === 'statusRevision' ? 0 : null)]))
const sameTuple = (a, b) => TUPLE_KEYS.every((k) => tupleOf(a)[k] === tupleOf(b)[k])

function checkAccepted(v) {
  if (!isObject(v) || !Number.isSafeInteger(v.publication) || v.publication < 1 ||
      !Number.isSafeInteger(v.statusRevision) || v.statusRevision < 0 ||
      !isHex64(v.manifestSha256) || !isHex64(v.pointerSha256) ||
      (v.statusSha256 !== null && !isHex64(v.statusSha256))) throw new CanonError('invalid-display-state')
  assertSafeId(v.generationId, 'generationId')
  return { ...tupleOf(v), pointerSha256: v.pointerSha256 }
}

/** Entry types before any file is opened: no symlink, no special file,
 * no unsafe name anywhere under the snapshot, and the resolved snapshot
 * stays inside the resolved snapshot root. */
async function validateSnapshotTree(root, snapshot) {
  const [realRoot, realSnapshot] = await Promise.all([realpath(root), realpath(snapshot)])
  if (realSnapshot !== realRoot && !realSnapshot.startsWith(realRoot + sep)) {
    throw new CanonError('snapshot-outside-root')
  }
  const walk = async (dir) => {
    for (const name of (await readdir(dir)).sort()) {
      assertSafeId(name, 'snapshot entry')
      const path = join(dir, name)
      const info = await lstat(path)
      if (info.isDirectory()) await walk(path)
      else if (!info.isFile()) throw new CanonError('unexpected-snapshot-entry', name)
    }
  }
  await walk(snapshot)
}

async function readSnapshot(root) {
  const path = await currentSnapshot(root) // exact relative link, real directory
  await validateSnapshotTree(root, path)
  const verified = await verifySnapshot(path) // record = graph, every hash, no extra file
  const record = parseJsonObject(await readFile(join(path, 'record.json')), 'invalid-snapshot-record')
  const backend = new LocalStorage(path)
  const pointer = await readPointer(backend)
  const status = pointer ? await readStatus(backend, pointer) : null
  return { path, ...verified, promotedAt: record.promotedAt, sync: status?.sync ?? null,
    bytes: verified.files.reduce((n, f) => n + f.bytes, 0) }
}

/** Monitoring values that keep a sync failure visible next to a publish
 * success: sync attempt/success/failure count come from the published
 * status (o17Monitor is written by the collector runner; older snapshots
 * simply lack it), publish time is the snapshot promotion, and the
 * snapshot and display tuples are recorded separately. */
function monitorOf(snapshot, displayTuple) {
  const sync = isObject(snapshot.sync) ? snapshot.sync : {}
  const m = isObject(sync.o17Monitor) ? sync.o17Monitor : {}
  const time = (v) => (isTime(v) ? v : null)
  const code = (v) => (typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,127}$/.test(v) ? v : null)
  return {
    syncState: code(sync.state), syncError: code(sync.error),
    lastSyncAttemptAt: time(m.lastAttemptAt) ?? time(sync.lastAttemptAt),
    lastSyncSuccessAt: time(m.lastSuccessAt) ?? time(sync.lastFetchSuccessAt),
    consecutiveSyncFailures: Number.isSafeInteger(m.consecutiveFailures) ? m.consecutiveFailures : null,
    syncProcessedAt: time(sync.processedAt),
    lastPublishPromotedAt: time(snapshot.promotedAt),
    snapshot: { ...tupleOf(snapshot), pointerSha256: snapshot.pointerSha256 },
    display: displayTuple,
  }
}

async function listFiles(root, prefix = '') {
  const out = []
  for (const name of (await readdir(join(root, prefix))).sort()) {
    assertSafeId(name, 'display entry')
    const rel = prefix ? `${prefix}/${name}` : name
    const info = await lstat(join(root, rel))
    if (info.isDirectory()) out.push(...await listFiles(root, rel))
    else if (info.isFile()) out.push({ path: rel, bytes: info.size })
    else throw new CanonError('unexpected-display-entry', rel)
  }
  return out
}

/** A completed generation, fully re-hashed, or null when anything at all
 * is off (missing, extra, resized, rehashed, unsafe). */
async function verifyGeneration(path) {
  try {
    const marker = parseJsonObject(await readFile(join(path, DISPLAY_MARKER)), 'invalid-display-marker')
    const accepted = checkAccepted(marker)
    if (!Array.isArray(marker.files)) return null
    const actual = (await listFiles(path)).filter((f) => f.path !== DISPLAY_MARKER)
    if (JSON.stringify(actual.map((f) => [f.path, f.bytes])) !==
        JSON.stringify(marker.files.map((f) => [f.path, f.bytes]))) return null
    for (const f of marker.files) {
      if (!isHex64(f.sha256) || (await sha256File(join(path, ...f.path.split('/')))) !== f.sha256) return null
    }
    return accepted
  } catch { return null }
}

async function readState(root) {
  const bytes = await readFile(join(root, 'state.json')).catch((e) => {
    if (e.code === 'ENOENT') return null
    throw e
  })
  if (!bytes) return { version: 1, accepted: null, lastCheckOkAt: null, lastPromotedAt: null, lagging: false }
  const state = parseJsonObject(bytes, 'invalid-display-state')
  if (state.accepted) state.accepted = checkAccepted(state.accepted)
  return state
}
const writeState = (root, state) => durableWrite(join(root, 'state.json'), encodeJson(state))

async function activeGeneration(root) {
  const link = await readlink(join(root, 'active')).catch((e) => {
    if (e.code === 'ENOENT') return null
    throw e
  })
  if (!link) return null
  const name = link.startsWith('generations/') ? link.slice('generations/'.length) : ''
  if (!GENERATION.test(name)) throw new CanonError('invalid-active-link')
  const path = join(root, 'generations', name)
  // The marker alone still names the accepted floor when a data file is
  // broken: switch, crash before the state write, then corruption must
  // not let an older snapshot back in.
  const marker = await readFile(join(path, DISPLAY_MARKER))
    .then((b) => checkAccepted(parseJsonObject(b, 'invalid-display-marker'))).catch(() => null)
  return { name, marker, accepted: await verifyGeneration(path) }
}

/** Give up the display update before the collector loses its headroom:
 * one staging copy plus the reserve must fit, in bytes and inodes. */
async function checkCapacity(root, snapshot, reserveBytes, deps) {
  const fs = await (deps.statfs ?? statfs)(root)
  const free = Number(fs.bavail) * Number(fs.bsize)
  const inodes = Number(fs.ffree)
  if (free < snapshot.bytes + reserveBytes ||
      (inodes > 0 && inodes < snapshot.files.length + 1024)) {
    throw new CanonError('display-capacity', `${free} free, ${snapshot.bytes} + ${reserveBytes} needed`)
  }
}

/** The API runs as another UID in the display group: restore writes
 * owner-only files, so group read is set explicitly on every inode
 * (setgid directories keep the group the operator put on the root).
 * Without a shared group this changes nothing for other users. */
async function normalizeModes(root) {
  const walk = async (dir) => {
    await chmod(dir, 0o2750)
    for (const name of await readdir(dir)) {
      const path = join(dir, name)
      const info = await lstat(path)
      if (info.isDirectory()) await walk(path)
      else if (info.isFile()) await chmod(path, 0o640)
    }
  }
  await walk(root)
}

async function build(root, snapshot) {
  const generations = join(root, 'generations')
  const base = `${snapshot.publication}-${snapshot.statusRevision}-${snapshot.pointerSha256.slice(0, 16)}`
  // A verified directory for this exact pointer (crash after rename,
  // before the switch) is reused; a broken one is never repaired in place.
  if ((await verifyGeneration(join(generations, base)))?.pointerSha256 === snapshot.pointerSha256) return base
  const staging = join(generations, `.build-${randomUUID()}`)
  try {
    await restore(new LocalStorage(snapshot.path), staging,
      { includeRaw: false, expected: tupleOf(snapshot) })
    const files = []
    for (const f of await listFiles(staging)) {
      files.push({ ...f, sha256: await sha256File(join(staging, ...f.path.split('/'))) })
    }
    await durableWrite(join(staging, DISPLAY_MARKER),
      encodeJson({ ...tupleOf(snapshot), pointerSha256: snapshot.pointerSha256, files }), { exclusive: true })
    await normalizeModes(staging)
    if ((await verifyGeneration(staging))?.pointerSha256 !== snapshot.pointerSha256) {
      throw new CanonError('display-build-unverified')
    }
    const name = (await statOrNull(join(generations, base)))
      ? `${base}-r${randomUUID().replaceAll('-', '').slice(0, 8)}` : base
    await rename(staging, join(generations, name))
    await syncDir(generations)
    return name
  } catch (e) { await rm(staging, { recursive: true, force: true }); throw e }
}

/** Retention: active plus `keep` completed generations. Deletion is
 * confined to format-matching directories in this root, never active,
 * and only once they have been retired for minAgeMs -- a request that pinned a
 * generation by realpath is long finished by then (the age guard, not
 * the count, is the reader protection). Stale staging goes the same way. */
async function prune(root, activeName, { keep, minAgeMs, now, retired = {} }) {
  const generations = join(root, 'generations')
  const entries = []
  for (const name of await readdir(generations)) {
    const info = await statOrNull(join(generations, name))
    if (!info?.isDirectory()) continue
    const match = GENERATION.exec(name)
    if (match) entries.push({ name, revision: Number(match[2]), mtimeMs: info.mtimeMs })
    else if (name.startsWith('.build-') && now - info.mtimeMs > minAgeMs) {
      await rm(join(generations, name), { recursive: true, force: true })
    }
  }
  entries.sort((a, b) => b.revision - a.revision || b.mtimeMs - a.mtimeMs)
  // The guard runs from when a generation stopped being active, recorded
  // in state -- creation mtime would let a long-active generation be
  // deleted under a request that just pinned it.
  const next = {}
  for (const e of entries) {
    if (e.name !== activeName) next[e.name] = isTime(retired[e.name]) ? retired[e.name] : new Date(now).toISOString()
  }
  let kept = 0, removed = 0
  for (const e of entries) {
    if (e.name === activeName || kept < keep) { if (e.name !== activeName) kept++; continue }
    if (now - Date.parse(next[e.name]) <= minAgeMs) continue
    await rm(join(generations, e.name), { recursive: true, force: true })
    delete next[e.name]
    removed++
  }
  if (removed) await syncDir(generations)
  return { removed, retired: next }
}

export async function updateDisplayFromSnapshot({
  snapshotRoot, displayRoot, keep = DEFAULT_KEEP, reserveBytes = DEFAULT_RESERVE_BYTES,
  maxPasses = 3, minPruneAgeMs = 3600000, deps = {},
} = {}) {
  if (!snapshotRoot || !displayRoot) throw new CanonError('display-paths-required')
  if (!Number.isSafeInteger(keep) || keep < 1 || !Number.isSafeInteger(maxPasses) || maxPasses < 1 ||
      !Number.isFinite(reserveBytes) || reserveBytes < 0) throw new CanonError('invalid-display-option')
  const root = resolve(displayRoot)
  const snapshots = resolve(snapshotRoot)
  await mkdir(join(root, 'generations'), { recursive: true, mode: 0o2750 })
  await chmod(root, 0o2750); await chmod(join(root, 'generations'), 0o2750)
  return withLocalLock(join(root, 'display.lock'), () => new CanonError('display-locked'), async () => {
    const now = () => deps.now?.() ?? new Date()
    const state = await readState(root)
    try {
      let result = null
      for (let pass = 1; pass <= maxPasses; pass++) {
        let snapshot
        try { snapshot = await readSnapshot(snapshots) }
        catch (e) {
          // The generation current pointed at vanished mid-read: active
          // stays, and the pass restarts from the current current.
          if (e.code === 'ENOENT' && pass < maxPasses) continue
          throw e
        }
        const active = await activeGeneration(root)
        // Crash between the switch and the state write: a verified active
        // ahead of the recorded floor is the floor. A broken or older
        // active never lowers it.
        if (active?.marker) {
          try {
            assertMonotonic(state.accepted, active.marker)
            if (!state.accepted || !sameTuple(state.accepted, active.marker) ||
                state.accepted.pointerSha256 === active.marker.pointerSha256) {
              state.accepted = active.marker
            }
          } catch { /* active is behind the floor; the floor stands */ }
        }
        assertMonotonic(state.accepted, snapshot)
        if (state.accepted && sameTuple(state.accepted, snapshot) &&
            state.accepted.pointerSha256 !== snapshot.pointerSha256) {
          throw new CanonError('pointer-conflict')
        }
        let changed = false, name = active?.name ?? null
        if (active?.accepted?.pointerSha256 !== snapshot.pointerSha256) {
          // Reclaim first: stale staging or retired generations must not
          // be the reason the capacity check keeps failing.
          state.retired = (await prune(root, active?.name ?? null,
            { keep, minAgeMs: minPruneAgeMs, now: now().getTime(), retired: state.retired })).retired
          await checkCapacity(root, snapshot, reserveBytes, deps)
          name = await build(root, snapshot)
          const tmp = join(root, `.active-${randomUUID()}`)
          await symlink(join('generations', name), tmp)
          await rename(tmp, join(root, 'active')) // atomic, same filesystem
          await syncDir(root)
          changed = true
          state.lastPromotedAt = now().toISOString()
        }
        state.accepted = { ...tupleOf(snapshot), pointerSha256: snapshot.pointerSha256 }
        state.activeName = name
        state.lastCheckOkAt = now().toISOString()
        state.monitor = monitorOf(snapshot, state.accepted)
        delete state.lastError
        await deps.afterPass?.(pass) // tests: a promotion landing mid-run
        // End-of-run reconciliation: OnSuccess is only a notification, so
        // a generation promoted while this run worked is picked up here,
        // bounded; past the bound the lag is recorded, not hidden.
        const current = await currentSnapshot(snapshots).catch(() => null)
        const seen = current
          ? parseJsonObject(await readFile(join(current, 'record.json')).catch(() => Buffer.from('{}')),
              'invalid-snapshot-record').pointerSha256
          : null
        state.lagging = Boolean(seen && seen !== snapshot.pointerSha256)
        await writeState(root, state)
        result = { changed, passes: pass, lagging: state.lagging, activeName: name,
          ...state.accepted, monitor: state.monitor }
        if (!state.lagging) break
      }
      const pruned = await prune(root, result.activeName,
        { keep, minAgeMs: minPruneAgeMs, now: now().getTime(), retired: state.retired })
      result.pruned = pruned.removed
      state.retired = pruned.retired
      await writeState(root, state)
      return result
    } catch (e) {
      state.lastError = { code: safeErrorCode(e), at: now().toISOString() }
      await writeState(root, state).catch(() => {})
      throw e
    }
  })
}
