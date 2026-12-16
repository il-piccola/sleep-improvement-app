import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { loadHealthImportConfig } from '../server/config.ts'
import { validateCompletedSnapshot } from '../processor/snapshot.ts'
import { compareSleep } from '../processor/withings.ts'
import { atomicJson, privateDirectory } from '../server/withings/storage.ts'
import { syncState, tokyoDate, withSyncLock } from '../server/withings/sync.ts'
import type { SleepRecord } from '../src/types/sleep.ts'

async function main() {
  const command = process.argv[2]
  if (!['--audit', '--activate', '--rollback'].includes(command) || process.argv.length !== 3) throw new Error('Use --audit, --activate, or --rollback')
  const config = loadHealthImportConfig()
  if (config.role === 'display-only') throw new Error('display-only')
  const root = join(config.dataDir, 'withings'), syncRoot = join(root, 'sync')
  await privateDirectory(root)
  await withSyncLock(async () => {
    if (command === '--rollback') {
      await atomicJson(join(root, 'source-selection.json'), { provider: 'apple_health', selectedAt: new Date().toISOString() })
      console.log('Apple Health source selected; Withings data retained.'); return
    }
    const state = await syncState(syncRoot)
    if (!state) throw new Error('No completed sync')
    const status = JSON.parse(await readFile(join(syncRoot, 'status.json'), 'utf8'))
    if (status.backfillRemainingDays !== 0 || status.pendingDays !== 0 || status.state !== 'ready') throw new Error('Backfill or sync is not complete')
    const names = (await readdir(join(config.processedDataDir, 'snapshots'))).sort().reverse()
    let oldDir = ''
    for (const name of names) { try { const dir = join(config.processedDataDir, 'snapshots', name); await validateCompletedSnapshot(dir); oldDir = dir; break } catch { /* ignore incomplete snapshots */ } }
    if (!oldDir) throw new Error('No validated legacy snapshot')
    const newDir = join(syncRoot, 'processed', 'snapshots', state.snapshot)
    await validateCompletedSnapshot(newDir)
    const readRows = async (dir: string) => (await readFile(join(dir, 'sleep-records.jsonl'), 'utf8')).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as SleepRecord)
    const legacy = await readRows(oldDir), api = await readRows(newDir)
    const lastDay = Object.keys(state.days).sort().at(-1)!
    const start = Date.parse(`${state.from}T00:00:00+09:00`), end = Date.parse(`${lastDay}T00:00:00+09:00`) + 86400000
    const days = []
    for (let time = start; time < end; time += 86400000) {
      const date = tokyoDate(time), comparison = compareSleep(api, legacy, { start: time, end: time + 86400000 })
      days.push({ date, acquired: !!state.days[date], ...comparison })
    }
    const legacyOutsideCoverage = legacy.filter(r => r.stage?.startsWith('asleep') && (Date.parse(r.start ?? '') < start || Date.parse(r.end ?? '') > end)).length
    const missingLegacyDays = days.filter(d => d.legacySeconds > 0 && d.apiSeconds === 0).map(d => d.date)
    const ready = !legacyOutsideCoverage && !missingLegacyDays.length && days.every(d => d.acquired) && api.some(r => r.stage?.startsWith('asleep'))
    const report = { generatedAt: new Date().toISOString(), revision: state.revision, legacySnapshot: oldDir, apiSnapshot: state.snapshot,
      from: state.from, through: lastDay, ready, legacyOutsideCoverage, missingLegacyDays, days,
      overall: compareSleep(api, legacy, { start, end }), legacyRecords: legacy.length, apiRecords: api.length,
      metricDefinitions: 'HRV is SDNN1, not legacy unspecified HRV. RMSSD/quality retained separately. Activity may be HealthKit-derived.' }
    const reportFile = join(root, 'cutover-audit.json')
    await atomicJson(reportFile, report)
    if (command === '--activate') {
      if (!ready) throw new Error('Coverage review required; inspect private cutover-audit.json')
      const metrics = await readFile(join(newDir, 'health-metrics.jsonl'), 'utf8')
      if (!metrics.trim()) throw new Error('Withings metrics not yet included; run current sync implementation first')
      const selectedAt = new Date().toISOString()
      const selection = { provider: 'withings', from: state.from, selectedAt, legacySnapshot: oldDir, firstWithingsSnapshot: state.snapshot,
        auditSha256: createHash('sha256').update(JSON.stringify(report)).digest('hex') }
      await atomicJson(join(root, `selection-${Date.now()}.json`), selection)
      await atomicJson(join(root, 'source-selection.json'), selection)
    }
    console.log(JSON.stringify({ ready, acquiredDays: days.filter(d => d.acquired).length, legacyOutsideCoverage,
      missingLegacyDayCount: missingLegacyDays.length, changedSleepDays: days.filter(d => d.apiOnlySeconds || d.legacyOnlySeconds).length,
      activated: command === '--activate', reportFile }))
  })
}
main().catch(error => { console.error(error instanceof Error && !('code' in error) ? error.message : 'Local cutover operation failed'); process.exitCode = 1 })
