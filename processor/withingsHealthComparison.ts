import { createHash } from 'node:crypto'
import { getRawHealthMetrics } from './healthMetricTypes.ts'
import { parseHealthDateInTimeZone, formatDateInTimeZone } from './time.ts'
import { isObject, type Interval, type WithingsInput, type WithingsPoint } from './withings.ts'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function activityValue(metric: string, unit: string, value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (metric === 'steps' && unit === 'count') return value
  if (metric === 'distance' && ['m', 'km'].includes(unit)) return value * (unit === 'km' ? 1000 : 1)
  if (metric === 'calories' && ['kcal', 'kJ'].includes(unit)) return value / (unit === 'kJ' ? 4.184 : 1)
  return null
}
export function normalizeWithingsActivity(inputs: WithingsInput[]) {
  const records = new Map<string, Record<string, unknown>>()
  const conflicts = new Set<string>()
  for (const input of inputs) {
    if (!isObject(input.body) || !Array.isArray(input.body.activities)) continue
    for (const row of input.body.activities) {
      if (!isObject(row) || typeof row.date !== 'string') continue
      const sourceKey = `withings_activity_${hash([row.hash_deviceid ?? row.deviceid ?? null, row.brand, row.modelid, row.model]).slice(0, 24)}`
      const key = hash([sourceKey, row.date, row.timezone])
      const value = { sourceKey, date: row.date, timezone: row.timezone ?? null, brand: row.brand ?? null,
        model: row.model ?? null, isTracker: row.is_tracker ?? null,
        steps: activityValue('steps', 'count', row.steps), distanceMeters: activityValue('distance', 'm', row.distance),
        activeEnergyKcal: activityValue('calories', 'kcal', row.calories) }
      if (conflicts.has(key)) continue
      if (records.has(key) && JSON.stringify(records.get(key)) !== JSON.stringify(value)) { records.delete(key); conflicts.add(key) }
      else records.set(key, value)
    }
  }
  return { records: [...records.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), conflictingDays: conflicts.size }
}

/** Inventory only: HR averages and unspecified Apple HRV are not equated to API samples. */
export function legacyHealthInventory(inputs: unknown[], range: Interval) {
  const groups = new Map<string, { metric: string; source: string; unit: string; rows: Set<string>; dates: Set<string>; valueFields: Set<string>; missingValueRows: number }>()
  const daily = new Map<string, { date: string; source: string; metric: string; unit: string; value: number; rows: Set<string> }>()
  const names: Record<string, string> = { step_count: 'steps', walking_running_distance: 'distance', active_energy: 'calories' }
  for (const input of inputs) for (const metric of getRawHealthMetrics(input) ?? []) {
    const name = String(metric.name)
    if (!['heart_rate', 'respiratory_rate', 'heart_rate_variability', ...Object.keys(names)].includes(name) || !Array.isArray(metric.data)) continue
    for (const raw of metric.data) {
      if (!isObject(raw)) continue
      const date = parseHealthDateInTimeZone(typeof raw.date === 'string' ? raw.date : undefined, 'Asia/Tokyo')
      if (!date || date.getTime() < range.start || date.getTime() >= range.end) continue
      const source = typeof raw.source === 'string' && raw.source.trim() ? raw.source : 'unknown', unit = String(metric.units ?? 'unknown')
      const key = JSON.stringify([name, source, unit]), rowId = hash(raw)
      const group = groups.get(key) ?? { metric: name, source, unit, rows: new Set<string>(), dates: new Set<string>(), valueFields: new Set<string>(), missingValueRows: 0 }
      if (group.rows.has(rowId)) continue
      group.rows.add(rowId)
      const day = formatDateInTimeZone(date, 'Asia/Tokyo')
      group.dates.add(day)
      const fields = ['qty', 'Avg', 'Min', 'Max'].filter(f => typeof raw[f] === 'number' && Number.isFinite(raw[f]))
      fields.forEach(f => group.valueFields.add(f))
      if (!fields.length) group.missingValueRows++
      groups.set(key, group)
      if (!(name in names)) continue
      const value = activityValue(names[name], unit, raw.qty)
      if (value === null) continue
      const dailyKey = JSON.stringify([day, source, names[name]])
      const bucket = daily.get(dailyKey) ?? { date: day, source, metric: names[name], unit: { steps: 'count', distance: 'm', calories: 'kcal' }[names[name]]!, value: 0, rows: new Set<string>() }
      if (!bucket.rows.has(rowId)) { bucket.rows.add(rowId); bucket.value += value }
      daily.set(dailyKey, bucket)
    }
  }
  return { groups: [...groups.values()].map(g => ({ ...g, rows: g.rows.size, dates: [...g.dates].sort(), valueFields: [...g.valueFields].sort() })),
    daily: [...daily.values()].map(g => ({ ...g, rows: g.rows.size })) }
}
export function pointInventory(points: WithingsPoint[]) {
  return [...new Set(points.map(p => p.metric))].sort().map(metric => {
    const rows = points.filter(p => p.metric === metric)
    return { metric, samples: rows.length, zeroNeedsReview: rows.filter(p => p.zeroNeedsReview).length,
      unit: rows[0].unit, measurementWindow: rows[0].measurementWindow,
      dates: [...new Set(rows.map(p => formatDateInTimeZone(new Date(p.timestamp), 'Asia/Tokyo')))].sort() }
  })
}
