// O-17 Phase 2 collector runner tests: synthetic state only, injected sync
// and transport. No Withings, no Drive, no tokens, no health data.
// The incremental-sync fixture with the real syncOnce is
// tests/o17-collector-sync.test.ts.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  collectorConfig, createOutboxEntry, issueOneShot, listOutboxEntries, retentionDryRun, setPeriodic,
  runDisplayUpdate, runPublish, runSync, verifyCollector,
} from '../scripts/o17-collector/collector.mjs'
import { semanticHash, sha256 } from '../scripts/o17-canon/util.mjs'

import { LocalStorage } from '../scripts/o17-canon/storage.mjs'
import { readPointer, readStatus } from '../scripts/o17-canon/canon.mjs'
import { enableFixturePeriodic, execNodeFixture, fakeDrive, pointerAt } from './o17-phase3-fixtures.mjs'

const json = (v) => Buffer.from(JSON.stringify(v, null, 2))
const exists = (p) => stat(p).then(() => true, () => false)
async function put(root, rel, bytes) {
  const p = join(root, ...rel.split('/'))
  await mkdir(join(p, '..'), { recursive: true })
  await writeFile(p, bytes)
  return p
}

/** One complete synthetic collector state under <dataDir>/withings. */
async function makeState(dataDir, {
  revision = 'rev1', processedAt = '2026-12-16T01:00:00.000Z', value = 1,
  snapshot = `snap-${revision}`, contentHash = sha256(`content-${value}`),
  days: dayList = ['2026-12-14', '2026-12-15'],
} = {}) {
  const sync = join(dataDir, 'withings', 'sync')
  const days = {}
  for (const day of dayList) {
    const bytes = json({ summary: [{ day, value }], detail: {}, activity: {} })
    await put(sync, `runs/run-${revision}/${day}.json`, bytes)
    days[day] = { run: `run-${revision}`, day, hash: semanticHash(bytes) }
  }
  const manifest = json({ snapshotId: snapshot, schemaVersion: 1, datasets: [] })
  const snap = join(sync, 'processed', 'snapshots', snapshot)
  await put(snap, 'manifest.json', manifest)
  await put(snap, 'data.json', json({ synthetic: value }))
  await put(snap, 'complete.json',
    json({ snapshotId: snapshot, schemaVersion: 1, manifestSha256: sha256(manifest) }))
  await put(sync, 'current.json', json({
    version: 1, revision, account: 'synthetic', from: dayList[0], days, cursor: 10,
    reconcileIndex: 0, snapshot, contentHash, processedAt, latestMeasurementAt: null,
  }))
  await put(sync, 'status.json', json({
    state: 'ready', processedAt, lastFetchSuccessAt: processedAt,
    pendingDays: 0, snapshot,
  }))
  await put(join(dataDir, 'withings'), 'source-selection.json',
    json({ provider: 'withings', from: dayList[0] }))
  return { revision, snapshot, contentHash, processedAt }
}

async function setup(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'o17-collector-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = collectorConfig({
    dataDir: join(root, 'collector', 'server-data'),
    secretsDir: join(root, 'fixture-secrets'),
    outboxDir: join(root, 'collector', 'outbox'),
    canonTreeDir: join(root, 'collector', 'canon-tree'),
    displayDir: join(root, 'display'),
    collector: 'fixture', codeCommit: 'fixture-commit', enabled: false,
    ...overrides,
  }, {})
  return { root, config }
}

test('guard: without SLEEP_COMPASS_COLLECTOR_ENABLED=1 nothing syncs or deploys', async (t) => {
  const { config } = await setup(t)
  await makeState(config.dataDir)
  let called = false
  await assert.rejects(runSync(config, { executeSync: async () => { called = true } }),
    /collector-disabled/)
  assert.equal(called, false)
  assert.equal(await exists(config.outboxDir), false) // refused before any write
  await createOutboxEntry(config)
  await assert.rejects(runPublish(config, {}, { transport: async () => { called = true } }),
    /collector-disabled/)
  assert.equal(called, false)
  // Config reads the guard from the environment, exactly "1" only.
  assert.equal(collectorConfig({}, { SLEEP_COMPASS_COLLECTOR_ENABLED: '1' }).enabled, true)
  for (const v of ['0', 'true', '', 'yes']) {
    assert.equal(collectorConfig({}, { SLEEP_COMPASS_COLLECTOR_ENABLED: v }).enabled, false)
  }
})

test('config: environment names and data-dir-derived defaults', async (t) => {
  const { root } = await setup(t)
  const c = collectorConfig({}, {
    HEALTH_IMPORT_DATA_DIR: join(root, 'collector', 'server-data'),
    SLEEP_COMPASS_WITHINGS_SECRETS_DIR: join(root, 'secrets'),
    SLEEP_COMPASS_OUTBOX_MAX_BYTES: '1234',
  })
  assert.equal(c.secretsDir, join(root, 'secrets'))
  assert.equal(c.outboxDir, join(root, 'collector', 'outbox'))
  assert.equal(c.canonTreeDir, join(root, 'collector', 'canon-tree'))
  assert.equal(c.outboxMaxBytes, 1234)
  assert.throws(() => collectorConfig({ outboxMaxBytes: 0 }, {}), /invalid-field/)
})

test('verify, capture, publish dry-run, local publish, display update', async (t) => {
  const { config } = await setup(t)
  const state = await makeState(config.dataDir)
  const verified = await verifyCollector(config)
  assert.equal(verified.ok, true)
  assert.deepEqual([verified.rawDays, verified.rawObjects, verified.snapshotFiles,
    verified.pending], [2, 2, 3, false])
  assert.equal(verified.contentHash, state.contentHash)
  assert.match(verified.rawSha256, /^[a-f0-9]{64}$/)

  const entry = await createOutboxEntry(config)
  assert.equal(entry.created, true)
  assert.equal((await createOutboxEntry(config)).created, false) // same state, one entry

  // Dry-run against an uninitialised tree: reports, writes nothing.
  const dry = await runPublish(config, { dryRun: true })
  assert.deepEqual([dry.treeInitialized, dry.sameGeneration, dry.nextPublication,
    dry.newRawObjects, dry.newSnapshotFiles, dry.newGenerationFiles,
    dry.checkpointToCreate], [false, false, 1, 2, 3, 3, true])
  assert.equal(dry.estimatedNewFiles, 9)
  assert.equal(await exists(config.canonTreeDir), false)
  await assert.rejects(runPublish(config, { localOnly: true }), /canon-tree-not-initialized/)

  const published = await runPublish(config, { localOnly: true, allowEmptyTree: true })
  assert.equal(published.publication, 1)
  assert.equal(published.outboxEntriesRetained, 1) // Drive does not hold it yet
  const again = await runPublish(config, { dryRun: true })
  assert.deepEqual([again.sameGeneration, again.sameContent, again.estimatedNewFiles,
    again.nextPublication], [true, true, 0, 1])

  const shown = await runDisplayUpdate(config, { tree: config.canonTreeDir })
  assert.deepEqual([shown.changed, shown.publication], [true, 1])
  assert.equal((await runDisplayUpdate(config, { tree: config.canonTreeDir })).changed, false)
})

test('verify refuses tampered raw and an incomplete snapshot', async (t) => {
  const { config } = await setup(t)
  await makeState(config.dataDir)
  const raw = join(config.dataDir, 'withings', 'sync', 'runs', 'run-rev1', '2026-12-15.json')
  await writeFile(raw, json({ summary: [], detail: {}, activity: {} }))
  await assert.rejects(verifyCollector(config), /raw-semantic-hash-mismatch/)
  await makeState(config.dataDir)
  await rm(join(config.dataDir, 'withings', 'sync', 'processed', 'snapshots',
    'snap-rev1', 'complete.json'))
  await assert.rejects(verifyCollector(config), /snapshot-incomplete/)
})

test('deploy clears the outbox only after success; unchanged sync is status-only', async (t) => {
  const { config } = await setup(t, { enabled: true })
  const first = await makeState(config.dataDir)
  await createOutboxEntry(config)
  const { drive, deps } = fakeDrive(config)
  drive.fail = 'before'
  await assert.rejects(runPublish(config, { allowEmptyTree: true }, deps), /synthetic-interruption/)
  assert.equal((await listOutboxEntries(config)).length, 1)
  await assert.rejects(runSync(config, { executeSync: async () => assert.fail() }), /publish-recovery-required/)
  const pinned = await pointerAt(config)
  drive.fail = null
  const deployed = await runPublish({ ...config }, {}, deps)
  assert.equal(deployed.publication, 1)
  assert.deepEqual(drive.pointer, pinned)
  assert.equal(drive.writes, 2)
  assert.equal((await listOutboxEntries(config)).length, 0)
  await enableFixturePeriodic(config)
  assert.ok(await exists(join(config.outboxDir, 'published.json')))

  // Next sync commits a new revision with identical content and snapshot:
  // no new bundle, only freshness, and publish updates status alone.
  const later = '2026-12-16T01:10:00.000Z'
  const synced = await runSync(config, {
    executeSync: async () => {
      await makeState(config.dataDir, {
        revision: 'rev2', processedAt: later, value: 1,
        snapshot: first.snapshot, contentHash: first.contentHash,
      })
      return { committed: true, fetched: 3, remaining: 0, contentChanged: false }
    },
  })
  assert.deepEqual([synced.bundleCreated, synced.reason], [false, 'unchanged'])
  const dry = await runPublish(config, { dryRun: true })
  assert.deepEqual([dry.statusOnlyPending, dry.statusMatchesGeneration], [true, true])
  const statusOnly = await runPublish(config, {}, deps)
  assert.deepEqual([statusOnly.statusOnly, statusOnly.publication], [true, 1])
  const backend = new LocalStorage(config.canonTreeDir)
  const pointer = await readPointer(backend)
  const status = await readStatus(backend, pointer)
  assert.equal(pointer.statusRevision, 2)
  assert.equal(status.sync.processedAt, later)
  assert.equal(status.publication, 1)
  assert.equal(await exists(join(config.outboxDir, 'status-latest.json')), false)
  assert.equal((await runPublish(config, {}, deps)).reason, 'outbox-empty')
})

test('sync stops at the outbox capacity and on an uncommitted sync makes no bundle', async (t) => {
  const { config } = await setup(t, { enabled: true })
  await makeState(config.dataDir)
  await createOutboxEntry(config)
  const { deps } = fakeDrive(config)
  await runPublish(config, { allowEmptyTree: true }, deps)
  await enableFixturePeriodic(config)
  const uncommitted = await runSync(config, {
    executeSync: async () => ({ committed: false, fetched: 7, remaining: 5 }),
  })
  assert.deepEqual([uncommitted.bundleCreated, uncommitted.reason], [false, 'not-committed'])
  assert.equal((await listOutboxEntries(config)).length, 0)

  await makeState(config.dataDir, { revision: 'rev2', processedAt: '2026-12-16T02:00:00.000Z' })
  await createOutboxEntry(config)
  let called = false
  await assert.rejects(runSync({ ...config, outboxMaxBytes: 1 },
    { executeSync: async () => { called = true } }), /outbox-full/)
  assert.equal(called, false) // stopped before Withings, bundle kept
  assert.equal((await listOutboxEntries(config)).length, 1)
})

test('retention dry-run never candidates referenced, pending or outbox files', async (t) => {
  const { config } = await setup(t)
  const sync = join(config.dataDir, 'withings', 'sync')
  await makeState(config.dataDir) // rev1, run-rev1
  await createOutboxEntry(config) // outbox now references run-rev1
  await makeState(config.dataDir, {
    revision: 'rev2', processedAt: '2026-12-16T02:00:00.000Z', value: 2,
  }) // current references run-rev2 only
  await put(sync, 'runs/run-old/2026-12-01.json', json({ old: true }))
  await put(sync, 'runs/run-old/normalized-input.json', json({ old: true }))
  await put(sync, 'runs/run-rev2/delta-0.json', json({ work: true }))
  await put(sync, 'runs/run-new/2026-12-16.json', json({ recent: true }))
  await put(sync, 'runs/run-pending/2026-12-16.json', json({ pending: true }))
  await put(sync, 'pending.json', json({
    version: 1, id: 'run-pending', base: 'rev2', account: 'synthetic',
    from: '2026-12-14', days: ['2026-12-16'], done: {}, cursor: 10,
    reconcileIndex: 0, started: 0,
  }))
  const old = new Date('2026-12-01T00:00:00.000Z')
  for (const rel of [
    'runs/run-rev1/2026-12-14.json', 'runs/run-rev1/2026-12-15.json',
    'runs/run-rev2/2026-12-14.json', 'runs/run-rev2/2026-12-15.json',
    'runs/run-rev2/delta-0.json', 'runs/run-old/2026-12-01.json',
    'runs/run-old/normalized-input.json', 'runs/run-pending/2026-12-16.json',
  ]) await utimes(join(sync, ...rel.split('/')), old, old)

  const report = await retentionDryRun(config, { now: new Date('2026-12-16T12:00:00.000Z') })
  assert.equal(report.dryRun, true)
  assert.equal(report.pending, true)
  assert.equal(report.outboxEntries, 1)
  assert.equal(report.referencedFiles, 4) // current 2 + outbox-only 2, all old, all kept
  assert.equal(report.missingReferencedFiles, 0)
  assert.equal(report.pendingFiles, 1)
  // Candidates: the two run-old files and the unreferenced work file in a
  // referenced run. Nothing referenced or pending, whatever the age.
  assert.equal(report.candidateFiles, 3)
  assert.equal(report.candidateRuns, 2)
  assert.ok(report.candidateBytes > 0)
  assert.equal(report.recentFiles, 1)
  assert.equal(report.files, 9)
  // Dry-run means dry: everything is still there.
  assert.ok(await exists(join(sync, 'runs', 'run-old', '2026-12-01.json')))
})

test('CLI verify and retention dry-run print one JSON object; sync is guarded', async (t) => {
  const { config } = await setup(t)
  await makeState(config.dataDir)
  const cli = new URL('../scripts/o17-collector.mjs', import.meta.url).pathname
  const env = {
    ...process.env, HEALTH_IMPORT_DATA_DIR: config.dataDir,
    SLEEP_COMPASS_OUTBOX_DIR: config.outboxDir, SLEEP_COMPASS_COLLECTOR_ENABLED: '0',
  }
  const verified = JSON.parse((await execNodeFixture([cli, 'verify'], { env })).stdout)
  assert.deepEqual([verified.command, verified.rawDays], ['verify', 2])
  const retention = JSON.parse(
    (await execNodeFixture([cli, 'retention-dry-run'], { env })).stdout)
  assert.equal(retention.candidateFiles, 0)
  await assert.rejects(execNodeFixture([cli, 'sync'], { env }),
    (e) => JSON.parse(e.stderr).error === 'collector-disabled')
})

test('dry-run flags a shadow capture of a generation the canon already holds', async (t) => {
  const { root, config } = await setup(t)
  await makeState(config.dataDir)
  await createOutboxEntry(config)
  await runPublish(config, { localOnly: true, allowEmptyTree: true })
  // Same restored state, captured under another collector name and commit
  // into its own shadow outbox: same generation, immutable manifest differs.
  const shadow = { ...config, outboxDir: join(root, 'shadow-outbox'),
    collector: 'nashiri', codeCommit: 'another-commit' }
  await createOutboxEntry(shadow)
  const dry = await runPublish(shadow, { dryRun: true })
  assert.deepEqual([dry.sameGeneration, dry.manifestConflict, dry.wouldReject],
    [true, true, 'generation-conflict'])
  await assert.rejects(runPublish(shadow, { localOnly: true }), /generation-conflict/)
})

test('a lock left by a dead process is reclaimed, a live one is not', async (t) => {
  const { config } = await setup(t)
  await makeState(config.dataDir)
  await mkdir(config.outboxDir, { recursive: true })
  await writeFile(join(config.outboxDir, 'collector.lock'), '999999999 2026-12-16T00:00:00.000Z\n')
  assert.equal((await createOutboxEntry(config)).created, true)
  await writeFile(join(config.outboxDir, 'collector.lock'), `${process.pid} now\n`)
  await assert.rejects(createOutboxEntry(config), /collector-locked/)
})

test('committed recovery checks the graph, preserves later freshness and never redeploys', async (t) => {
  const { config } = await setup(t, { enabled: true })
  const state = await makeState(config.dataDir)
  await createOutboxEntry(config)
  const { drive, deps } = fakeDrive(config)
  drive.fail = 'after'
  await assert.rejects(runPublish(config, { allowEmptyTree: true }, deps), /synthetic-interruption/)
  const committed = drive.pointer
  const plan = join(config.outboxDir, 'publish-plan.json')
  drive.pointer = { ...committed, pointerSha256: 'b'.repeat(64) }
  await assert.rejects(runPublish(config, {}, deps), /unexpected-remote-pointer/)
  assert.ok(await exists(plan))
  drive.pointer = committed
  drive.invalid = true
  await assert.rejects(runPublish(config, {}, deps), /committed-but-invalid/)
  assert.ok(await exists(plan))
  assert.equal((await listOutboxEntries(config)).length, 1)
  await put(config.outboxDir, 'status-latest.json', json({
    snapshotId: state.snapshot, contentHash: state.contentHash, capturedAt: state.processedAt, sync: { state: 'ready' },
  }))
  drive.invalid = false
  assert.equal((await runPublish(config, {}, deps)).publication, 1)
  assert.equal(drive.writes, 1)
  assert.equal(await exists(plan), false)
  assert.equal(await exists(join(config.outboxDir, 'status-latest.json')), true)
  drive.fail = null
  assert.equal((await runPublish(config, {}, deps)).statusRevision, 2)
})

test('one-shot fails closed before consumption and never revives after a failed child', async (t) => {
  const { config } = await setup(t, { enabled: true })
  await makeState(config.dataDir)
  await createOutboxEntry(config)
  const { drive, deps } = fakeDrive(config)
  await runPublish(config, { allowEmptyTree: true }, deps)
  const cutoverId = 'fixture-once'
  const permit = { ...drive.pointer, cutoverId, codeCommit: config.codeCommit }
  await issueOneShot(config, permit)
  await assert.rejects(issueOneShot(config, permit), /authorization-exists/)
  await assert.rejects(setPeriodic(config, cutoverId, deps), /cutover-reconciliation-required/)
  const never = { ...deps, executeSync: async () => assert.fail('sync reached') }
  await assert.rejects(runSync({ ...config, codeCommit: 'different' }, never), /cutover-commit-mismatch/)
  await assert.rejects(runSync(config, { ...never, transport: async () => { throw new Error('offline') } }), /offline/)
  const pointer = drive.pointer
  drive.pointer = { ...pointer, publication: 2 }
  await assert.rejects(runSync(config, never), /cutover-pointer-mismatch/)
  const consumed = join(config.stateDir, `consumed-${cutoverId}.json`)
  assert.equal(await exists(consumed), false)
  drive.pointer = pointer
  let calls = 0
  await assert.rejects(runSync(config, { ...deps, executeSync: async (_, claim) => {
    calls++
    assert.deepEqual(JSON.parse(await readFile(claim.path, 'utf8')), { nonce: claim.nonce, parentPid: process.pid })
    throw new Error('synthetic-child-interrupted')
  } }), /synthetic-child-interrupted/)
  assert.equal(await exists(consumed), true)
  for (const next of [config, { ...config }, collectorConfig(config, {})]) {
    await assert.rejects(runSync(next, never), /sync-authorization-required/)
  }
  assert.equal(calls, 1)
  await assert.rejects(issueOneShot(config, permit), /permit-consumed/)
  await assert.rejects(setPeriodic(config, cutoverId, deps), /cutover-reconciliation-required/)
})

test('periodic starts only after a successful one-shot is published and explicitly reconciled', async (t) => {
  const { config } = await setup(t, { enabled: true })
  await makeState(config.dataDir)
  await createOutboxEntry(config)
  const { drive, deps } = fakeDrive(config)
  await runPublish(config, { allowEmptyTree: true }, deps)
  const cutoverId = 'fixture-success'
  await issueOneShot(config, { ...drive.pointer, cutoverId, codeCommit: config.codeCommit })
  const sync = { ...deps, executeSync: async () => ({ committed: true }) }
  await runSync(config, sync)
  await assert.rejects(setPeriodic(config, cutoverId, deps), /cutover-reconciliation-required/)
  await runPublish(config, {}, deps)
  await assert.rejects(runSync(config, sync), /sync-authorization-required/)
  assert.deepEqual(await setPeriodic(config, cutoverId, deps), { periodic: true, cutoverId })
  assert.equal((await runSync(config, sync)).bundleCreated, false)
})
