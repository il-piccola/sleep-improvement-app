import { durableWrite, syncDir, withLocalLock } from './durable.mjs'
// O-17 Phase 0: publish / restore / display-update / legacy backup.
//
// Source bundle (produced by a collector-side capture step, not by this code):
//   source/metadata.json          {codeCommit, collector, capturedAt}
//   source/current.json           Withings sync state, version 1:
//                                 {revision, from, days:{day:{run,day,hash}},
//                                  snapshot, contentHash, processedAt, ...}
//   source/status.json            sync status as captured
//   source/source-selection.json  {provider, from, ...}
//   source/raw/<run>/<day>.json   every day current.json references
//   source/snapshot/...           completed snapshot files, incl.
//                                 manifest.json and complete.json
//
// Canon layout under the backend root:
//   canon/withings/objects/sha256/<first2>/<semantic-hash>.json.gz
//   canon/withings/snapshots/<snapshot-id>/...
//   canon/withings/generations/<generation-id>/{manifest,current,source-selection}.json
//   canon/withings/checkpoints/YYYY/MM/<timestamp>-<revision>.json.gz
//   canon/withings/{current,status}.json        pointer + freshness (mutable)
//   backups/legacy/...
//
// Everything except pointer/status is immutable: an existing file is reused
// only when size and SHA-256 match, otherwise the run stops. Summaries and
// errors contain counts, sizes, IDs, hashes and times only — never bodies.
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { putImmutable, putImmutableFile, verifyStored } from './storage.mjs'
import {
  CanonError, assertSafeId, encodeJson, gunzip, gzipDeterministic, isCount, isHex64,
  isObject, isTime, parseJsonObject, requireString, safeErrorCode, semanticHash, sha256,
  sha256File, validateCanonPath,
} from './util.mjs'

export const POINTER = 'canon/withings/current.json'
export const STATUS = 'canon/withings/status.json'
const DAY = /^\d{4}-\d{2}-\d{2}$/

/** Deterministic, path-safe generation ID from revision + full content hash. */
export function generationIdFor(revision, contentHash) {
  assertSafeId(revision, 'revision')
  if (!isHex64(contentHash)) throw new CanonError('invalid-field', 'contentHash')
  return assertSafeId(`gen-${revision}-${contentHash}`, 'generationId')
}
export const objectPath = (h) => `canon/withings/objects/sha256/${h.slice(0, 2)}/${h}.json.gz`
export const generationDir = (id) => `canon/withings/generations/${id}`

async function readJsonBytes(path) {
  const bytes = await readFile(path)
  return { bytes, value: parseJsonObject(bytes, 'invalid-json', path) }
}

// Exported for the O-17 collector runners, which must verify a collector
// state / source bundle by exactly these rules, not a second copy of them.
export async function walkFiles(root, prefix = '') {
  const out = []
  for (const e of (await readdir(join(root, prefix), { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name))) {
    assertSafeId(e.name, 'snapshot file name')
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...await walkFiles(root, rel))
    else if (e.isFile()) out.push(rel)
    else throw new CanonError('unexpected-snapshot-entry', rel)
  }
  return out
}

export function checkSnapshotMarkers(files, snapshotId) {
  // files: Map name -> Buffer. Mirrors processor/snapshot.ts's core checks
  // (IDs agree, complete pins the manifest hash) without importing TS code.
  for (const name of ['manifest.json', 'complete.json']) {
    if (!files.has(name)) throw new CanonError('snapshot-incomplete', name)
  }
  const manifest = parseJsonObject(files.get('manifest.json'), 'invalid-json', 'snapshot manifest.json')
  const complete = parseJsonObject(files.get('complete.json'), 'invalid-json', 'snapshot complete.json')
  if (manifest.snapshotId !== snapshotId || complete.snapshotId !== snapshotId) {
    throw new CanonError('snapshot-id-mismatch', snapshotId)
  }
  // Required, not optional: complete.json must pin the manifest bytes.
  if (!isHex64(complete.manifestSha256) ||
      complete.manifestSha256 !== sha256(files.get('manifest.json'))) {
    throw new CanonError('snapshot-manifest-hash-mismatch', snapshotId)
  }
  if (complete.schemaVersion !== undefined && manifest.schemaVersion !== undefined &&
      complete.schemaVersion !== manifest.schemaVersion) {
    throw new CanonError('snapshot-schema-mismatch', snapshotId)
  }
  // Every dataset the inner manifest declares must be present as declared;
  // two marker files alone do not make a snapshot.
  if (manifest.datasets !== undefined) {
    if (!Array.isArray(manifest.datasets)) throw new CanonError('snapshot-incomplete', 'datasets')
    for (const dataset of manifest.datasets) {
      const bytes = isObject(dataset) ? files.get(dataset.path) : undefined
      if (!bytes || (dataset.byteLength !== undefined && bytes.length !== dataset.byteLength) ||
          (dataset.sha256 !== undefined && sha256(bytes) !== dataset.sha256)) {
        throw new CanonError('snapshot-incomplete', String(dataset?.path ?? 'dataset'))
      }
    }
  }
}

async function readSource(sourceDir) {
  const root = resolve(sourceDir)
  const metadata = (await readJsonBytes(join(root, 'metadata.json'))).value
  const current = await readJsonBytes(join(root, 'current.json'))
  const status = (await readJsonBytes(join(root, 'status.json'))).value
  const selection = await readJsonBytes(join(root, 'source-selection.json'))
  for (const k of ['codeCommit', 'collector', 'capturedAt']) requireString(metadata[k], k)
  if (!isTime(metadata.capturedAt)) throw new CanonError('invalid-field', 'capturedAt')
  const c = current.value
  if (c.version !== 1 || !isObject(c.days)) throw new CanonError('invalid-current')
  assertSafeId(c.revision, 'revision'); assertSafeId(c.snapshot, 'snapshot')
  requireString(c.from, 'from')
  if (!isTime(c.processedAt)) throw new CanonError('invalid-field', 'processedAt')
  if (!isHex64(c.contentHash)) throw new CanonError('invalid-field', 'contentHash')
  if (selection.value.provider !== 'withings') throw new CanonError('invalid-field', 'source-selection provider')
  if (status.snapshot !== undefined && status.snapshot !== null && status.snapshot !== c.snapshot) {
    throw new CanonError('status-snapshot-mismatch', c.snapshot)
  }

  const raw = []; const objects = new Map()
  for (const day of Object.keys(c.days).sort()) {
    const ref = c.days[day]
    if (!DAY.test(day) || !isObject(ref) || ref.day !== day || !isHex64(ref.hash)) {
      throw new CanonError('invalid-day-ref', day)
    }
    assertSafeId(ref.run, 'run')
    const bytes = await readFile(join(root, 'raw', ref.run, `${day}.json`))
    if (semanticHash(bytes) !== ref.hash) throw new CanonError('raw-semantic-hash-mismatch', day)
    const gz = gzipDeterministic(bytes)
    const entry = {
      day, run: ref.run, semanticHash: ref.hash, path: objectPath(ref.hash),
      rawBytes: bytes.length, rawSha256: sha256(bytes),
      gzipBytes: gz.length, gzipSha256: sha256(gz),
    }
    const prior = objects.get(ref.hash)
    // One semantic hash must mean one stored object; differing raw bytes for
    // the same hash (e.g. reformatting) stop the run instead of picking one.
    if (prior && prior.entry.rawSha256 !== entry.rawSha256) {
      throw new CanonError('raw-object-conflict', ref.hash)
    }
    if (!prior) objects.set(ref.hash, { entry, gz })
    raw.push(entry)
  }

  const snapshotFiles = new Map()
  for (const name of await walkFiles(join(root, 'snapshot'))) {
    snapshotFiles.set(name, await readFile(join(root, 'snapshot', ...name.split('/'))))
  }
  checkSnapshotMarkers(snapshotFiles, c.snapshot)
  return { metadata, current, status, selection, raw, objects, snapshotFiles }
}

export async function readPointer(backend) {
  const bytes = await backend.read(POINTER)
  if (!bytes) return null
  return parsePointer(bytes)
}

export function parsePointer(bytes) {
  const p = parseJsonObject(bytes, 'invalid-pointer')
  if (!Number.isSafeInteger(p.publication) || p.publication < 1 ||
      !isHex64(p.manifestSha256) ||
      (p.processedAt !== undefined && !isTime(p.processedAt))) {
    throw new CanonError('invalid-pointer')
  }
  assertSafeId(p.generationId, 'generationId')
  if (p.manifestPath !== `${generationDir(p.generationId)}/manifest.json`) {
    throw new CanonError('invalid-pointer', 'manifestPath')
  }
  if (['statusRevision', 'statusPath', 'statusSha256'].some((key) => key in p) &&
      (!Number.isSafeInteger(p.statusRevision) || p.statusRevision < 1 ||
       !isHex64(p.statusSha256) ||
       p.statusPath !== statusPathFor(p.generationId, p.statusRevision, p.statusSha256))) {
    throw new CanonError('invalid-pointer', 'status')
  }
  return p
}

const statusPathFor = (id, revision, hash) => `canon/withings/statuses/${id}/${revision}-${hash}.json`

export function pointerTuple(pointer) {
  const { publication, generationId, manifestSha256, statusRevision = 0,
    statusSha256 = null } = pointer
  return { publication, generationId, manifestSha256, statusRevision, statusSha256 }
}

export function assertMonotonic(previous, next) {
  if (!previous) return
  if (next.publication < previous.publication) throw new CanonError('publication-rollback')
  if (next.publication === previous.publication &&
      (next.generationId !== previous.generationId ||
       (previous.manifestSha256 && next.manifestSha256 !== previous.manifestSha256))) {
    throw new CanonError('publication-conflict')
  }
  const before = previous.statusRevision ?? 0
  const after = next.statusRevision ?? 0
  if (after < before) throw new CanonError('status-rollback')
  // Legacy mutable status carries no immutable revision or hash.
  if (after === before && (next.publication !== previous.publication ||
      next.generationId !== previous.generationId ||
      (previous.manifestSha256 && next.manifestSha256 !== previous.manifestSha256) ||
      (next.statusSha256 ?? null) !== (previous.statusSha256 ?? null))) {
    throw new CanonError('status-conflict')
  }
}

export async function readStatus(backend, pointer) {
  const path = pointer.statusPath ?? STATUS
  const bytes = await backend.read(path)
  if (!bytes && !pointer.statusPath) return null
  if (!bytes || (pointer.statusPath && sha256(bytes) !== pointer.statusSha256)) {
    throw new CanonError('status-hash-mismatch')
  }
  const status = parseJsonObject(bytes, 'invalid-status')
  if (status.publication !== pointer.publication || status.generationId !== pointer.generationId ||
      !isObject(status.sync) || (pointer.statusPath && status.statusRevision !== pointer.statusRevision)) {
    if (!pointer.statusPath) return null
    throw new CanonError('status-pointer-mismatch')
  }
  return status
}

export async function prepareStatus(backend, pointer, status, previous = pointer) {
  const statusRevision = (previous?.statusRevision ?? 0) + 1
  if (!Number.isSafeInteger(statusRevision)) throw new CanonError('status-revision-overflow')
  const bytes = encodeJson({ ...status, publication: pointer.publication,
    generationId: pointer.generationId, statusRevision })
  const statusSha256 = sha256(bytes)
  const statusPath = statusPathFor(pointer.generationId, statusRevision, statusSha256)
  const planned = { ...pointer, statusRevision, statusPath, statusSha256 }
  assertMonotonic(previous, planned)
  const statusMeta = await putImmutable(backend, statusPath, bytes)
  return { pointer: planned, bytes: encodeJson(planned), statusMeta }
}

/** Optional caller pin: any of publication / generationId / manifestSha256. */
function checkExpected(pointer, expected) {
  if (!expected) return
  if (expected.publication !== undefined &&
      (!Number.isInteger(expected.publication) || expected.publication < 1)) {
    throw new CanonError('invalid-field', 'expected publication')
  }
  if (expected.generationId !== undefined) assertSafeId(expected.generationId, 'expected generationId')
  if (expected.manifestSha256 !== undefined && !isHex64(expected.manifestSha256)) {
    throw new CanonError('invalid-field', 'expected manifestSha256')
  }
  for (const k of ['publication', 'generationId', 'manifestSha256', 'statusRevision', 'statusSha256']) {
    if (expected[k] !== undefined && (k === 'statusRevision' ? pointer[k] ?? 0 : pointer[k] ?? null) !== expected[k]) {
      throw new CanonError('expected-mismatch', k)
    }
  }
}

/**
 * Local exclusive publish lock (O_EXCL file in the work/state directory).
 * There is no Drive-wide lock: one publisher machine is an operational
 * rule, and this lock only serialises publishers on that machine. A lock
 * left by a crashed run is never stolen; remove it by hand after checking
 * that no publish is running.
 */
async function withPublishLock(dir, run) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'o17-publish.lock')
  let handle
  try { handle = await open(path, 'wx', 0o600) }
  catch (e) {
    if (e.code === 'EEXIST') throw new CanonError('publish-locked', path)
    throw e
  }
  try {
    await handle.writeFile(`${process.pid} ${new Date().toISOString()}\n`)
    return await run()
  } finally { await handle.close(); await rm(path, { force: true }) }
}

// -------------------------------------------------------------- publish ----
export async function publish(backend, sourceDir, { lockDir, prepareOnly = false, latest = null } = {}) {
  // The collector holds its own lock through preparation and commit.
  if (prepareOnly) return publishLocked(backend, sourceDir, { prepareOnly, latest })
  const dir = lockDir ?? backend.workDir ?? backend.root ?? tmpdir()
  return withPublishLock(resolve(dir), () => publishLocked(backend, sourceDir, { prepareOnly, latest }))
}

async function publishLocked(backend, sourceDir, { prepareOnly, latest }) {
  const s = await readSource(sourceDir)
  const c = s.current.value
  const generationId = generationIdFor(c.revision, c.contentHash)
  const dir = generationDir(generationId)
  const manifestPath = `${dir}/manifest.json`
  const previous = await readPointer(backend)
  if (previous) {
    // The pointed-to generation must be intact before anything is written:
    // a missing or hash-mismatched manifest stops the run instead of being
    // papered over with a replacement manifest/checkpoint.
    const bytes = await backend.read(previous.manifestPath)
    if (!bytes) throw new CanonError('missing', previous.manifestPath)
    if (sha256(bytes) !== previous.manifestSha256) {
      throw new CanonError('manifest-hash-mismatch', previous.generationId)
    }
    const previousManifest = parseJsonObject(bytes, 'invalid-manifest', previous.generationId)
    if (previousManifest.generationId !== previous.generationId) {
      throw new CanonError('invalid-manifest', previous.generationId)
    }
    if (previous.generationId !== generationId) {
      // processedAt is the source clock of the generation itself, unlike
      // capturedAt: a different generation that is not strictly newer is
      // an old (or same-instant conflicting) republication, never +1.
      const before = previous.processedAt ?? previousManifest.processedAt
      if (!isTime(before)) throw new CanonError('pointer-processed-at-missing', previous.generationId)
      if (Date.parse(c.processedAt) <= Date.parse(before)) {
        throw new CanonError('old-generation', generationId)
      }
    }
  }
  const publication = !previous ? 1
    : previous.generationId === generationId ? previous.publication
      : previous.publication + 1

  const snapshot = [...s.snapshotFiles].map(([name, bytes]) => ({
    name, path: validateCanonPath(`canon/withings/snapshots/${c.snapshot}/${name}`),
    bytes: bytes.length, sha256: sha256(bytes),
  }))
  const stateFiles = [
    { name: 'current.json', path: `${dir}/current.json`, bytes: s.current.bytes.length, sha256: sha256(s.current.bytes) },
    { name: 'source-selection.json', path: `${dir}/source-selection.json`, bytes: s.selection.bytes.length, sha256: sha256(s.selection.bytes) },
  ]
  const counts = {
    rawDays: s.raw.length, rawObjects: s.objects.size,
    rawBytes: s.raw.reduce((n, e) => n + e.rawBytes, 0),
    rawGzipBytes: [...s.objects.values()].reduce((n, o) => n + o.gz.length, 0),
    snapshotFiles: snapshot.length,
    snapshotBytes: snapshot.reduce((n, e) => n + e.bytes, 0),
  }
  const core = {
    version: 1, generationId, revision: c.revision, contentHash: c.contentHash,
    processedAt: c.processedAt,
    snapshotId: c.snapshot, codeCommit: s.metadata.codeCommit,
    collector: s.metadata.collector, raw: s.raw, snapshot, stateFiles, counts,
  }

  // A retry may carry a fresh capturedAt/status for the same generation.
  // If the manifest already exists and its core matches exactly, reuse it
  // (and its checkpoint) rather than rewriting immutable history.
  const existingBytes = await backend.read(manifestPath)
  let manifest = null
  if (existingBytes) {
    manifest = parseJsonObject(existingBytes, 'invalid-manifest', generationId)
    const existingCore = { ...manifest }; delete existingCore.capturedAt; delete existingCore.checkpoint
    if (JSON.stringify(existingCore) !== JSON.stringify(core)) {
      throw new CanonError('generation-conflict', generationId)
    }
  }

  let created = 0
  const put = async (path, bytes) => { if ((await putImmutable(backend, path, bytes)).created) created++ }
  for (const { entry, gz } of s.objects.values()) await put(entry.path, gz)
  // complete.json last within the snapshot.
  for (const f of [...snapshot.filter((f) => f.name !== 'complete.json'),
                   ...snapshot.filter((f) => f.name === 'complete.json')]) {
    await put(f.path, s.snapshotFiles.get(f.name))
  }
  await put(stateFiles[0].path, s.current.bytes)
  await put(stateFiles[1].path, s.selection.bytes)

  if (manifest) {
    await verifyStored(backend, validateCanonPath(manifest.checkpoint.path), manifest.checkpoint)
  } else {
    const at = new Date(s.metadata.capturedAt).toISOString()
    const stamp = at.replace(/[:.]/g, '-')
    const checkpointBytes = gzipDeterministic(encodeJson({
      current: c, status: s.status, sourceSelection: s.selection.value, metadata: s.metadata,
    }))
    const checkpoint = {
      path: `canon/withings/checkpoints/${at.slice(0, 4)}/${at.slice(5, 7)}/${stamp}-${c.revision}.json.gz`,
      bytes: checkpointBytes.length, sha256: sha256(checkpointBytes),
    }
    await put(checkpoint.path, checkpointBytes)
    manifest = { ...core, capturedAt: s.metadata.capturedAt, checkpoint }
    // Manifest last among generation data.
    await put(manifestPath, encodeJson(manifest))
  }

  const manifestBytes = await backend.read(manifestPath)
  if (!manifestBytes || sha256(manifestBytes) !== sha256(encodeJson(manifest))) {
    // Reused manifests were encoded the same way; any drift is a stop.
    if (!existingBytes || sha256(manifestBytes ?? '') !== sha256(existingBytes)) {
      throw new CanonError('manifest-readback-mismatch', generationId)
    }
  }
  const manifestSha256 = sha256(manifestBytes)
  if (previous?.generationId === generationId && previous.manifestSha256 !== manifestSha256) {
    throw new CanonError('generation-conflict', generationId)
  }
  const manifestMeta = await backend.stat(manifestPath)
  const pointer = {
    version: 1, publication, generationId, manifestPath,
    manifestFileId: manifestMeta?.id ?? null, manifestSha256,
    checkpoint: manifest.checkpoint.path, collector: s.metadata.collector,
    publishedAt: s.metadata.capturedAt, codeCommit: s.metadata.codeCommit,
    snapshotId: c.snapshot, revision: c.revision, contentHash: c.contentHash,
    processedAt: c.processedAt,
  }
  const status = {
    version: 1, publication, generationId, snapshotId: c.snapshot,
    collector: s.metadata.collector, codeCommit: s.metadata.codeCommit,
    capturedAt: s.metadata.capturedAt, publishedAt: s.metadata.capturedAt,
    processedAt: c.processedAt,
    checkpoint: manifest.checkpoint.path, sync: s.status,
  }
  if (latest?.contentHash === c.contentHash && latest.snapshotId === c.snapshot) {
    Object.assign(status, { capturedAt: latest.capturedAt, publishedAt: latest.capturedAt, sync: latest.sync })
  }
  const prepared = await prepareStatus(backend, pointer, status, previous)
  if (prepareOnly) return prepared
  const pointerMeta = await commitPointer(backend, prepared.bytes)
  return {
    publication, generationId, snapshotId: c.snapshot, revision: c.revision,
    contentHash: c.contentHash, manifestSha256, manifestFileId: pointer.manifestFileId,
    checkpoint: manifest.checkpoint.path, collector: s.metadata.collector,
    codeCommit: s.metadata.codeCommit, publishedAt: s.metadata.capturedAt,
    filesCreated: created, rootId: backend.rootId ?? null,
    pointerFileId: pointerMeta?.id ?? null, statusFileId: prepared.statusMeta?.meta?.id ?? null, ...counts,
  }
}

export async function commitPointer(backend, bytes) {
  const meta = await backend.update(POINTER, bytes)
  const back = await backend.read(POINTER)
  if (!back || sha256(back) !== sha256(bytes)) throw new CanonError('pointer-readback-mismatch')
  return meta
}

// -------------------------------------------------------------- restore ----
async function fetchVerified(backend, entry) {
  const bytes = await backend.read(validateCanonPath(entry.path))
  if (!bytes) throw new CanonError('missing', entry.path)
  if (bytes.length !== entry.bytes) throw new CanonError('size-mismatch', entry.path)
  if (sha256(bytes) !== entry.sha256) throw new CanonError('sha256-mismatch', entry.path)
  return bytes
}

async function writeOut(root, rel, bytes) {
  if (!root) return
  const p = join(root, ...rel.split('/'))
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, bytes, { flag: 'wx', mode: 0o600 }) // never overwrite
  const file = await open(p, 'r')
  try { await file.sync() } finally { await file.close() }
  await syncDir(dirname(p))
}

/**
 * Structural manifest validation, before any referenced file is trusted:
 * version, counts recomputed from the entries, no duplicate days/paths/
 * names, fixed state/snapshot/object/checkpoint paths, and every pointer
 * field that is present agreeing with the manifest.
 */
function validateManifest(m, pointer) {
  const bad = (detail) => { throw new CanonError('invalid-manifest', detail) }
  if (!isObject(m) || m.version !== 1 || m.generationId !== pointer.generationId ||
      generationIdFor(m.revision, m.contentHash) !== pointer.generationId ||
      (m.processedAt !== undefined && !isTime(m.processedAt)) || !isTime(m.capturedAt) ||
      !Array.isArray(m.raw) || !Array.isArray(m.snapshot) ||
      !Array.isArray(m.stateFiles) || !isObject(m.counts) || !isObject(m.checkpoint)) {
    bad(pointer.generationId)
  }
  assertSafeId(m.snapshotId, 'snapshotId')
  requireString(m.codeCommit, 'codeCommit'); requireString(m.collector, 'collector')
  const sized = (e) => isObject(e) && isCount(e.bytes) && isHex64(e.sha256)
  const unique = (values, label) => { if (new Set(values).size !== values.length) bad(label) }

  const dir = generationDir(m.generationId)
  unique(m.stateFiles.map((f) => f?.name), 'state names')
  if (m.stateFiles.length !== 2 || m.stateFiles.some((f) => !sized(f) ||
      !['current.json', 'source-selection.json'].includes(f.name) ||
      f.path !== `${dir}/${f.name}`)) bad('stateFiles')

  unique(m.snapshot.map((f) => f?.name), 'snapshot names')
  unique(m.snapshot.map((f) => f?.path), 'snapshot paths')
  for (const f of m.snapshot) {
    if (!sized(f) || f.path !== `canon/withings/snapshots/${m.snapshotId}/${f.name}`) {
      bad('snapshot path')
    }
    validateCanonPath(f.name)
  }
  for (const name of ['manifest.json', 'complete.json']) {
    if (!m.snapshot.some((f) => f.name === name)) bad('snapshot markers')
  }

  unique(m.raw.map((e) => e?.day), 'raw days')
  const objects = new Map()
  for (const e of m.raw) {
    if (!isObject(e) || !DAY.test(e.day ?? '') || !isHex64(e.semanticHash) ||
        e.path !== objectPath(e.semanticHash) || !isCount(e.rawBytes) ||
        !isCount(e.gzipBytes) || !isHex64(e.rawSha256) || !isHex64(e.gzipSha256)) {
      bad('raw entry')
    }
    assertSafeId(e.run, 'run')
    const prior = objects.get(e.semanticHash)
    if (prior && ['path', 'rawBytes', 'rawSha256', 'gzipBytes', 'gzipSha256']
      .some((k) => prior[k] !== e[k])) bad('raw object conflict')
    objects.set(e.semanticHash, e)
  }

  if (!sized(m.checkpoint) ||
      !/^canon\/withings\/checkpoints\/\d{4}\/\d{2}\/[^/]+$/.test(m.checkpoint.path ?? '') ||
      !m.checkpoint.path.endsWith(`-${m.revision}.json.gz`)) bad('checkpoint')
  validateCanonPath(m.checkpoint.path)

  const counts = {
    rawDays: m.raw.length, rawObjects: objects.size,
    rawBytes: m.raw.reduce((n, e) => n + e.rawBytes, 0),
    rawGzipBytes: [...objects.values()].reduce((n, e) => n + e.gzipBytes, 0),
    snapshotFiles: m.snapshot.length,
    snapshotBytes: m.snapshot.reduce((n, f) => n + f.bytes, 0),
  }
  if (Object.keys(m.counts).length !== Object.keys(counts).length ||
      Object.entries(counts).some(([k, v]) => m.counts[k] !== v)) bad('counts')

  for (const k of ['snapshotId', 'revision', 'contentHash', 'processedAt', 'collector', 'codeCommit']) {
    if (pointer[k] !== undefined && m[k] !== undefined && pointer[k] !== m[k]) bad(`pointer ${k}`)
  }
  if (pointer.checkpoint !== undefined && pointer.checkpoint !== m.checkpoint.path) {
    bad('pointer checkpoint')
  }
}

/** current/selection/checkpoint must describe exactly the manifest. */
function validateRestoredState(m, current, selection, checkpoint) {
  if (current.version !== 1 || !isObject(current.days) ||
      current.revision !== m.revision || current.contentHash !== m.contentHash ||
      current.snapshot !== m.snapshotId ||
      (m.processedAt !== undefined && current.processedAt !== m.processedAt) ||
      selection.provider !== 'withings') {
    throw new CanonError('current-manifest-mismatch')
  }
  const days = Object.keys(current.days)
  if (days.length !== m.raw.length || m.raw.some((e) => {
    const ref = current.days[e.day]
    return !isObject(ref) || ref.day !== e.day || ref.run !== e.run || ref.hash !== e.semanticHash
  })) throw new CanonError('manifest-current-mismatch', 'raw days')
  if (!isObject(checkpoint.status) || !isObject(checkpoint.metadata) ||
      JSON.stringify(checkpoint.current) !== JSON.stringify(current) ||
      JSON.stringify(checkpoint.sourceSelection) !== JSON.stringify(selection) ||
      checkpoint.metadata.collector !== m.collector ||
      checkpoint.metadata.codeCommit !== m.codeCommit ||
      checkpoint.metadata.capturedAt !== m.capturedAt ||
      (checkpoint.status.snapshot !== undefined && checkpoint.status.snapshot !== null &&
        checkpoint.status.snapshot !== m.snapshotId)) {
    throw new CanonError('checkpoint-mismatch', m.generationId)
  }
}

async function restoreInto(backend, root, { includeRaw, expected }) {
  const pointer = await readPointer(backend)
  if (!pointer) throw new CanonError('missing', POINTER)
  checkExpected(pointer, expected)
  const status = await readStatus(backend, pointer)
  if (pointer.manifestFileId) {
    const meta = await backend.stat(pointer.manifestPath)
    if (!meta) throw new CanonError('missing', pointer.manifestPath)
    if (meta.id && meta.id !== pointer.manifestFileId) {
      throw new CanonError('invalid-manifest', 'pointer manifestFileId')
    }
  }
  const manifestBytes = await backend.read(pointer.manifestPath)
  if (!manifestBytes) throw new CanonError('missing', pointer.manifestPath)
  if (sha256(manifestBytes) !== pointer.manifestSha256) {
    throw new CanonError('manifest-hash-mismatch', pointer.generationId)
  }
  const m = parseJsonObject(manifestBytes, 'invalid-manifest', pointer.generationId)
  validateManifest(m, pointer)

  const state = {}
  for (const f of m.stateFiles) state[f.name] = await fetchVerified(backend, f)
  const current = parseJsonObject(state['current.json'], 'invalid-json', 'current.json')
  const selection = parseJsonObject(state['source-selection.json'], 'invalid-json', 'source-selection.json')
  const checkpoint = parseJsonObject(gunzip(await fetchVerified(backend, m.checkpoint)),
    'invalid-json', 'checkpoint')
  validateRestoredState(m, current, selection, checkpoint)

  const snapshotFiles = new Map()
  for (const f of m.snapshot) snapshotFiles.set(f.name, await fetchVerified(backend, f))
  checkSnapshotMarkers(snapshotFiles, m.snapshotId)

  // Raw objects are always verified (size + gzip SHA-256, via the backend
  // checksum when it has one); bytes are only materialised when requested.
  const objects = new Map()
  for (const e of m.raw) {
    if (!DAY.test(e.day) || !isHex64(e.semanticHash) || e.path !== objectPath(e.semanticHash)) {
      throw new CanonError('invalid-manifest', 'raw entry')
    }
    assertSafeId(e.run, 'run')
    if (objects.has(e.semanticHash)) continue
    const gz = await fetchVerified(backend,
      { path: e.path, bytes: e.gzipBytes, sha256: e.gzipSha256 })
    if (includeRaw) objects.set(e.semanticHash, gz)
    else {
      // Hash-consistent is not usable: the object must decode to the
      // declared raw bytes and semantic hash even for a raw-free display.
      let bytes
      try { bytes = gunzip(gz) } catch { throw new CanonError('raw-gzip-invalid', e.day) }
      if (bytes.length !== e.rawBytes || sha256(bytes) !== e.rawSha256 ||
          semanticHash(bytes) !== e.semanticHash) {
        throw new CanonError('raw-file-hash-mismatch', e.day)
      }
      objects.set(e.semanticHash, null)
    }
  }

  const sync = 'server-data/withings/sync'
  await writeOut(root, 'server-data/withings/source-selection.json', state['source-selection.json'])
  await writeOut(root, `${sync}/current.json`, state['current.json'])
  await writeOut(root, `${sync}/status.json`, encodeJson(status?.sync ?? checkpoint.status))
  for (const [name, bytes] of snapshotFiles) {
    await writeOut(root, `${sync}/processed/snapshots/${m.snapshotId}/${name}`, bytes)
  }
  if (includeRaw) {
    for (const e of m.raw) {
      const bytes = gunzip(objects.get(e.semanticHash))
      if (bytes.length !== e.rawBytes || sha256(bytes) !== e.rawSha256) {
        throw new CanonError('raw-file-hash-mismatch', e.day)
      }
      if (semanticHash(bytes) !== e.semanticHash) {
        throw new CanonError('raw-semantic-hash-mismatch', e.day)
      }
      await writeOut(root, `${sync}/runs/${e.run}/${e.day}.json`, bytes)
    }
  }
  return {
    ...pointerTuple(pointer),
    snapshotId: m.snapshotId, revision: m.revision, contentHash: m.contentHash,
    manifestSha256: pointer.manifestSha256, checkpoint: m.checkpoint.path,
    collector: m.collector, codeCommit: m.codeCommit, capturedAt: m.capturedAt,
    publishedAt: pointer.publishedAt, includeRaw, ...m.counts,
  }
}

// A display restore already checks every referenced compressed raw object.
export function verifyGraph(backend, expected = null) {
  return restoreInto(backend, null, { includeRaw: false, expected })
}

/**
 * Restore into an absent destination via a staging sibling. An existing
 * destination — even an empty directory — is refused, never removed, so a
 * mistyped path or a racing restore cannot be silently replaced.
 */
export async function restore(backend, dest, { includeRaw = true, expected = null } = {}) {
  const target = resolve(dest)
  if (await lstat(target).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)))) {
    throw new CanonError('destination-exists', target)
  }
  await mkdir(dirname(target), { recursive: true })
  const staging = `${target}.staging-${randomUUID()}`
  try {
    await mkdir(staging, { mode: 0o700 })
    const summary = await restoreInto(backend, staging, { includeRaw, expected })
    await rename(staging, target)
    return summary
  } catch (e) { await rm(staging, { recursive: true, force: true }); throw e }
}

// -------------------------------------------------------- display update ----
const MARKER = 'o17-generation.json'
async function readJsonOr(path, fallback) {
  let bytes
  try { bytes = await readFile(path) }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e }
  return parseJsonObject(bytes, 'invalid-json', path)
}
async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true })
  await durableWrite(path, encodeJson(value))
}

export async function updateDisplay(backend, displayRoot, options = {}) {
  const root = resolve(displayRoot)
  await mkdir(root, { recursive: true, mode: 0o700 })
  return withLocalLock(join(root, 'display.lock'), () => new CanonError('display-locked'),
    () => updateDisplayLocked(backend, root, options))
}

async function updateDisplayLocked(backend, displayRoot, { includeRaw = false, force = false, expected = null } = {}) {
  const root = resolve(displayRoot)
  await mkdir(join(root, 'generations'), { recursive: true, mode: 0o700 })
  const statePath = join(root, 'state.json')
  const state = await readJsonOr(statePath, { version: 1, accepted: null, failedGenerations: {} })
  state.failedGenerations ??= {}

  // Reconcile with the symlink itself: a crash between switch and state
  // write must not make the accepted publication go backwards.
  let activeId = null
  try {
    const link = await readlink(join(root, 'active'))
    if (!/^generations\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(link)) {
      throw new CanonError('invalid-active-link')
    }
    activeId = link.split('/').at(-1)
    const marker = await readJsonOr(join(root, 'generations', activeId, MARKER), null)
    if (marker && (!state.accepted || marker.publication > state.accepted.publication ||
        (marker.statusRevision ?? 0) > (state.accepted.statusRevision ?? 0))) {
      state.accepted = pointerTuple(marker)
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e }

  const pointer = await readPointer(backend)
  if (!pointer) throw new CanonError('missing', POINTER)
  checkExpected(pointer, expected)
  const accepted = state.accepted
  assertMonotonic(accepted, pointer)
  if (accepted?.generationId === pointer.generationId && activeId === pointer.generationId) {
    const status = await readStatus(backend, pointer)
    if (status) {
      const activeRoot = join(root, 'generations', activeId)
      const markerPath = join(activeRoot, MARKER)
      const marker = await readJsonOr(markerPath, {})
      // Record the accepted revision first so a crash during freshness
      // replacement cannot admit a rolled-back status on the next run.
      await writeJsonAtomic(markerPath, { ...marker, ...pointerTuple(pointer) })
      await writeJsonAtomic(join(activeRoot, 'server-data', 'withings', 'sync', 'status.json'), status.sync)
    }
    state.accepted = pointerTuple(pointer)
    await writeJsonAtomic(statePath, state)
    return { changed: false, statusUpdated: Boolean(status), ...pointerTuple(pointer), snapshotId: pointer.snapshotId }
  }
  if (!force && state.failedGenerations[pointer.generationId]) {
    throw new CanonError('failed-generation', pointer.generationId)
  }

  const generationPath = join(root, 'generations', pointer.generationId)
  let summary
  try {
    const marker = await readJsonOr(join(generationPath, MARKER), null)
    if (marker?.generationId === pointer.generationId &&
        marker.manifestSha256 === pointer.manifestSha256) {
      const status = await readStatus(backend, pointer)
      summary = { ...marker, ...pointerTuple(pointer) }
      if (status) await writeJsonAtomic(join(generationPath, 'server-data', 'withings', 'sync', 'status.json'), status.sync)
      await writeJsonAtomic(join(generationPath, MARKER), summary)
    } else {
      if (await lstat(generationPath).catch(() => null)) {
        throw new CanonError('generation-dir-exists', pointer.generationId)
      }
      const staging = join(root, 'generations', `.staging-${randomUUID()}`)
      try {
        summary = await restore(backend, staging, {
          includeRaw,
          expected: pointerTuple(pointer),
        })
        await durableWrite(join(staging, MARKER), encodeJson(summary), { exclusive: true })
        await rename(staging, generationPath)
        await syncDir(dirname(generationPath))
      } catch (e) { await rm(staging, { recursive: true, force: true }); throw e }
    }
  } catch (e) {
    // Active is untouched; remember the failure so this generation is not
    // retried on every tick unless forced.
    state.failedGenerations[pointer.generationId] = {
      publication: pointer.publication, error: safeErrorCode(e), // code only, never a message
      failedAt: new Date().toISOString(),
    }
    await writeJsonAtomic(statePath, state)
    throw e
  }

  const tmpLink = join(root, `.active-${randomUUID()}`)
  await symlink(join('generations', pointer.generationId), tmpLink)
  await rename(tmpLink, join(root, 'active')) // atomic switch, same filesystem
  await syncDir(root)
  state.accepted = pointerTuple(pointer)
  delete state.failedGenerations[pointer.generationId]
  await writeJsonAtomic(statePath, state)
  return { changed: true, ...summary }
}

// ---------------------------------------------------------- legacy backup ----
/** Upload an archive + .sha256 immutably, read the archive back, verify it. */
export async function backupLegacy(backend, file, name, { workDir } = {}) {
  assertSafeId(name, 'legacy archive name')
  const path = `backups/legacy/${name}`
  // deferHash: the read-back below is the hash verification, so the archive
  // is downloaded once, and .sha256 is published only after it passes.
  const put = await putImmutableFile(backend, path, resolve(file), { deferHash: true })
  const dir = workDir ?? backend.workDir ?? tmpdir()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const back = join(dir, `legacy-verify-${randomUUID()}`)
  try {
    await backend.readTo(path, back)
    if ((await lstat(back)).size !== put.bytes || (await sha256File(back)) !== put.sha256) {
      throw new CanonError('legacy-readback-mismatch', name)
    }
  } finally { await rm(back, { force: true }) }
  await putImmutable(backend, `${path}.sha256`, Buffer.from(`${put.sha256}  ${name}\n`))
  return { path, sha256Path: `${path}.sha256`, bytes: put.bytes, sha256: put.sha256,
    fileId: put.meta?.id ?? null, created: put.created }
}
