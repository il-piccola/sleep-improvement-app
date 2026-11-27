import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { atomicJson, privateDirectory } from './storage.ts'
import { object, WithingsError } from './client.ts'
import { extractRows, dateRange } from './probe.ts'
import { normalizeWithings } from '../../processor/withings.ts'
import { normalizeWithingsActivity } from '../../processor/withingsHealthComparison.ts'
import { processCanonicalSleep } from '../../processor/canonicalSleep.ts'
import { comparisonSnapshot } from '../../processor/withingsSnapshot.ts'
import { withingsMetricAccumulator } from '../../processor/withingsMetrics.ts'
import { pruneWithingsSnapshots, publishWithingsSnapshot } from './snapshots.ts'
import { DEFAULT_PROCESSOR_CONFIG, PROCESSOR_IDENTITY_POLICY_VERSION } from '../../processor/types.ts'

export type Request = (path: string, params: Record<string, string>) => Promise<Record<string, unknown>>
type Ref = { run: string; day: string; hash: string }
type Day = { summary: Record<string, unknown>[]; detail: Record<string, unknown>; activity: Record<string, unknown> }
export type SyncState = { version: 1; revision: string; account: string; from: string; days: Record<string, Ref>;
  cursor: number; reconcileIndex: number; snapshot: string; contentHash: string; processedAt: string; latestMeasurementAt: string | null;
  snapshotFingerprint?: string; previousSnapshot?: string }
type Pending = { version: 1; id: string; base: string | null; account: string; from: string; days: string[];
  done: Record<string, Ref>; cursor: number; reconcileIndex: number; started: number }
export class SyncError extends Error {
  readonly kind: string
  constructor(kind: string) { super(kind); this.kind = kind }
}
const digest = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
export const accountKey = (userid: string) => digest(['withings', userid])
const shift = (date: string, n: number) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10)
export const tokyoDate = (time = Date.now()) => new Date(time + 9 * 3600000).toISOString().slice(0, 10)
function daysBetween(from: string, to: string) {
  dateRange(from, from); dateRange(to, to)
  const count = (Date.parse(to) - Date.parse(from)) / 86400000 + 1
  if (count < 1 || count > 3660) throw new SyncError('invalid-history-range')
  return Array.from({ length: count }, (_, i) => shift(from, i))
}
async function optional<T>(path: string): Promise<T | null> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T }
  catch (e) { if (object(e) && e.code === 'ENOENT') return null; throw new SyncError('invalid-local-state') }
}
export async function syncState(root: string) { return optional<SyncState>(join(root, 'current.json')) }

/** TCP ownership is OS-released on process death; no stale-file lock stealing. Local single runner. */
export async function withSyncLock<T>(work: () => Promise<T>, port = 8789): Promise<T> {
  const server = createServer(socket => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once('error', () => reject(new SyncError('sync-already-running')))
    server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve)
  })
  try { return await work() } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
}

/** Persist every page before following its offset. Repeated pages/offsets fail closed. */
export async function fetchPages(request: Request, path: string, params: Record<string, string>, kind: 'summary' | 'activity',
  save: (body: Record<string, unknown>, page: number) => Promise<void>) {
  const rows: Record<string, unknown>[] = [], seen = new Set<string>(), offsets = new Set<string>()
  let offset: string | undefined
  for (let page = 0; page < 100; page++) {
    const body = await request(path, { ...params, ...(offset === undefined ? {} : { offset }) })
    await save(body, page)
    const part = extractRows(body, kind), signature = digest(part)
    if (seen.has(signature)) throw new SyncError('pagination-repeated-page')
    seen.add(signature); rows.push(...part)
    if (body.more === undefined || body.more === false || body.more === 0) return rows
    if (body.more !== true && body.more !== 1) throw new SyncError('pagination-invalid-more')
    if (!part.length || !(typeof body.offset === 'number' && Number.isSafeInteger(body.offset) && body.offset >= 0)) throw new SyncError('pagination-invalid-offset')
    offset = String(body.offset)
    if (offsets.has(offset)) throw new SyncError('pagination-repeated-offset')
    offsets.add(offset)
  }
  throw new SyncError('pagination-limit')
}

async function readDay(root: string, ref: Ref): Promise<Day> {
  if (!/^[a-f0-9-]{36}$/.test(ref.run) || !/^\d{4}-\d{2}-\d{2}$/.test(ref.day)) throw new SyncError('invalid-reference')
  const value = await optional<Day>(join(root, 'runs', ref.run, `${ref.day}.json`))
  if (!value || digest(value) !== ref.hash) throw new SyncError('raw-hash-mismatch')
  return value
}
function clipDetail(body: Record<string, unknown>, day: string) {
  const start = Date.parse(`${day}T00:00:00+09:00`) / 1000, end = start + 86400
  const rows = extractRows(body, 'detail')
  if (rows.some(row => typeof row.startdate !== 'number' || typeof row.enddate !== 'number' || !Number.isFinite(row.startdate) || !Number.isFinite(row.enddate) || row.enddate <= row.startdate)) throw new SyncError('invalid-detail-interval')
  return { ...body, series: rows.map(row => ({ ...row,
    startdate: Math.max(start, Number(row.startdate)), enddate: Math.min(end, Number(row.enddate)),
  })).filter(row => row.enddate > row.startdate) }
}
function hasSleep(body: Record<string, unknown>) { return extractRows(body, 'detail').some(r => [1, 2, 3, 4, 5].includes(Number(r.state))) }
const summaryFields = 'lightsleepduration,deepsleepduration,remsleepduration,wakeupduration,total_sleep_time,sleep_score'

export async function syncOnce(options: { root: string; account: string; request: Request; from?: string; today?: string;
  maxDays?: number; acceptEmpty?: string[]; checkpoint?: (name: string) => Promise<void> }) {
  const { root, account, request } = options, today = options.today ?? tokyoDate()
  const checkpoint = options.checkpoint ?? (async () => {})
  const maxDays = options.maxDays ?? 7
  if (!Number.isInteger(maxDays) || maxDays < 1 || maxDays > 14) throw new SyncError('invalid-batch-size')
  await privateDirectory(root)
  const statusPath = join(root, 'status.json'), pendingPath = join(root, 'pending.json')
  const previousStatus = await optional<Record<string, unknown>>(statusPath) ?? {}
  const status: Record<string, unknown> = { ...previousStatus, lastAttemptAt: new Date().toISOString(), state: 'running', error: null, requiresReauthorization: false }
  await atomicJson(statusPath, status)
  try {
    const current = await syncState(root)
    if (current && (current.version !== 1 || current.account !== account)) throw new SyncError('account-or-version-mismatch')
    let pending = await optional<Pending>(pendingPath)
    if (pending && pending.id === current?.revision) { await rm(pendingPath); pending = null }
    const from = options.from ?? pending?.from ?? current?.from
    if (!from) throw new SyncError('explicit-initial-history-required')
    const history = daysBetween(from, today)
    if (current && from > current.from) throw new SyncError('history-shrink-not-supported')
    if (pending && (pending.version !== 1 || pending.base !== (current?.revision ?? null) || pending.account !== account || pending.from !== from)) throw new SyncError('pending-state-mismatch')
    if (!pending) {
      const started = Math.floor(Date.now() / 1000)
      const id = randomUUID(), run = join(root, 'runs', id)
      await privateDirectory(run)
      let cursor = current?.cursor ?? 0
      const changed = new Set<string>()
      if (current?.cursor) {
        const delta = await fetchPages(request, '/v2/sleep', { action: 'getsummary', lastupdate: String(Math.max(0, current.cursor - 300)), data_fields: summaryFields }, 'summary',
          (body, page) => atomicJson(join(run, `delta-${page}.json`), body))
        const changedIds = new Set(delta.map(s => String(s.id)))
        for (const row of delta) {
          if (typeof row.modified === 'number' && Number.isFinite(row.modified)) cursor = Math.max(cursor, row.modified)
          if (typeof row.startdate !== 'number' || typeof row.enddate !== 'number' || row.enddate < row.startdate || row.enddate - row.startdate > 7 * 86400) throw new SyncError('invalid-summary-span')
          for (const day of daysBetween(tokyoDate(row.startdate * 1000), tokyoDate(row.enddate * 1000))) if (day >= from && day <= today) changed.add(day)
        }
        // A corrected session may move: re-read its previous location as well as its new one.
        for (const [day, ref] of Object.entries(current.days)) {
          const old = await readDay(root, ref)
          if (old.summary.some(s => changedIds.has(String(s.id)))) changed.add(day)
        }
      }
      const missing = history.filter(day => !current?.days[day])
      const historicalDay = history[(current?.reconcileIndex ?? 0) % history.length]
      const days = [...new Set([...missing, ...history.slice(-3), historicalDay, ...changed])].sort()
      pending = { version: 1, id, base: current?.revision ?? null, account, from, days, done: {}, cursor, reconcileIndex: ((current?.reconcileIndex ?? 0) + 1) % history.length, started }
      await atomicJson(pendingPath, pending)
      status.lastFetchSuccessAt = new Date().toISOString()
      status.pendingDays = pending.days.length - Object.keys(pending.done).length
      await atomicJson(statusPath, status)
    }
    status.pendingDays = pending.days.length - Object.keys(pending.done).length
    status.backfillRemainingDays = history.filter(day => !current?.days[day] && !pending!.done[day]).length
    await atomicJson(statusPath, status)
    const run = join(root, 'runs', pending.id)
    let fetched = 0
    for (const day of pending.days.filter(d => !pending!.done[d]).slice(0, maxDays)) {
      const summary = await fetchPages(request, '/v2/sleep', { action: 'getsummary', startdateymd: day, enddateymd: shift(day, 1), data_fields: summaryFields }, 'summary',
        (body, page) => atomicJson(join(run, `${day}-summary-${page}.json`), body))
      const start = Date.parse(`${day}T00:00:00+09:00`) / 1000
      const detail = await request('/v2/sleep', { action: 'get', startdate: String(start), enddate: String(start + 86400), data_fields: 'hr,rr,sdnn_1,rmssd,hrv_quality' })
      await atomicJson(join(run, `${day}-detail.json`), detail)
      if (detail.more !== undefined && detail.more !== false && detail.more !== 0) throw new SyncError('unexpected-detail-pagination')
      extractRows(detail, 'detail')
      const activityRows = await fetchPages(request, '/v2/measure', { action: 'getactivity', startdateymd: day, enddateymd: day, data_fields: 'steps,distance,calories' }, 'activity',
        (body, page) => atomicJson(join(run, `${day}-activity-${page}.json`), body))
      const value: Day = { summary, detail, activity: { activities: activityRows } }
      const previous = current?.days[day] ? await readDay(root, current.days[day]) : null
      if (previous && hasSleep(clipDetail(previous.detail, day)) && !hasSleep(clipDetail(detail, day)) && !options.acceptEmpty?.includes(day)) throw new SyncError(`empty-replacement-needs-review:${day}`)
      if (previous && !options.acceptEmpty?.includes(day)) {
        const priorRows = extractRows(previous.detail, 'detail'), nextRows = extractRows(detail, 'detail')
        const contains = (rows: Record<string, unknown>[], field: string) => rows.some(r => object(r[field]) && Object.keys(r[field]).length > 0)
        if (['hr', 'rr', 'sdnn_1', 'rmssd', 'hrv_quality'].some(field => contains(priorRows, field) && !contains(nextRows, field))) throw new SyncError(`missing-biomarkers-needs-review:${day}`)
        if (extractRows(previous.activity, 'activity').length && !activityRows.length) throw new SyncError(`empty-activity-needs-review:${day}`)
      }
      await atomicJson(join(run, `${day}.json`), value)
      await checkpoint('day-written')
      pending.done[day] = { run: pending.id, day, hash: digest(value) }
      // Bootstrap watermark only from stored, covered summaries; later deltas are fully enumerated.
      if (!current?.cursor) for (const s of summary) if (typeof s.modified === 'number' && Number.isFinite(s.modified)) pending.cursor = Math.max(pending.cursor, s.modified)
      await atomicJson(pendingPath, pending)
      status.pendingDays = pending.days.length - Object.keys(pending.done).length
      status.backfillRemainingDays = history.filter(d => !current?.days[d] && !pending!.done[d]).length
      fetched++
    }
    const remaining = pending.days.length - Object.keys(pending.done).length
    if (remaining) {
      await atomicJson(statusPath, { ...status, state: 'backfilling', pendingDays: remaining, lastFetchSuccessAt: new Date().toISOString() })
      return { committed: false, fetched, remaining }
    }
    const days = { ...current?.days }
    for (const [day, ref] of Object.entries(pending.done)) {
      // Identical raw data can keep its original provenance in the published snapshot.
      if (days[day]?.hash !== ref.hash) days[day] = ref
    }
    const inputs = [], activityInputs = [], models = new Map<string, Set<string>>()
    for (const [day, ref] of Object.entries(days).sort()) {
      const value = await readDay(root, ref)
      const clipped = clipDetail(value.detail, day)
      inputs.push({ file: `${ref.run}/${day}.json`, body: { ...clipped, series: clipped.series.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => !['hr', 'rr', 'sdnn_1', 'rmssd', 'hrv_quality'].includes(key)))) } })
      activityInputs.push({ file: `${ref.run}/${day}.json`, body: value.activity })
      for (const s of value.summary) {
        const model = String(s.model_id ?? s.model ?? 'unknown'), ids = models.get(model) ?? new Set<string>()
        if (typeof s.hash_deviceid === 'string') ids.add(s.hash_deviceid)
        models.set(model, ids)
      }
    }
    const lastDay = Object.keys(days).sort().at(-1)!
    const range = { start: Date.parse(`${from}T00:00:00+09:00`), end: Date.parse(`${shift(lastDay, 1)}T00:00:00+09:00`) }
    const ambiguousModels = [...models].filter(([, ids]) => ids.size > 1).map(([m]) => m)
    const normalized = normalizeWithings(inputs, account, range, ambiguousModels)
    if (normalized.diagnostics.some(d => d.code !== 'out_of_bed')) throw new SyncError('normalization-needs-review')
    const activity = normalizeWithingsActivity(activityInputs)
    if (activity.conflictingDays) throw new SyncError('activity-conflict')
    const processed = processCanonicalSleep(normalized.records)
    const bundle = comparisonSnapshot(normalized.records, processed, ['HRVはWithingsのSDNN1（1分窓）です。旧経路のHRVとは測定方式が異なる場合があります。', '活動データにはHealthKit由来の記録が含まれる場合があります。'])
    await writeFile(join(run, 'normalized-input.json'), bundle.inputText, { mode: 0o600 })
    // Biomarkers grow far faster than sleep records. Bound peak memory to one day.
    const pointHash = createHash('sha256')
    const metrics = withingsMetricAccumulator(processed.blocks)
    let pointCount = 0
    // Every point remains in its immutable day raw bundle. Avoid copying the entire
    // historical point series on every ten-minute sync; retain a semantic manifest.
    {
      for (const [day, ref] of Object.entries(days).sort()) {
        const value = await readDay(root, ref)
        const part = normalizeWithings([{ file: `${ref.run}/${day}.json`, body: clipDetail(value.detail, day) }], account, range, ambiguousModels)
        if (part.diagnostics.some(d => d.code !== 'out_of_bed')) throw new SyncError('normalization-needs-review')
        metrics.add(part.points)
        for (const p of part.points) pointHash.update(JSON.stringify({ ...p, rawFiles: undefined }) + '\n')
        pointCount += part.points.length
      }
    }
    const pointsSha256 = pointHash.digest('hex')
    await atomicJson(join(run, 'points-manifest.json'), { format: 'raw-day-references', days, pointCount, semanticSha256: pointsSha256 })
    await atomicJson(join(run, 'activity.json'), activity)
    bundle.content.healthMetrics = metrics.finish(activity.records)
    const contentHash = digest({ records: normalized.records.map(r => ({ ...r, provenance: undefined })),
      pointsSha256, activity: activity.records })
    const snapshotInput = {
      content: bundle.content,
      processingConfig: DEFAULT_PROCESSOR_CONFIG,
      identityPolicyVersion: PROCESSOR_IDENTITY_POLICY_VERSION,
      processorVersion: 'o16d-sync-v2',
    }
    const snapshotFingerprint = digest({ contentHash, ...snapshotInput })
    const { snapshot, previousSnapshot } = await publishWithingsSnapshot(
      { processedDataRoot: join(root, 'processed'), ...snapshotInput }, pending.id, snapshotFingerprint, current,
    )
    await checkpoint('snapshot-written')
    const state: SyncState = { version: 1, revision: pending.id, account, from, days, cursor: Math.min(pending.cursor, pending.started), reconcileIndex: pending.reconcileIndex,
      snapshot, previousSnapshot, snapshotFingerprint, contentHash, processedAt: new Date().toISOString(),
      latestMeasurementAt: normalized.records.map(r => r.end!).sort().at(-1) ?? null }
    await atomicJson(join(root, 'current.json'), state)
    await checkpoint('current-written')
    await rm(pendingPath)
    const snapshotCleanupPending = await pruneWithingsSnapshots(root, snapshot, previousSnapshot)
      .then(() => false, () => true)
    await atomicJson(statusPath, { ...status, state: 'ready', error: null, pendingDays: 0, lastFetchSuccessAt: state.processedAt,
      snapshotCleanupPending,
      processedAt: state.processedAt, latestMeasurementAt: state.latestMeasurementAt, snapshot: state.snapshot,
      backfillRemainingDays: history.filter(day => !days[day]).length, contentChanged: current?.contentHash !== contentHash })
    return { committed: true, fetched, remaining: 0, contentChanged: current?.contentHash !== contentHash }
  } catch (error) {
    const kind = error instanceof SyncError ? error.kind : error instanceof WithingsError ? error.message : 'request-or-storage-failed'
    await atomicJson(statusPath, { ...status, state: 'retry-needed', error: kind, requiresReauthorization: kind.startsWith('reauthorization-required') })
    throw error
  }
}
