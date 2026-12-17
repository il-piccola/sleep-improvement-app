// O-17 display updater tests: synthetic bundles only, injected transport
// and sync. No Withings, no Drive, no tokens, no health data.
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { publish } from '../scripts/o17-canon/canon.mjs'
import { LocalStorage } from '../scripts/o17-canon/storage.mjs'
import { semanticHash, sha256 } from '../scripts/o17-canon/util.mjs'
import { collectorConfig, createOutboxEntry, listOutboxEntries, runPublish, runSync } from '../scripts/o17-collector/collector.mjs'
import { currentSnapshot, promoteDisplaySnapshot } from '../scripts/o17-cutover/display.mjs'
import { updateDisplayFromSnapshot } from '../scripts/o17-display/updater.mjs'
import { enableFixturePeriodic, fakeDrive } from './o17-phase3-fixtures.mjs'

const json = (v) => Buffer.from(JSON.stringify(v, null, 2))
async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), 'o17-display-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
async function put(root, rel, bytes) {
  const p = join(root, ...rel.split('/'))
  await mkdir(join(p, '..'), { recursive: true })
  await writeFile(p, bytes)
  return p
}

/** Source bundle with two raw days; `value` changes content, not counts. */
async function bundle(root, revision, at, value = 1) {
  const snapshot = `snap-${revision}`
  const days = {}
  for (const day of ['2026-12-14', '2026-12-15']) {
    const bytes = json({ summary: [{ day, value }], detail: {}, activity: {} })
    await put(root, `raw/run-${revision}/${day}.json`, bytes)
    days[day] = { run: `run-${revision}`, day, hash: semanticHash(bytes) }
  }
  const manifest = json({ snapshotId: snapshot, schemaVersion: 1, datasets: [] })
  await put(root, 'snapshot/manifest.json', manifest)
  await put(root, 'snapshot/data.json', json({ synthetic: value }))
  await put(root, 'snapshot/complete.json',
    json({ snapshotId: snapshot, schemaVersion: 1, manifestSha256: sha256(manifest) }))
  await put(root, 'metadata.json', json({ codeCommit: 'fixture', collector: 'fixture', capturedAt: at }))
  await put(root, 'current.json', json({ version: 1, revision, snapshot, from: '2026-12-14',
    processedAt: at, days, contentHash: sha256(`content-${revision}-${value}`) }))
  await put(root, 'status.json', json({ state: 'ready', processedAt: at, lastFetchSuccessAt: at, snapshot }))
  await put(root, 'source-selection.json', json({ provider: 'withings', from: '2026-12-14' }))
  return root
}

async function setup(t) {
  const root = await temp(t)
  const tree = new LocalStorage(join(root, 'canon'))
  const snapshots = join(root, 'snapshots')
  const display = join(root, 'display')
  const update = (opts = {}) => updateDisplayFromSnapshot(
    { snapshotRoot: snapshots, displayRoot: display, reserveBytes: 0, ...opts })
  const promote = async (source) => { await publish(tree, source); await promoteDisplaySnapshot(tree.root, snapshots) }
  return { root, tree, snapshots, display, update, promote }
}
const activeData = async (display) => {
  const name = (await readlink(join(display, 'active'))).split('/').at(-1)
  const marker = JSON.parse(await readFile(join(display, 'generations', name, 'o17-display.json')))
  const data = marker.files.find((f) => f.path.endsWith('/data.json'))
  return { name, marker, value: JSON.parse(await readFile(
    join(display, 'generations', name, ...data.path.split('/')))).synthetic }
}

test('tuple table: same, status-only, count-unchanged correction, rollback, conflict', async (t) => {
  const { root, snapshots, display, update, promote } = await setup(t)
  const first = await bundle(join(root, 's1'), 'rev1', '2026-12-16T01:00:00.000Z', 1)
  await promote(first)
  const one = await update()
  assert.deepEqual([one.changed, one.publication, one.statusRevision], [true, 1, 1])
  const again = await update()
  assert.equal(again.changed, false) // same tuple, active verifies
  const state = JSON.parse(await readFile(join(display, 'state.json')))
  assert.ok(state.lastCheckOkAt >= state.lastPromotedAt)
  assert.equal(state.monitor.snapshot.statusRevision, 1)
  assert.equal(state.monitor.display.statusRevision, 1)
  assert.ok(state.monitor.lastPublishPromotedAt)

  await promote(first) // status-only: same generation, revision advances
  const statusOnly = await update()
  assert.deepEqual([statusOnly.changed, statusOnly.publication, statusOnly.statusRevision], [true, 1, 2])
  assert.notEqual(statusOnly.activeName, one.activeName) // immutable directory per tuple

  // Same day count, corrected content: a new generation must be served.
  await promote(await bundle(join(root, 's2'), 'rev2', '2026-12-16T02:00:00.000Z', 2))
  const corrected = await update()
  assert.deepEqual([corrected.publication, corrected.statusRevision], [2, 3])
  assert.equal((await activeData(display)).value, 2)

  // Rollback: current pointed back at an older promoted snapshot.
  const names = (await readdir(join(snapshots, 'snapshots'))).sort()
  await rm(join(snapshots, 'current'))
  await symlink(`snapshots/${names[0]}`, join(snapshots, 'current'))
  await assert.rejects(update(), /rollback/)
  assert.equal((await activeData(display)).value, 2) // active untouched
  await rm(join(snapshots, 'current'))
  await symlink(`snapshots/${names.at(-1)}`, join(snapshots, 'current'))

  // Same tuple, different pointer bytes: conflict, never a silent switch.
  const current = await currentSnapshot(snapshots)
  const forged = join(snapshots, 'snapshots', '2-3-0000000000000000')
  await cp(current, forged, { recursive: true })
  const pointerPath = join(forged, 'canon/withings/current.json')
  const pointer = JSON.parse(await readFile(pointerPath))
  pointer.publishedAt = '2026-12-16T03:00:00.000Z'
  const bytes = Buffer.from(`${JSON.stringify(pointer, null, 2)}\n`)
  await writeFile(pointerPath, bytes)
  const record = JSON.parse(await readFile(join(forged, 'record.json')))
  record.pointerSha256 = sha256(bytes)
  for (const f of record.files) if (f.path === 'canon/withings/current.json') {
    f.sha256 = sha256(bytes); f.bytes = bytes.length
  }
  await writeFile(join(forged, 'record.json'), json(record))
  await rm(join(snapshots, 'current'))
  await symlink('snapshots/2-3-0000000000000000', join(snapshots, 'current'))
  await assert.rejects(update(), /pointer-conflict/)
  assert.equal((await activeData(display)).value, 2)
})

test('broken same-tuple active is rebuilt; crash between switch and state recovers', async (t) => {
  const { root, display, update, promote } = await setup(t)
  await promote(await bundle(join(root, 's1'), 'rev1', '2026-12-16T01:00:00.000Z', 1))
  const one = await update()
  const { marker } = await activeData(display)
  const data = marker.files.find((f) => f.path.endsWith('/data.json'))
  await writeFile(join(display, 'generations', one.activeName, ...data.path.split('/')), json({ synthetic: 99 }))
  const repaired = await update()
  assert.equal(repaired.changed, true)
  assert.notEqual(repaired.activeName, one.activeName)
  assert.equal((await activeData(display)).value, 1)

  // Switch happened, state write did not: the verified active is the floor.
  await promote(await bundle(join(root, 's2'), 'rev2', '2026-12-16T02:00:00.000Z', 2))
  const before = JSON.parse(await readFile(join(display, 'state.json')))
  await update()
  await writeFile(join(display, 'state.json'), json(before)) // state back to publication 1
  const recovered = await update()
  assert.deepEqual([recovered.changed, recovered.publication], [false, 2])
})

test('input validation, missed notification, capacity and retention', async (t) => {
  const { root, snapshots, display, update, promote } = await setup(t)
  const first = await bundle(join(root, 's1'), 'rev1', '2026-12-16T01:00:00.000Z', 1)
  await promote(first)

  // A symlink inside the snapshot is refused before any file is opened.
  const current = await currentSnapshot(snapshots)
  await symlink('/etc/hostname', join(current, 'escape.json'))
  await assert.rejects(update(), /unexpected-snapshot-entry/)
  await rm(join(current, 'escape.json'))
  // A current link that leaves the root is refused by shape.
  const good = await readlink(join(snapshots, 'current'))
  await rm(join(snapshots, 'current'))
  await symlink('../canon', join(snapshots, 'current'))
  await assert.rejects(update(), /invalid-snapshot-link/)
  await rm(join(snapshots, 'current'))
  await symlink(good, join(snapshots, 'current'))

  // Capacity: the display gives up, active is not created half-way.
  await assert.rejects(update({ deps: { statfs: async () => ({ bavail: 1, bsize: 4096, ffree: 10 ** 6 }) } }),
    /display-capacity/)
  await assert.rejects(readlink(join(display, 'active')), /ENOENT/)

  // Missed notification: a generation promoted during the run is picked
  // up by the end-of-run recheck, in the same run.
  let landed = false
  const caught = await update({ deps: { afterPass: async () => {
    if (!landed) { landed = true; await promote(first) }
  } } })
  assert.deepEqual([caught.statusRevision, caught.passes, caught.lagging], [2, 2, false])

  // Retention: active plus keep, past the age guard only.
  for (let i = 0; i < 4; i++) { await promote(first); await update({ keep: 2, minPruneAgeMs: 3600000 }) }
  assert.ok((await readdir(join(display, 'generations'))).length > 3) // young: nothing deleted
  const state = JSON.parse(await readFile(join(display, 'state.json')))
  for (const name of Object.keys(state.retired)) state.retired[name] = new Date(Date.now() - 7200000).toISOString()
  await writeFile(join(display, 'state.json'), json(state))
  await promote(first)
  const pruned = await update({ keep: 2, minPruneAgeMs: 3600000 })
  assert.ok(pruned.pruned >= 1)
  assert.equal((await readdir(join(display, 'generations'))).length, 3) // active + 2
})

/** Collector state fixture, same shape as tests/o17-collector.test.mjs. */
async function makeState(dataDir, { revision = 'rev1', processedAt = '2026-12-16T01:00:00.000Z', value = 1 } = {}) {
  const sync = join(dataDir, 'withings', 'sync')
  const snapshot = `snap-${revision}`, days = {}
  for (const day of ['2026-12-14', '2026-12-15']) {
    const bytes = json({ summary: [{ day, value }], detail: {}, activity: {} })
    await put(sync, `runs/run-${revision}/${day}.json`, bytes)
    days[day] = { run: `run-${revision}`, day, hash: semanticHash(bytes) }
  }
  const manifest = json({ snapshotId: snapshot, schemaVersion: 1, datasets: [] })
  await put(sync, `processed/snapshots/${snapshot}/manifest.json`, manifest)
  await put(sync, `processed/snapshots/${snapshot}/data.json`, json({ synthetic: value }))
  await put(sync, `processed/snapshots/${snapshot}/complete.json`,
    json({ snapshotId: snapshot, schemaVersion: 1, manifestSha256: sha256(manifest) }))
  await put(sync, 'current.json', json({ version: 1, revision, account: 'synthetic',
    from: '2026-12-14', days, cursor: 10, reconcileIndex: 0, snapshot,
    contentHash: sha256(`content-${value}`), processedAt, latestMeasurementAt: null }))
  await put(sync, 'status.json', json({ state: 'ready', processedAt, lastFetchSuccessAt: processedAt, pendingDays: 0, snapshot }))
  await put(join(dataDir, 'withings'), 'source-selection.json', json({ provider: 'withings', from: '2026-12-14' }))
  return { snapshot, sync }
}
async function collector(t) {
  const root = await temp(t)
  const config = collectorConfig({
    dataDir: join(root, 'collector/server-data'), secretsDir: join(root, 'fixture-secrets'),
    outboxDir: join(root, 'collector/outbox'), canonTreeDir: join(root, 'collector/canon-tree'),
    displayDir: join(root, 'display'), displaySnapshotDir: join(root, 'collector/display-snapshots'),
    stateDir: join(root, 'collector/state'), collector: 'fixture', codeCommit: 'fixture-commit', enabled: true,
  }, {})
  return { root, config }
}

test('sync failure is published as failure, never read as collection success', async (t) => {
  const { config } = await collector(t)
  const { sync } = await makeState(config.dataDir)
  await createOutboxEntry(config)
  const { deps } = fakeDrive(config)
  await runPublish(config, { allowEmptyTree: true }, deps)
  await enableFixturePeriodic(config)
  // Dies before writing its own failure status: status.json still says
  // ready, and the failure must not be delivered as that ready.
  const fail = async () => { throw Object.assign(new Error('sync-failed'), { code: 'sync-failed' }) }
  await assert.rejects(runSync(config, { ...deps, executeSync: fail }), /sync-failed/)
  await assert.rejects(runSync(config, { ...deps, executeSync: fail }), /sync-failed/)
  // The first failure's status-latest was not stepped on by the second;
  // the ledger still counts both.
  const ledger = JSON.parse(await readFile(join(config.stateDir, 'sync-monitor.json')))
  assert.equal(ledger.consecutiveFailures, 2)
  const published = await runPublish(config, {}, deps)
  assert.equal(published.statusOnly, true)
  const shown = await updateDisplayFromSnapshot(
    { snapshotRoot: config.displaySnapshotDir, displayRoot: config.displayDir, reserveBytes: 0 })
  assert.equal(shown.monitor.syncState, 'retry-needed')
  assert.equal(shown.monitor.consecutiveSyncFailures, 1) // as published that tick
  assert.ok(shown.monitor.lastSyncAttemptAt)
  assert.ok(shown.monitor.lastPublishPromotedAt) // publish success, separately

  // Unpublished success first: a failure does not overwrite it.
  await makeState(config.dataDir, { revision: 'rev2', processedAt: '2026-12-16T02:00:00.000Z', value: 2 })
  await createOutboxEntry(config)
  await assert.rejects(runSync(config, { ...deps, executeSync: fail }), /sync-failed/)
  assert.equal((await listOutboxEntries(config)).length, 1)
  assert.equal((await runPublish(config, {}, deps)).publication, 2)
})

test('Drive stop points in fixture: interruption, committed, lost plan', async (t) => {
  const { config } = await collector(t)
  await makeState(config.dataDir)
  await createOutboxEntry(config)
  const { drive, deps } = fakeDrive(config)
  const plan = join(config.outboxDir, 'publish-plan.json')

  drive.fail = 'before' // Drive update interrupted: plan stands, no snapshot
  await assert.rejects(runPublish(config, { allowEmptyTree: true }, deps), /synthetic-interruption/)
  await assert.rejects(readlink(join(config.displaySnapshotDir, 'current')), /ENOENT/)

  // Lost plan while the local tree is ahead of Drive: safe stop, nothing
  // written to Drive or the snapshot. Recovery is manual (README).
  await rm(plan)
  drive.fail = null
  const writes = drive.writes
  await assert.rejects(runPublish(config, {}, deps), /unexpected-remote-pointer/)
  assert.equal(drive.writes, writes)
  await assert.rejects(readlink(join(config.displaySnapshotDir, 'current')), /ENOENT/)
})

test('committed on Drive before read-back: re-verified and promoted, no redeploy', async (t) => {
  const { config } = await collector(t)
  await makeState(config.dataDir)
  await createOutboxEntry(config)
  const { drive, deps } = fakeDrive(config)
  drive.fail = 'after' // pointer committed, run died before verification
  await assert.rejects(runPublish(config, { allowEmptyTree: true }, deps), /synthetic-interruption/)
  drive.fail = null
  const recovered = await runPublish(config, {}, deps)
  assert.equal(recovered.publication, 1)
  assert.equal(drive.writes, 1) // same canon, no duplicate deploy
  const shown = await updateDisplayFromSnapshot(
    { snapshotRoot: config.displaySnapshotDir, displayRoot: config.displayDir, reserveBytes: 0 })
  assert.equal(shown.publication, 1)
  // Plan completion repeated: an empty outbox changes nothing.
  assert.equal((await runPublish(config, {}, deps)).reason, 'outbox-empty')
})
