import { createHash } from 'node:crypto'
import type { SleepRecord, NormalizedSleepStage } from '../src/types/sleep.ts'

export type Interval = { start: number; end: number }
export function unionIntervals(input: Interval[]): Interval[] {
  const sorted = input.filter(x => Number.isFinite(x.start) && Number.isFinite(x.end) && x.end > x.start)
    .map(x => ({ ...x })).sort((a, b) => a.start - b.start || a.end - b.end)
  const result: Interval[] = []
  for (const x of sorted) {
    const last = result.at(-1)
    if (last && x.start <= last.end) last.end = Math.max(last.end, x.end)
    else result.push(x)
  }
  return result
}
export function intervalSeconds(input: Interval[]): number {
  return unionIntervals(input).reduce((sum, x) => sum + (x.end - x.start) / 1000, 0)
}
export function intersectionSeconds(a: Interval[], b: Interval[]): number {
  const left = unionIntervals(a), right = unionIntervals(b)
  let i = 0, j = 0, seconds = 0
  while (i < left.length && j < right.length) {
    seconds += Math.max(0, Math.min(left[i].end, right[j].end) - Math.max(left[i].start, right[j].start)) / 1000
    if (left[i].end < right[j].end) i++; else j++
  }
  return seconds
}
export function isObject(x: unknown): x is Record<string, unknown> { return !!x && typeof x === 'object' && !Array.isArray(x) }
const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 24)
const stages: Record<number, NormalizedSleepStage> = { 0: 'awake', 1: 'asleep_core', 2: 'asleep_deep', 3: 'asleep_rem', 4: 'asleep_unspecified', 5: 'asleep_unspecified' }
export type WithingsRecord = SleepRecord & { provenance: { provider: 'withings'; originalState: number; manual: boolean; model: string; rawFiles: string[] } }
export type WithingsInput = { file: string; body: unknown }
export type WithingsPoint = { id: string; sourceKey: string; timestamp: string; metric: string; unit: string; value: number; measurementWindow: string; rawFiles: string[]; zeroNeedsReview: boolean }
type Candidate = Interval & { state: number; sourceKey: string; model: string; file: string }

/** One acquisition run only. Conflicting states/values are quarantined, never guessed. */
export function normalizeWithings(inputs: WithingsInput[], accountKey: string, range: Interval, ambiguousModels: string[] = []) {
  if (!accountKey || !Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end <= range.start) throw new Error('Explicit account and valid range required')
  const diagnostics: { code: string; file?: string; seconds?: number }[] = []
  const candidates: Candidate[] = []
  const points = new Map<string, WithingsPoint>()
  const conflictingPoints = new Set<string>()
  const metrics: Record<string, [string, string]> = { hr: ['bpm', 'sample'], rr: ['breaths_per_min', 'sample'], sdnn_1: ['ms', '1_minute'], rmssd: ['ms', 'few_seconds'], hrv_quality: ['score', 'unspecified'] }
  for (const input of inputs) {
    const series = isObject(input.body) ? input.body.series : null
    const rows = Array.isArray(series) ? series : isObject(series) && 'startdate' in series ? [series] : null
    if (!rows) { diagnostics.push({ code: 'invalid_series', file: input.file }); continue }
    for (const row of rows) {
      if (!isObject(row) || typeof row.startdate !== 'number' || typeof row.enddate !== 'number' || !Number.isFinite(row.startdate) || !Number.isFinite(row.enddate) || row.enddate <= row.startdate) {
        diagnostics.push({ code: 'invalid_interval', file: input.file }); continue
      }
      const model = String(row.model_id ?? row.model ?? (isObject(input.body) ? input.body.model : undefined) ?? 'unknown')
      if (ambiguousModels.includes(model)) { diagnostics.push({ code: 'ambiguous_device', file: input.file }); continue }
      const sourceKey = `withings_api_${hash([accountKey, model])}`
      const start = Math.max(range.start, row.startdate * 1000), end = Math.min(range.end, row.enddate * 1000)
      if (end <= start) continue
      if (typeof row.state !== 'number' || !(row.state in stages)) {
        diagnostics.push({ code: row.state === 15 ? 'out_of_bed' : 'unknown_state', file: input.file })
      }
      candidates.push({ start, end, state: typeof row.state === 'number' && (row.state in stages || row.state === 15) ? row.state : -1, sourceKey, model, file: input.file })
      for (const [metric, [unit, measurementWindow]] of Object.entries(metrics)) {
        if (!isObject(row[metric])) continue
        for (const [time, value] of Object.entries(row[metric])) {
          const timestamp = Number(time) * 1000
          if (!Number.isFinite(timestamp) || timestamp < start || timestamp >= end) continue
          if (typeof value !== 'number' || !Number.isFinite(value)) { diagnostics.push({ code: 'invalid_metric_value', file: input.file }); continue }
          const id = hash([sourceKey, metric, timestamp])
          if (conflictingPoints.has(id)) continue
          const old = points.get(id)
          if (old && old.value !== value) { points.delete(id); conflictingPoints.add(id); diagnostics.push({ code: 'conflicting_metric', file: input.file }); continue }
          points.set(id, old ? { ...old, rawFiles: [...new Set([...old.rawFiles, input.file])].sort() } : {
            id, sourceKey, timestamp: new Date(timestamp).toISOString(), metric, unit, measurementWindow, value,
            rawFiles: [input.file], zeroNeedsReview: value === 0 && ['sdnn_1', 'rmssd', 'hrv_quality'].includes(metric),
          })
        }
      }
    }
  }
  const records: WithingsRecord[] = []
  for (const sourceKey of [...new Set(candidates.map(x => x.sourceKey))].sort()) {
    const source = candidates.filter(x => x.sourceKey === sourceKey)
    const boundaries = [...new Set(source.flatMap(x => [x.start, x.end]))].sort((a, b) => a - b)
    const starts = new Map<number, Candidate[]>(), ends = new Map<number, Candidate[]>()
    for (const candidate of source) {
      const a = starts.get(candidate.start) ?? [], b = ends.get(candidate.end) ?? []
      a.push(candidate); b.push(candidate)
      starts.set(candidate.start, a); ends.set(candidate.end, b)
    }
    const active = new Set<Candidate>()
    const pieces: (Candidate & { files: string[] })[] = []
    for (let i = 0; i < boundaries.length - 1; i++) {
      const start = boundaries[i], end = boundaries[i + 1]
      for (const c of ends.get(start) ?? []) active.delete(c)
      for (const c of starts.get(start) ?? []) active.add(c)
      const covering = [...active]
      if (!covering.length) continue
      if (new Set(covering.map(x => x.state)).size !== 1) { diagnostics.push({ code: 'conflicting_stages', seconds: (end - start) / 1000 }); continue }
      const files = [...new Set(covering.map(x => x.file))].sort()
      const previous = pieces.at(-1)
      if (previous && previous.end === start && previous.state === covering[0].state) {
        previous.end = end; previous.files = [...new Set([...previous.files, ...files])].sort()
      } else pieces.push({ ...covering[0], start, end, files })
    }
    for (const p of pieces) {
      if (!(p.state in stages)) continue
      const stage = stages[p.state], start = new Date(p.start).toISOString(), end = new Date(p.end).toISOString()
      records.push({ id: `withings-${hash([sourceKey, p.state, start, end])}`, sourceKey, sourceFormat: 'withings_api',
        value: stage, stage, start, end, startDate: start, endDate: end, durationMinutes: (p.end - p.start) / 60000,
        originalValue: String(p.state), sourceApp: 'Withings', sourceName: 'Withings API', sourceLabel: 'Withings API',
        deviceName: p.model, hasStartDate: true, hasEndDate: true, hasSource: true,
        provenance: { provider: 'withings', originalState: p.state, manual: p.state === 4, model: p.model, rawFiles: p.files } })
    }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), points: [...points.values()].sort((a, b) => a.id.localeCompare(b.id)), diagnostics }
}

export function recordIntervals(records: SleepRecord[], range: Interval, stage?: string): Interval[] {
  return records.filter(x => stage ? x.stage === stage : x.stage?.startsWith('asleep')).map(x => ({
    start: Math.max(range.start, Date.parse(x.start ?? x.startDate ?? '')),
    end: Math.min(range.end, Date.parse(x.end ?? x.endDate ?? '')),
  })).filter(x => Number.isFinite(x.start) && Number.isFinite(x.end) && x.end > x.start)
}

export function compareSleep(api: SleepRecord[], legacy: SleepRecord[], range: Interval) {
  const a = recordIntervals(api, range), b = recordIntervals(legacy, range)
  const overlapSeconds = intersectionSeconds(a, b)
  const apiSeconds = intervalSeconds(a), legacySeconds = intervalSeconds(b)
  return { apiSeconds, legacySeconds, overlapSeconds, apiOnlySeconds: apiSeconds - overlapSeconds, legacyOnlySeconds: legacySeconds - overlapSeconds,
    stages: Object.fromEntries(['awake', 'asleep_core', 'asleep_deep', 'asleep_rem', 'asleep_unspecified'].map(stage => [stage, {
      apiSeconds: intervalSeconds(recordIntervals(api, range, stage)), legacySeconds: intervalSeconds(recordIntervals(legacy, range, stage)),
      overlapSeconds: intersectionSeconds(recordIntervals(api, range, stage), recordIntervals(legacy, range, stage)),
    }])) }
}
