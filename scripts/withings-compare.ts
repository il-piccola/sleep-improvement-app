import { readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { basename, join, resolve, relative, isAbsolute } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { normalizeWithings, compareSleep, isObject, recordIntervals, intervalSeconds, intersectionSeconds } from '../processor/withings.ts'
import { processCanonicalSleep } from '../processor/canonicalSleep.ts'
import { processHealthAutoExportText } from '../processor/healthAutoExport.ts'
import { getCanonicalRecordId } from '../processor/sleepBlocks.ts'
import { DEFAULT_PROCESSOR_CONFIG, PROCESSOR_IDENTITY_POLICY_VERSION } from '../processor/types.ts'
import { publishProcessedSnapshot } from '../processor/snapshot.ts'
import { comparisonSnapshot } from '../processor/withingsSnapshot.ts'
import { legacyHealthInventory, normalizeWithingsActivity, pointInventory } from '../processor/withingsHealthComparison.ts'
import { getRawHealthMetrics } from '../processor/healthMetricTypes.ts'
import { loadHealthImportConfig } from '../server/config.ts'
import { privateDirectory, atomicJson } from '../server/withings/storage.ts'
import { dateRange } from '../server/withings/probe.ts'
import type { SleepRecord } from '../src/types/sleep.ts'

async function main() {
  if (loadHealthImportConfig().role === 'display-only') throw new Error('display-only')
  const args = process.argv.slice(2)
  if (args.length !== 6 || args[0] !== '--probe' || args[2] !== '--from' || args[4] !== '--to') throw new Error('Use --probe RUN_DIRECTORY --from YYYY-MM-DD --to YYYY-MM-DD')
  const days = dateRange(args[3], args[5])
  const range = { start: Date.parse(`${days[0]}T00:00:00+09:00`), end: Date.parse(`${days.at(-1)}T00:00:00+09:00`) + 86400000 }
  const probeDir = await realpath(resolve(args[1]))
  const probeRoot = await realpath(resolve('server-data/withings/probe'))
  const rel = relative(probeRoot, probeDir)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Use a private Withings probe run')
  const manifest = JSON.parse(await readFile(join(probeDir, 'manifest.json'), 'utf8'))
  if (manifest.complete !== true || !Array.isArray(manifest.observations)) throw new Error('Incomplete probe manifest')
  if (manifest.timezone !== 'Asia/Tokyo' || typeof manifest.from !== 'string' || typeof manifest.to !== 'string' || days[0] < manifest.from || days.at(-1)! > manifest.to) throw new Error('Comparison dates must be covered by the Tokyo probe')
  const inputFiles: { file: string; body: unknown }[] = []
  const summaries: Record<string, unknown>[] = []
  const activityInputs: { file: string; body: unknown }[] = []
  const evidence: { file: string; sha256: string }[] = []
  let incomplete = 0
  for (const o of manifest.observations) {
    if (o.pagination === 'incomplete-more-returned' || !['records-returned', 'no-records'].includes(o.result)) incomplete++
    if (!o.rawFile) continue
    if (basename(o.rawFile) !== o.rawFile || !/^\d+\.json$/.test(o.rawFile)) throw new Error('Unsafe raw filename')
    const body = JSON.parse(await readFile(join(probeDir, o.rawFile), 'utf8'))
    const sha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex')
    if (sha256 !== o.sha256) throw new Error('Raw hash mismatch')
    evidence.push({ file: o.rawFile, sha256 })
    if (o.path === '/v2/sleep' && o.params.action === 'get') inputFiles.push({ file: o.rawFile, body })
    if (o.params.action === 'getactivity') activityInputs.push({ file: o.rawFile, body: { ...body, activities: Array.isArray(body.activities) ? body.activities.filter((a: unknown) => isObject(a) && typeof a.date === 'string' && days.includes(a.date)) : [] } })
    if (o.name.startsWith('summary-') && Array.isArray(body.series)) summaries.push(...body.series.filter(isObject))
  }
  // Detail endpoint does not reliably expose device IDs: quarantine a model if several devices share it.
  const models = new Map<string, Set<string>>()
  for (const s of summaries) {
    const model = String(s.model_id ?? s.model ?? 'unknown')
    const devices = models.get(model) ?? new Set<string>()
    if (typeof s.hash_deviceid === 'string') devices.add(s.hash_deviceid)
    models.set(model, devices)
  }
  const ambiguousModels = [...models].filter(([, ids]) => ids.size > 1).map(([model]) => model)
  const normalized = normalizeWithings(inputFiles, 'local-owner', range, ambiguousModels)
  const config = loadHealthImportConfig()
  const legacy: SleepRecord[] = [], legacyEvidence: { file: string; sha256: string; rejected: number }[] = []
  const legacyHealth: unknown[] = []
  const files = (await readdir(config.watchDir)).filter(f => {
    const match = /^HealthAutoExport-(\d{4}-\d{2}-\d{2})\.json$/.exec(f)
    return !!match && Date.parse(match[1]) >= range.start - 2 * 86400000 && Date.parse(match[1]) <= range.end + 2 * 86400000
  }).sort()
  if (!files.length) throw new Error('No matching legacy raw exports; comparison cannot be completed')
  for (const file of files) {
    const text = await readFile(join(config.watchDir, file), 'utf8')
    const result = processHealthAutoExportText({ sourceFile: file, text })
    legacyHealth.push({ data: { metrics: (getRawHealthMetrics(JSON.parse(text)) ?? []).filter(m => ['heart_rate', 'respiratory_rate', 'heart_rate_variability', 'step_count', 'walking_running_distance', 'active_energy'].includes(String(m.name))) } })
    legacyEvidence.push({ file, sha256: createHash('sha256').update(text).digest('hex'), rejected: result.rejectedRows })
    for (const record of result.records) {
      const start = Math.max(range.start, Date.parse(record.start ?? '')), end = Math.min(range.end, Date.parse(record.end ?? ''))
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) legacy.push({ ...record,
        start: new Date(start).toISOString(), end: new Date(end).toISOString(), startDate: new Date(start).toISOString(), endDate: new Date(end).toISOString(), durationMinutes: (end - start) / 60000 })
    }
  }
  const uniqueLegacy = [...new Map(legacy.map(x => [getCanonicalRecordId(x), x])).values()]
  const bySource = Object.fromEntries([...new Set(uniqueLegacy.map(x => x.sourceKey))].sort().map(source => [source,
    compareSleep(normalized.records, uniqueLegacy.filter(x => x.sourceKey === source), range)]))
  const withingsLegacy = uniqueLegacy.filter(x => /withings/i.test([x.sourceKey, x.sourceName, x.sourceApp].join(' ')))
  const api = processCanonicalSleep(normalized.records), old = processCanonicalSleep(withingsLegacy)
  // Diagnostic experiment only: never publish the mixed-source result as the selected data.
  const mixed = processCanonicalSleep([...normalized.records, ...withingsLegacy])
  const repeated = normalizeWithings([...inputFiles, ...inputFiles], 'local-owner', range, ambiguousModels)
  const idempotent = JSON.stringify(normalized.records) === JSON.stringify(repeated.records) && JSON.stringify(normalized.points) === JSON.stringify(repeated.points)
  const comparison = compareSleep(normalized.records, withingsLegacy, range)
  const sessions = [...new Map(summaries.map(s => [String(s.id), s])).values()].filter(s => typeof s.startdate === 'number' && typeof s.enddate === 'number' && s.startdate * 1000 >= range.start && s.enddate * 1000 <= range.end)
  const sessionChecks = sessions.map(s => {
    const window = { start: Number(s.startdate) * 1000, end: Number(s.enddate) * 1000 }
    const data = isObject(s.data) ? s.data : {}
    return { id: s.id, matches: ['asleep_core', 'asleep_deep', 'asleep_rem'].map((stage, i) => intervalSeconds(recordIntervals(normalized.records, window, stage)) === data[['lightsleepduration', 'deepsleepduration', 'remsleepduration'][i]]) }
  })
  const awakeApi = recordIntervals(normalized.records, range, 'awake')
  const awakeLegacy = recordIntervals(withingsLegacy, range, 'awake')
  const sessionWindows = summaries.filter(s => typeof s.startdate === 'number' && typeof s.enddate === 'number').map(s => ({ start: Number(s.startdate) * 1000, end: Number(s.enddate) * 1000 }))
  const awakeCheck = { apiInsideSummarySeconds: intersectionSeconds(awakeApi, sessionWindows), legacyInsideSummarySeconds: intersectionSeconds(awakeLegacy, sessionWindows),
    apiOutsideSummarySeconds: intervalSeconds(awakeApi) - intersectionSeconds(awakeApi, sessionWindows), legacyOutsideSummarySeconds: intervalSeconds(awakeLegacy) - intersectionSeconds(awakeLegacy, sessionWindows),
    everySummaryIntervalMatches: sessionWindows.every(w => {
      const a = recordIntervals(normalized.records, w, 'awake'), b = recordIntervals(withingsLegacy, w, 'awake')
      return intervalSeconds(a) === intersectionSeconds(a, b) && intervalSeconds(b) === intersectionSeconds(a, b)
    }) }
  const activity = normalizeWithingsActivity(activityInputs)
  const legacyHealthResult = legacyHealthInventory(legacyHealth, range)
  const activityComparisons = activity.records.flatMap(a => legacyHealthResult.daily.filter(b => b.date === a.date).map(b => {
    const apiValue = a[{ steps: 'steps', distance: 'distanceMeters', calories: 'activeEnergyKcal' }[b.metric]!]
    return { date: b.date, apiSource: a.sourceKey, legacySource: b.source, metric: b.metric, unit: b.unit,
      apiValue, legacyValue: b.value, difference: typeof apiValue === 'number' && a.timezone === 'Asia/Tokyo' ? apiValue - b.value : null,
      comparableTimeZone: a.timezone === 'Asia/Tokyo', samePhysicalSourceConfirmed: false }
  }))
  const root = resolve('server-data/withings/comparison')
  await privateDirectory(root)
  const output = join(root, randomUUID())
  await privateDirectory(output)
  const summary = { range, boundaryHour: 18, edgeDaysMayBePartial: true, incompleteRequests: incomplete,
    rawFiles: inputFiles.length, normalizedRecords: normalized.records.length, normalizedPoints: normalized.points.length,
    legacyFiles: files.length, legacyRows: legacy.length, uniqueLegacyRecords: uniqueLegacy.length, withingsLegacyRecords: withingsLegacy.length,
    diagnostics: normalized.diagnostics, idempotent, comparison, bySource,
    sessionChecks, awakeCheck, health: { api: pointInventory(normalized.points), legacy: legacyHealthResult.groups, activityComparisons,
      notes: ['Heart rate Avg/Min/Max rows are not direct point samples.', 'Apple HRV has no measurement-window evidence; do not equate to sdnn_1 or rmssd.', 'No respiratory rows means unavailable in this export, not a zero value.', 'Activity compared per source; do not sum different trackers.'] },
    apiDays: api.sleepDays, legacyDays: old.sleepDays,
    apiBlocks: api.blocks.map(b => ({ start: b.start, end: b.end, sleepDay: b.sleepDay, blockType: b.blockType, durationMinutes: b.durationMinutes })),
    legacyBlocks: old.blocks.map(b => ({ start: b.start, end: b.end, sleepDay: b.sleepDay, blockType: b.blockType, durationMinutes: b.durationMinutes })),
    mixed: { adopted: mixed.integration.adoptedBlockIds.length, duplicates: mixed.integration.excludedDuplicateBlockIds.length, pending: mixed.integration.pendingOverlapBlockIds.length,
      adoptedOverlapsSeconds: mixed.blocks.reduce((sum, a, i) => sum + mixed.blocks.slice(i + 1).reduce((n, b) => n + intersectionSeconds([{ start: Date.parse(a.start ?? ''), end: Date.parse(a.end ?? '') }], [{ start: Date.parse(b.start ?? ''), end: Date.parse(b.end ?? '') }]), 0), 0) },
    warnings: ['Existing Processor block durations include merged gaps; use interval union for asleep seconds.', 'Light/Core is display mapping, not physiological equivalence.', 'Mixed-source result is diagnostic only; explicit source cutover required.',
      ...(incomplete ? ['Probe contains failed or incompletely paginated requests; do not treat this comparison as complete coverage.'] : []),
      ...(normalized.diagnostics.length ? ['Some source data was quarantined; inspect normalization diagnostics.'] : []),
      ...(!withingsLegacy.length ? ['No legacy Withings sleep records found; equality is not established.'] : [])] }
  await atomicJson(join(output, 'comparison.json'), summary)
  await atomicJson(join(output, 'withings-points.json'), normalized.points)
  await atomicJson(join(output, 'withings-activity.json'), activity)
  await atomicJson(join(output, 'evidence.json'), { probe: evidence, legacy: legacyEvidence, probeManifestSha256: createHash('sha256').update(JSON.stringify(manifest)).digest('hex') })
  for (const [name, records, result] of [['withings', normalized.records, api], ['apple-health-withings', withingsLegacy, old]] as const) {
    const snapshotRoot = join(output, name)
    await privateDirectory(snapshotRoot)
    const bundle = comparisonSnapshot(records, result, summary.warnings)
    await writeFile(join(snapshotRoot, 'normalized-input.json'), bundle.inputText)
    await publishProcessedSnapshot({ processedDataRoot: join(output, name), processingConfig: DEFAULT_PROCESSOR_CONFIG,
      identityPolicyVersion: PROCESSOR_IDENTITY_POLICY_VERSION, processorVersion: 'o16c-comparison-v1',
      content: bundle.content })
  }
  await atomicJson(join(output, 'complete.json'), { complete: true, purpose: 'isolated-comparison' })
  console.log(JSON.stringify({ output, normalizedRecords: summary.normalizedRecords, legacyRecords: withingsLegacy.length,
    idempotent, diagnosticCount: normalized.diagnostics.length, incompleteRequests: incomplete, sourceCount: Object.keys(bySource).length,
    sessionsChecked: sessionChecks.length, sessionsMatched: sessionChecks.filter(x => x.matches.every(Boolean)).length,
    mixed: summary.mixed }, null, 2))
}
main().catch(error => {
  console.error('Comparison failed; no production data was published.')
  if (error instanceof Error) console.error(error.name, error.stack?.split('\n').slice(1, 3).join('\n'))
  process.exitCode = 1
})
