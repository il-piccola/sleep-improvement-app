import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withingsRuntimeStatus } from '../server/withings/runtime.ts'
import type { ProcessedDataRuntime } from '../server/processedData.ts'
import { describeWithingsSync } from '../src/lib/status/withingsSyncStatus.ts'

const now = Date.parse('2026-10-31T01:00:00Z')
const recent = new Date(now - 60000).toISOString()
const old = new Date(now - 31 * 60000).toISOString()
function status(overrides: Record<string, unknown> = {}) {
  const runtime = { snapshotId: 'completed', generatedAt: recent, sleepDays: [{ sleepDay: '2026-10-30' }], warnings: [], latestImport: null,
    syncStatus: { state: 'ready', lastFetchSuccessAt: recent, processedAt: recent, ...overrides } } as unknown as ProcessedDataRuntime
  return withingsRuntimeStatus(runtime, now)
}

test('completed sync is healthy without the legacy file watcher; running sync keeps completed data usable', () => {
  assert.equal(status().watchEnabled, false)
  assert.equal(describeWithingsSync(status()).label, 'Withings同期 正常')
  assert.equal(status().latestSleepDay, '2026-10-30')
  assert.equal(status().latestFileModifiedTime, recent)
  assert.equal(describeWithingsSync(status({ state: 'running' })).label, 'Withings 同期中')
})

test('recent delta fetch cannot hide stale published data', () => {
  const value = status({ processedAt: old, state: 'running' })
  assert.equal(value.processedDataFreshness, 'stale')
  assert.equal(value.processedDataStaleReason, 'withings_processing_stale')
  assert.match(describeWithingsSync(value).detail, /処理が完了していません/)
})

test('outage and reauthorization are visible even when last success was recent', () => {
  assert.equal(describeWithingsSync(status({ state: 'retry-needed' })).tone, 'caution')
  const auth = describeWithingsSync(status({ requiresReauthorization: true, state: 'retry-needed' }))
  assert.match(auth.label, /再接続/)
  assert.match(auth.detail, /保持/)
})

test('missing, stale and future timestamps fail freshness checks', () => {
  for (const time of [undefined, old, new Date(now + 60000).toISOString()]) {
    assert.equal(status({ lastFetchSuccessAt: time }).processedDataFreshness, 'stale')
    assert.equal(status({ processedAt: time }).processedDataFreshness, 'stale')
  }
})
