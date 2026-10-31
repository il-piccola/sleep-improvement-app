import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeWithings, compareSleep, intervalSeconds, unionIntervals, recordIntervals } from '../processor/withings.ts'
import { processCanonicalSleep } from '../processor/canonicalSleep.ts'
import { activityValue, normalizeWithingsActivity, legacyHealthInventory } from '../processor/withingsHealthComparison.ts'
import { comparisonSnapshot } from '../processor/withingsSnapshot.ts'
import { publishProcessedSnapshot, validateCompletedSnapshot } from '../processor/snapshot.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DEFAULT_PROCESSOR_CONFIG, PROCESSOR_IDENTITY_POLICY_VERSION } from '../processor/types.ts'
const t = Date.parse('2026-10-24T17:00:00+09:00')
const range = { start: t, end: t + 4 * 86400000 }
const row = (a: number, b: number, state = 1, model = 63) => ({ startdate: (t + a * 60000) / 1000, enddate: (t + b * 60000) / 1000, state, model_id: model })
const input = (rows: unknown[], file = '001.json') => ({ file, body: { series: rows } })
const normalize = (rows: unknown[]) => normalizeWithings([input(rows)], 'owner', range)

test('same-stage partial windows union; stable identities under reorder and rerun', () => {
  const a = input([row(0, 60), row(20, 90)], 'a.json'), b = input([row(50, 120)], 'b.json')
  const first = normalizeWithings([a, b], 'owner', range)
  const second = normalizeWithings([b, a, b, a], 'owner', range)
  assert.deepEqual(first, second)
  assert.equal(first.records.length, 1)
  assert.equal(first.records[0].durationMinutes, 120)
  assert.deepEqual(first.records[0].provenance.rawFiles, ['a.json', 'b.json'])
})
test('conflicting states quarantined rather than summed or arbitrarily picked', () => {
  const n = normalize([row(0, 60), row(30, 90, 2)])
  assert.equal(intervalSeconds(recordIntervals(n.records, range)), 3600)
  assert.equal(n.diagnostics.find(x => x.code === 'conflicting_stages')?.seconds, 1800)
})
test('unknown and out-of-bed intervals are never sleep, including overlaps', () => {
  const n = normalize([row(0, 60), row(30, 60, 15), row(60, 90, 99)])
  assert.equal(intervalSeconds(recordIntervals(n.records, range)), 1800)
  assert.ok(n.diagnostics.some(x => x.code === 'unknown_state'))
})
test('awake preserved, manual provenance retained, light mapping explicit', () => {
  const n = normalize([row(0, 10, 0), row(10, 20, 4), row(20, 30), row(30, 40, 5)])
  assert.equal(n.records.find(x => x.provenance.manual)?.stage, 'asleep_unspecified')
  assert.equal(n.records.find(x => x.originalValue === '1')?.stage, 'asleep_core')
  assert.equal(intervalSeconds(recordIntervals(n.records, range)), 1800)
  assert.equal(intervalSeconds(recordIntervals(n.records, range, 'awake')), 600)
})
test('separate models kept distinct; ambiguous devices quarantined', () => {
  const rows = [row(0, 60, 1, 63), row(0, 60, 1, 94)]
  assert.equal(new Set(normalize(rows).records.map(x => x.sourceKey)).size, 2)
  const n = normalizeWithings([input(rows)], 'owner', range, ['63'])
  assert.equal(n.records.length, 1)
  assert.equal(n.diagnostics[0].code, 'ambiguous_device')
})
test('HRV subtype/units retained; duplicates deduped and conflicts quarantined', () => {
  const timestamp = String(t / 1000)
  const a = input([{ ...row(0, 60), sdnn_1: { [timestamp]: 0 }, rmssd: { [timestamp]: 4 } }], 'a')
  const n = normalizeWithings([a, a], 'owner', range)
  assert.equal(n.points.length, 2)
  assert.equal(n.points.find(x => x.metric === 'sdnn_1')?.zeroNeedsReview, true)
  assert.equal(n.points.find(x => x.metric === 'sdnn_1')?.measurementWindow, '1_minute')
  const b = input([{ ...row(0, 60), rmssd: { [timestamp]: 6 } }], 'b')
  const conflicting = normalizeWithings([a, b, a], 'owner', range)
  assert.equal(conflicting.points.length, 1)
  assert.ok(conflicting.diagnostics.some(x => x.code === 'conflicting_metric'))
})
test('invalid/reversed intervals not normalized; clipping is exact', () => {
  const n = normalize([row(-30, 30), row(50, 20), { state: 1 }])
  assert.equal(n.records.length, 1)
  assert.equal(n.records[0].durationMinutes, 30)
  assert.equal(n.diagnostics.length, 2)
})
test('split sleep gives separate blocks and main/nap roles', () => {
  const n = normalize([row(120, 600), row(900, 930)])
  const p = processCanonicalSleep(n.records)
  assert.equal(p.blocks.length, 2)
  assert.equal(p.sleepDays.length, 1)
  assert.equal(p.sleepDays[0].blockCount, 2)
  assert.equal(p.blocks.filter(x => x.isMainSleep).length, 1)
  assert.ok(p.blocks.some(x => x.blockType === 'nap'))
})
test('18-hour boundary and month crossing retain existing grouping', () => {
  const n = normalize([row(0, 20), row(120, 160)])
  assert.equal(processCanonicalSleep(n.records).sleepDays.length, 2)
  const shift = Date.parse('2026-10-31T23:00:00+09:00') - t
  const shifted = n.records.slice(0, 1).map(r => ({ ...r, start: new Date(Date.parse(r.start!) + shift).toISOString(), end: new Date(Date.parse(r.end!) + shift + 120 * 60000).toISOString(), startDate: undefined, endDate: undefined }))
  assert.equal(processCanonicalSleep(shifted).sleepDays.length, 1)
})
test('cross-route copies classified as duplicates, not added twice', () => {
  const api = normalize([row(120, 600)]).records
  const old = api.map(x => ({ ...x, sourceKey: 'withings', sourceFormat: 'health_auto_export_json' }))
  const mixed = processCanonicalSleep([...api, ...old])
  assert.equal(mixed.blocks.length, 1)
  assert.equal(mixed.integration.excludedDuplicateBlockIds.length, 1)
  assert.equal(compareSleep(api, old, range).apiOnlySeconds, 0)
})
test('comparison separates absent data from matching; interval overlap is symmetric', () => {
  const api = normalize([row(0, 60)]).records
  const old = normalize([row(30, 90)]).records
  const c = compareSleep(api, old, range)
  assert.equal(c.overlapSeconds, 1800)
  assert.equal(c.apiOnlySeconds, 1800)
  assert.equal(c.legacyOnlySeconds, 1800)
  assert.equal(compareSleep(api, [], range).overlapSeconds, 0)
  assert.deepEqual(unionIntervals([{ start: 0, end: 1 }, { start: 1, end: 2 }]), [{ start: 0, end: 2 }])
})

test('correction replaces previous run instead of accumulating old stages', () => {
  const before = normalize([row(0, 60)])
  const after = normalize([row(0, 30), row(30, 60, 2)])
  assert.equal(intervalSeconds(recordIntervals(after.records, range)), 3600)
  assert.notDeepEqual(after.records, before.records)
  assert.equal(intervalSeconds(recordIntervals(after.records, range, 'asleep_deep')), 1800)
})

test('activity uses explicit units and preserves missing versus zero; conflicting days quarantined', () => {
  assert.equal(activityValue('distance', 'km', 1.2), 1200)
  assert.ok(Math.abs(activityValue('calories', 'kJ', 418.4)! - 100) < 1e-10)
  assert.equal(activityValue('distance', 'unknown', 2), null)
  const a = { file: 'a', body: { activities: [{ date: '2026-10-24', timezone: 'Asia/Tokyo', steps: 0, distance: null, brand: 18 }] } }
  const n = normalizeWithingsActivity([a, a])
  assert.equal(n.records.length, 1)
  assert.equal(n.records[0].steps, 0)
  assert.equal(n.records[0].distanceMeters, null)
  const b = { file: 'b', body: { activities: [{ ...a.body.activities[0], steps: 1 }] } }
  assert.equal(normalizeWithingsActivity([a, b, a]).records.length, 0)
})

test('legacy inventory deduplicates exports and keeps tracker totals separate', () => {
  const raw = { data: { metrics: [{ name: 'walking_running_distance', units: 'km', data: [
    { date: new Date(t).toISOString(), qty: 1, source: 'A' }, { date: new Date(t).toISOString(), qty: 2, source: 'B' },
  ] }] } }
  const n = legacyHealthInventory([raw, raw], range)
  assert.equal(n.groups.length, 2)
  assert.deepEqual(n.daily.map(d => d.value).sort(), [1000, 2000])
})

test('isolated snapshot conforms to schema and records resolve block references', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'withings-snapshot-'))
  try {
    const records = normalize([row(0, 10, 0), row(10, 60)]).records
    const result = processCanonicalSleep(records)
    const bundle = comparisonSnapshot(records, result, ['isolated-comparison'])
    const saved = await publishProcessedSnapshot({ processedDataRoot: dir, content: bundle.content,
      processingConfig: DEFAULT_PROCESSOR_CONFIG, identityPolicyVersion: PROCESSOR_IDENTITY_POLICY_VERSION, processorVersion: 'test' })
    await validateCompletedSnapshot(saved.snapshotDir)
    const ids = new Set((bundle.content.sleepRecords as { recordId: string }[]).map(r => r.recordId))
    assert.ok(result.blocks.every(b => b.sourceRecordIds.every(id => ids.has(id))))
  } finally { await rm(dir, { recursive: true, force: true }) }
})
