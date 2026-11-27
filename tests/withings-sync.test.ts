import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncOnce, syncState, fetchPages, withSyncLock, SyncError, type Request } from '../server/withings/sync.ts'
import { validateCompletedSnapshot } from '../processor/snapshot.ts'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { loadSelectedData, withingsRuntimeStatus } from '../server/withings/runtime.ts'
import { withingsMetricAccumulator } from '../processor/withingsMetrics.ts'
import { normalizeWithings } from '../processor/withings.ts'
import { processCanonicalSleep } from '../processor/canonicalSleep.ts'

const day = '2026-10-24', base = Date.parse(`${day}T00:00:00+09:00`) / 1000
function fake() {
  const versions = new Map<string, number>(), empty = new Set<string>()
  let fail = false
  const calls: Record<string, string>[] = []
  const summary = (d: string) => ({ id: d, startdate: Date.parse(`${d}T01:00:00+09:00`) / 1000,
    enddate: Date.parse(`${d}T02:00:00+09:00`) / 1000, modified: base + (versions.get(d) ?? 0), model_id: 63, hash_deviceid: 'synthetic' })
  const request: Request = async (_path, p) => {
    calls.push(p)
    if (fail) throw new Error('injected outage')
    if (p.action === 'getsummary') return { series: p.lastupdate ? [...versions.keys()].map(summary) : [summary(p.startdateymd)] }
    if (p.action === 'getactivity') return { activities: [{ date: p.startdateymd, timezone: 'Asia/Tokyo', steps: 1, brand: 18 }] }
    const date = new Date(Number(p.startdate) * 1000 + 9 * 3600000).toISOString().slice(0, 10)
    return { series: empty.has(date) ? [] : [{ startdate: Number(p.startdate) + 3600, enddate: Number(p.startdate) + 7200,
      state: versions.get(date) ? 2 : 1, model_id: 63, hr: { [Number(p.startdate) + 3600]: 70 } }] }
  }
  return { request, calls, versions, empty, setFail: (value: boolean) => { fail = value } }
}
async function fixture(work: (root: string, api: ReturnType<typeof fake>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'withings-sync-'))
  try { await work(root, fake()) } finally { await rm(root, { recursive: true, force: true }) }
}
const options = (root: string, request: Request) => ({ root, account: 'synthetic-owner', request, from: day, today: day })

test('repeated acquisition has identical content; separate process state uses completed raw versions only', async () => fixture(async (root, api) => {
  await syncOnce(options(root, api.request))
  const before = (await syncState(root))!
  await syncOnce(options(root, api.request))
  const after = (await syncState(root))!
  assert.equal(after.contentHash, before.contentHash)
  assert.equal(after.snapshot, before.snapshot)
  assert.notEqual(after.revision, before.revision)
  assert.deepEqual(await readdir(join(root, 'processed', 'snapshots')), [before.snapshot])
  const status = JSON.parse(await readFile(join(root, 'status.json'), 'utf8'))
  assert.equal(status.processedAt, after.processedAt)
  assert.equal(status.snapshotCleanupPending, false)
  await validateCompletedSnapshot(join(root, 'processed', 'snapshots', after.snapshot))
  assert.ok(api.calls.some(c => c.lastupdate === String(base - 300)))
}))

test('past correction replaces old stage instead of accumulating it', async () => fixture(async (root, api) => {
  await syncOnce(options(root, api.request))
  const before = (await syncState(root))!
  api.versions.set(day, 10)
  await syncOnce(options(root, api.request))
  const after = (await syncState(root))!
  assert.notEqual(before.contentHash, after.contentHash)
  assert.equal(after.cursor, base + 10)
  const records = (await readFile(join(root, 'processed', 'snapshots', after.snapshot, 'sleep-records.jsonl'), 'utf8')).trim().split('\n').map(x => JSON.parse(x))
  assert.equal(records.length, 1)
  assert.equal(records[0].stage, 'asleep_deep')
  assert.equal(records[0].durationMinutes, 60)
}))

test('outage retains pointer and cursor; retry finishes without duplicate data', async () => fixture(async (root, api) => {
  await syncOnce(options(root, api.request))
  const before = await syncState(root)
  api.setFail(true)
  await assert.rejects(syncOnce(options(root, api.request)))
  assert.deepEqual(await syncState(root), before)
  api.setFail(false)
  await syncOnce(options(root, api.request))
  assert.equal((await syncState(root))!.contentHash, before!.contentHash)
}))

test('completed days survive restart and incomplete days are fetched again', async () => fixture(async (root, api) => {
  const opts = { ...options(root, api.request), today: '2026-10-25', maxDays: 1 }
  const a = await syncOnce(opts)
  assert.equal(a.committed, false)
  assert.equal(await syncState(root), null)
  api.calls.length = 0
  const b = await syncOnce(opts)
  assert.equal(b.committed, true)
  assert.ok(!api.calls.some(p => p.action === 'get' && Number(p.startdate) === base))
  assert.equal(Object.keys((await syncState(root))!.days).length, 2)
}))

test('earlier history can be backfilled without losing current data and resumes without CLI dates', async () => fixture(async (root, api) => {
  await syncOnce(options(root, api.request))
  const before = (await syncState(root))!
  await syncOnce({ ...options(root, api.request), from: '2026-10-22', maxDays: 1 })
  assert.deepEqual(await syncState(root), before)
  const progress = JSON.parse(await readFile(join(root, 'status.json'), 'utf8'))
  assert.equal(progress.pendingDays, 2)
  assert.equal(progress.backfillRemainingDays, 1)
  await syncOnce({ root, account: 'synthetic-owner', request: api.request, today: day })
  const after = (await syncState(root))!
  assert.equal(after.from, '2026-10-22')
  assert.equal(Object.keys(after.days).length, 3)
  assert.equal(JSON.parse(await readFile(join(root, 'status.json'), 'utf8')).backfillRemainingDays, 0)
  await assert.rejects(syncOnce({ ...options(root, api.request), from: '2026-10-23' }), /history-shrink-not-supported/)
}))

test('termination before pointer publication leaves old snapshot readable; next run resumes', async () => fixture(async (root, api) => {
  await syncOnce(options(root, api.request))
  const before = (await syncState(root))!
  api.versions.set(day, 10)
  await assert.rejects(syncOnce({ ...options(root, api.request), checkpoint: async name => { if (name === 'snapshot-written') throw new Error('kill') } }))
  assert.deepEqual(await syncState(root), before)
  const snapshots = join(root, 'processed', 'snapshots')
  await validateCompletedSnapshot(join(snapshots, before.snapshot))
  const afterInterruption = (await readdir(snapshots)).sort()
  assert.equal(afterInterruption.length, 2)
  api.calls.length = 0
  await syncOnce(options(root, api.request))
  assert.equal(api.calls.length, 0)
  assert.notEqual((await syncState(root))!.contentHash, before.contentHash)
  assert.deepEqual((await readdir(snapshots)).sort(), afterInterruption)
}))

test('termination after commit is recognized; stale pending cannot roll back current', async () => fixture(async (root, api) => {
  await assert.rejects(syncOnce({ ...options(root, api.request), checkpoint: async name => { if (name === 'current-written') throw new Error('kill') } }))
  const committed = (await syncState(root))!
  await syncOnce(options(root, api.request))
  assert.equal((await syncState(root))!.contentHash, committed.contentHash)
}))

test('retention keeps current, previous and audit references without pruning old-format snapshots', async () => fixture(async (root, api) => {
  const syncRoot = join(root, 'withings', 'sync')
  const snapshots = join(syncRoot, 'processed', 'snapshots')
  let steps = 0
  const request: Request = async (path, params) => {
    const body = await api.request(path, params)
    if (params.action !== 'getactivity') return body
    return { activities: [{ date: params.startdateymd, timezone: 'Asia/Tokyo', steps, brand: 18 }] }
  }
  const publishChange = async () => {
    steps++
    await syncOnce(options(syncRoot, request))
    return (await syncState(syncRoot))!.snapshot
  }

  const audited = await publishChange()
  const oldFormat = '20261024T010000Z-12345678'
  await mkdir(join(snapshots, oldFormat))
  await writeFile(join(root, 'withings', 'selection-1.json'), JSON.stringify({ firstWithingsSnapshot: audited }))
  const firstChange = await publishChange()
  const previous = await publishChange()
  const active = await publishChange()
  assert.deepEqual((await readdir(snapshots)).sort(), [oldFormat, audited, previous, active].sort())
  assert.notEqual(firstChange, previous)
  const state = (await syncState(syncRoot))!
  assert.equal(state.previousSnapshot, previous)
  await validateCompletedSnapshot(join(snapshots, active))
  await validateCompletedSnapshot(join(snapshots, previous))

  // A damaged current version is rebuilt while the last valid previous version is retained.
  await writeFile(join(snapshots, active, 'complete.json'), '{}')
  await syncOnce(options(syncRoot, request))
  const repaired = (await syncState(syncRoot))!
  assert.notEqual(repaired.snapshot, active)
  assert.equal(repaired.previousSnapshot, previous)
  assert.deepEqual((await readdir(snapshots)).sort(), [oldFormat, audited, previous, repaired.snapshot].sort())
}))

test('an unreadable audit prevents pruning but does not mark a committed sync as failed', async () => fixture(async (root, api) => {
  const syncRoot = join(root, 'withings', 'sync')
  const snapshots = join(syncRoot, 'processed', 'snapshots')
  const audit = join(root, 'withings', 'cutover-audit.json')
  await syncOnce(options(syncRoot, api.request))
  const first = (await syncState(syncRoot))!.snapshot
  api.versions.set(day, 10)
  await syncOnce(options(syncRoot, api.request))
  await writeFile(audit, '{')
  api.versions.delete(day)
  await syncOnce(options(syncRoot, api.request))
  const status = () => readFile(join(syncRoot, 'status.json'), 'utf8').then(text => JSON.parse(text))
  const incomplete = await status()
  assert.equal(incomplete.state, 'ready')
  assert.equal(incomplete.snapshotCleanupPending, true)
  assert.ok((await readdir(snapshots)).includes(first))

  await writeFile(audit, '{}')
  await syncOnce(options(syncRoot, api.request))
  assert.equal((await status()).snapshotCleanupPending, false)
  assert.ok(!(await readdir(snapshots)).includes(first))
}))

test('empty response cannot silently delete sleep; explicit reviewed day can be replaced', async () => fixture(async (root, api) => {
  await syncOnce(options(root, api.request))
  const before = await syncState(root)
  api.empty.add(day)
  await assert.rejects(syncOnce(options(root, api.request)), /empty-replacement-needs-review/)
  assert.deepEqual(await syncState(root), before)
  await syncOnce({ ...options(root, api.request), acceptEmpty: [day] })
  assert.notEqual((await syncState(root))!.contentHash, before!.contentHash)
}))

test('missing biomarkers cannot silently replace previously acquired points', async () => fixture(async (root, api) => {
  await syncOnce(options(root, api.request))
  const before = await syncState(root)
  const partial: Request = async (path, params) => {
    const body = await api.request(path, params)
    if (params.action === 'get') for (const row of body.series as Record<string, unknown>[]) delete row.hr
    return body
  }
  await assert.rejects(syncOnce(options(root, partial)), /missing-biomarkers-needs-review/)
  assert.deepEqual(await syncState(root), before)
}))

test('pages must be persisted, advance and finish; repeated offset/page fails closed', async () => {
  const saved: unknown[] = [], offsets: unknown[] = []
  const rows = await fetchPages(async (_path, p) => {
    offsets.push(p.offset)
    return p.offset ? { series: [{ id: 2 }], more: 0 } : { series: [{ id: 1 }], more: 1, offset: 1 }
  }, '/v2/sleep', { action: 'getsummary' }, 'summary', async body => { saved.push(body) })
  assert.equal(rows.length, 2); assert.equal(saved.length, 2); assert.deepEqual(offsets, [undefined, '1'])
  await assert.rejects(fetchPages(async () => ({ series: [{ id: 1 }], more: 1, offset: 1 }), '/v2/sleep', {}, 'summary', async () => {}), /pagination-repeated-page/)
  await assert.rejects(fetchPages(async () => ({ series: [], more: 1 }), '/v2/sleep', {}, 'summary', async () => {}), /pagination-invalid-offset/)
})

test('page failure never commits cursor; raw tampering fails closed', async () => fixture(async (root, api) => {
  await syncOnce(options(root, api.request))
  const before = (await syncState(root))!
  await assert.rejects(syncOnce(options(root, async (path, params) => params.lastupdate
    ? { series: [{ id: 'page' }], more: 1, offset: 1 } : api.request(path, params))))
  assert.deepEqual(await syncState(root), before)
  const ref = before.days[day]
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(root, 'runs', ref.run, `${day}.json`), '{}')
  await assert.rejects(syncOnce(options(root, api.request)), /raw-hash-mismatch/)
}))

test('account mismatch never merges users; sync lock excludes concurrent runners and releases on error', async () => fixture(async (root, api) => {
  await syncOnce(options(root, api.request))
  await assert.rejects(syncOnce({ ...options(root, api.request), account: 'different' }), /account-or-version-mismatch/)
  await withSyncLock(async () => {
    await assert.rejects(withSyncLock(async () => {}, 18789), SyncError)
  }, 18789)
  await assert.rejects(withSyncLock(async () => { throw new Error('failure') }, 18789))
  await withSyncLock(async () => {}, 18789)
}))

test('actual process termination releases the sync lock without deleting lock files', async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    "import {withSyncLock} from './server/withings/sync.ts'; await withSyncLock(async()=>{console.log('locked');await new Promise(()=>{})},18790)"],
  { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('child timeout')), 15000)
      child.stdout.once('data', () => { clearTimeout(timeout); resolve() })
      child.once('exit', () => { clearTimeout(timeout); reject(new Error('child exited before lock')) })
    })
    await assert.rejects(withSyncLock(async () => {}, 18790), /sync-already-running/)
    const ended = once(child, 'exit')
    child.kill('SIGKILL')
    await ended
    await withSyncLock(async () => {}, 18790)
  } finally { if (child.exitCode === null) child.kill('SIGKILL') }
})

test('an old correction outside recent windows is found via delta and replaces the original partition', async () => fixture(async (root, api) => {
  const opts = { ...options(root, api.request), today: '2026-11-02' }
  while (!(await syncOnce(opts)).committed) { /* bounded synthetic backfill */ }
  const before = (await syncState(root))!
  api.versions.set('2026-10-27', 20)
  api.calls.length = 0
  await syncOnce(opts)
  const after = (await syncState(root))!
  assert.notEqual(after.days['2026-10-27'].hash, before.days['2026-10-27'].hash)
  assert.ok(api.calls.some(p => p.lastupdate))
  assert.equal(after.days['2026-10-28'].hash, before.days['2026-10-28'].hash)
}))

test('source selection reads committed Withings snapshot and can roll back without merging routes', async () => fixture(async (root, api) => {
  const syncRoot = join(root, 'withings', 'sync'), legacyRoot = join(root, 'legacy')
  await syncOnce(options(syncRoot, api.request))
  assert.equal(await loadSelectedData(legacyRoot, root), null)
  const selection = join(root, 'withings', 'source-selection.json')
  await writeFile(selection, JSON.stringify({ provider: 'withings', from: day }))
  const current = (await syncState(syncRoot))!
  const concurrent = await Promise.all([loadSelectedData(legacyRoot, root), loadSelectedData(legacyRoot, root)])
  const runtime = concurrent[0]!
  assert.equal(runtime.analysis, concurrent[1]!.analysis)
  assert.equal(runtime.provider, 'withings')
  assert.equal(runtime.snapshotId, current.snapshot)
  assert.ok(runtime.records.every(r => r.sourceFormat === 'withings_api'))
  assert.ok(runtime.healthMetrics.some(m => m.metricName === 'heart_rate'))
  assert.equal(withingsRuntimeStatus(runtime).processedDataFreshness, 'fresh')
  assert.equal(withingsRuntimeStatus(runtime, Date.now() + 3600000).processedDataFreshness, 'stale')
  await writeFile(selection, JSON.stringify({ provider: 'apple_health' }))
  assert.equal(await loadSelectedData(legacyRoot, root), null)
  await writeFile(selection, JSON.stringify({ provider: 'withings', from: day }))
  await writeFile(join(syncRoot, 'current.json'), JSON.stringify({ ...current, snapshot: '../invalid' }))
  await assert.rejects(loadSelectedData(legacyRoot, root), /Invalid committed snapshot/)
}))

test('metric aggregation labels SDNN1 explicitly, excludes HRV zeros, preserves physical units', () => {
  const n = normalizeWithings([{ file: 'synthetic', body: { series: [{ startdate: base, enddate: base + 3600, state: 1, model_id: 63,
    sdnn_1: { [base]: 0, [base + 60]: 10 }, rmssd: { [base]: 20 }, hr: { [base]: 60, [base + 60]: 80 } }] } }], 'synthetic', { start: base * 1000, end: (base + 3600) * 1000 })
  const a = withingsMetricAccumulator(processCanonicalSleep(n.records).blocks)
  a.add(n.points)
  const rows = a.finish([{ date: day, timezone: 'Asia/Tokyo', sourceKey: 'activity', steps: 0, distanceMeters: 1200, activeEnergyKcal: null }])
  const hrv = rows.find(r => r.metricName === 'heart_rate_variability')!
  assert.equal(hrv.method, 'SDNN1'); assert.equal(hrv.measurementWindowSeconds, 60); assert.equal(hrv.valueCount, 1); assert.equal(hrv.valueAvg, 10)
  assert.equal(rows.find(r => r.metricName === 'heart_rate')?.valueAvg, 70)
  assert.equal(rows.find(r => r.metricName === 'walking_running_distance')?.unit, 'm')
  assert.equal(rows.find(r => r.metricName === 'step_count')?.value, 0)
  assert.ok(!rows.some(r => r.metricName === 'active_energy'))
})
