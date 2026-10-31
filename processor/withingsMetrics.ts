import { createHash } from 'node:crypto'
import type { ClassifiedProcessorSleepBlock } from './types.ts'
import type { WithingsPoint } from './withings.ts'

/** Bounded-memory aggregation; HRV subtype remains explicit throughout the snapshot. */
export function withingsMetricAccumulator(blocks: ClassifiedProcessorSleepBlock[]) {
  const sorted = blocks.filter(b => b.start && b.end).sort((a, b) => Date.parse(a.start!) - Date.parse(b.start!))
  const buckets = new Map<string, { block: ClassifiedProcessorSleepBlock; metric: string; source: string; count: number; sum: number; min: number; max: number; files: Set<string> }>()
  const names: Record<string, string> = { hr: 'heart_rate', rr: 'respiratory_rate', sdnn_1: 'heart_rate_variability' }
  const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
  return {
    add(points: WithingsPoint[]) {
      for (const p of points) {
        if (!(p.metric in names) || p.zeroNeedsReview) continue
        const time = Date.parse(p.timestamp)
        let lo = 0, hi = sorted.length
        while (lo < hi) { const mid = (lo + hi) >>> 1; if (Date.parse(sorted[mid].start!) <= time) lo = mid + 1; else hi = mid }
        const block = sorted[lo - 1]
        if (!block || time >= Date.parse(block.end!) || !block.sourceKeys.includes(p.sourceKey)) continue
        const key = hash([block.blockId, p.metric, p.sourceKey])
        const b = buckets.get(key) ?? { block, metric: p.metric, source: p.sourceKey, count: 0, sum: 0, min: Infinity, max: -Infinity, files: new Set<string>() }
        b.count++; b.sum += p.value; b.min = Math.min(b.min, p.value); b.max = Math.max(b.max, p.value)
        p.rawFiles.forEach(file => b.files.add(file))
        buckets.set(key, b)
      }
    },
    finish(activity: Record<string, unknown>[]): Record<string, unknown>[] {
      const records: Record<string, unknown>[] = [...buckets].map(([id, b]) => ({ metricRecordId: id,
        metricName: names[b.metric], metricGroup: 'vitals', aggregation: 'sleep_window_summary', granularity: 'sleep_block',
        date: null, sleepDay: b.block.sleepDay, sleepDayBoundaryHour: 18, sleepBlockId: b.block.blockId,
        sleepBlockType: b.block.blockType, isMainSleep: b.block.isMainSleep, windowStart: b.block.start, windowEnd: b.block.end,
        timeZone: 'Asia/Tokyo', value: null, valueAvg: b.sum / b.count, valueMin: b.min, valueMax: b.max, valueCount: b.count,
        unit: b.metric === 'hr' ? 'bpm' : b.metric === 'rr' ? 'breaths_per_min' : 'ms',
        sourceKey: b.source, sourceName: 'Withings API', sourceFileCount: b.files.size, sourceRowCount: b.count,
        provider: 'withings', method: b.metric === 'sdnn_1' ? 'SDNN1' : 'sample',
        measurementWindowSeconds: b.metric === 'sdnn_1' ? 60 : null,
        qualityPolicy: 'HRV zero values excluded; provider quality samples retained separately; no inferred quality threshold',
      }))
      const fields = { steps: ['step_count', 'count'], distanceMeters: ['walking_running_distance', 'm'], activeEnergyKcal: ['active_energy', 'kcal'] }
      for (const a of activity) {
        if (a.timezone !== 'Asia/Tokyo' || typeof a.date !== 'string') continue
        const start = new Date(`${a.date}T00:00:00+09:00`)
        for (const [field, [metricName, unit]] of Object.entries(fields)) {
          if (typeof a[field] !== 'number' || !Number.isFinite(a[field])) continue
          records.push({ metricRecordId: hash([a.sourceKey, a.date, metricName]), metricName, metricGroup: 'activity', aggregation: 'daily_total',
            granularity: 'day', date: a.date, sleepDay: null, sleepDayBoundaryHour: null, sleepBlockId: null, sleepBlockType: null, isMainSleep: null,
            windowStart: start.toISOString(), windowEnd: new Date(start.getTime() + 86400000).toISOString(), timeZone: a.timezone,
            value: a[field], valueAvg: null, valueMin: null, valueMax: null, valueCount: 1, unit,
            sourceKey: a.sourceKey, sourceName: 'Withings API', sourceFileCount: 1, sourceRowCount: 1,
            provider: 'withings', brand: a.brand, model: a.model, isTracker: a.isTracker })
        }
      }
      return records.sort((a, b) => String(a.metricRecordId).localeCompare(String(b.metricRecordId)))
    },
  }
}
