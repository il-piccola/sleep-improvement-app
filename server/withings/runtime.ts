import { readFile, realpath } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadCommittedProcessedData, loadLatestProcessedData, type ProcessedDataRuntime } from '../processedData.ts'
import { object } from './client.ts'

export async function loadSelectedData(legacyRoot: string, dataRoot: string, displayOnly = false): Promise<ProcessedDataRuntime | null> {
  // Pin one generation for the whole request: the display data root is
  // reached through the `active` symlink, and resolving it once here
  // means selection, current, snapshot and status all come from the same
  // immutable directory even if the updater switches active mid-request.
  // A plain collector directory resolves to itself.
  dataRoot = await realpath(dataRoot).catch(() => dataRoot)
  let selection: unknown
  try { selection = JSON.parse(await readFile(join(dataRoot, 'withings', 'source-selection.json'), 'utf8')) }
  catch (e) { if (object(e) && e.code === 'ENOENT') return displayOnly ? null : loadLatestProcessedData(legacyRoot); throw e }
  if (!object(selection) || !['withings', 'apple_health'].includes(String(selection.provider))) throw new Error('Invalid data-source selection')
  if (selection.provider === 'apple_health') return displayOnly ? null : loadLatestProcessedData(legacyRoot)
  const root = join(dataRoot, 'withings', 'sync')
  const currentPath = join(root, 'current.json')
  const processedRoot = join(root, 'processed')
  const snapshot = await readSelectedSnapshot(currentPath, selection.from)
  const runtime = await loadCommittedProcessedData(processedRoot, snapshot).catch(async error => {
    // The sync may have committed a new pointer and removed the old directory during this request.
    const latest = await readSelectedSnapshot(currentPath, selection.from)
    if (latest === snapshot) throw error
    return loadCommittedProcessedData(processedRoot, latest)
  })
  // This tiny, frequently replaced file must not keep a Windows read handle
  // queued behind other asynchronous filesystem work.
  const syncStatus = JSON.parse(readFileSync(join(root, 'status.json'), 'utf8'))
  return { ...runtime, provider: 'withings', syncStatus }
}

async function readSelectedSnapshot(currentPath: string, selectedFrom: unknown): Promise<string> {
  const current: unknown = JSON.parse(await readFile(currentPath, 'utf8'))
  if (!object(current) || current.version !== 1 || typeof current.snapshot !== 'string' ||
      typeof current.from !== 'string' || typeof selectedFrom !== 'string' || current.from > selectedFrom) {
    throw new Error('Withings coverage does not match selected history')
  }
  return current.snapshot
}

export function withingsRuntimeStatus(runtime: ProcessedDataRuntime, now = Date.now()) {
  const sync = runtime.syncStatus ?? {}
  const successful = Date.parse(String(sync.lastFetchSuccessAt ?? ''))
  const processed = Date.parse(String(sync.processedAt ?? ''))
  const recent = (time: number) => Number.isFinite(time) && time <= now && now - time < 30 * 60000
  const staleReason = sync.requiresReauthorization ? 'withings_reauthorization_required'
    : sync.state === 'retry-needed' ? 'withings_sync_failed'
      : !recent(successful) ? 'withings_fetch_stale'
        : !recent(processed) ? 'withings_processing_stale' : null
  const fresh = staleReason === null
  const latestSleepDay = runtime.sleepDays.map(d => String(d.sleepDay)).sort().at(-1) ?? null
  return { provider: 'withings', dataSource: 'processed_data', snapshotId: runtime.snapshotId, dataVersion: runtime.snapshotId,
    generatedAt: runtime.generatedAt, processedDataGeneratedAt: runtime.generatedAt, processedDataSnapshotId: runtime.snapshotId,
    processedDataFreshness: fresh ? 'fresh' : 'stale', processedDataStaleReason: staleReason,
    syncState: sync.state ?? 'unknown',
    latestSleepDay, latestAvailableMonth: latestSleepDay?.slice(0, 7) ?? null,
    lastSyncAt: sync.lastFetchSuccessAt ?? null, lastStatus: fresh ? 'normal' : 'needs_attention',
    latestFileName: 'Withings API', latestRawFileName: 'Withings API',
    latestFileModifiedTime: sync.lastFetchSuccessAt ?? null,
    latestRawFileModifiedAt: sync.lastFetchSuccessAt ?? null, rawStatusError: sync.error ?? null,
    latestImport: runtime.latestImport ? { ...runtime.latestImport, importedFileName: 'Withings API' } : null,
    watchEnabled: false, isWatching: false, startupScanEnabled: false,
    warningCount: runtime.warnings.length, failedFiles: [], requiresReauthorization: sync.requiresReauthorization === true,
    lastAttemptAt: sync.lastAttemptAt ?? null, processedAt: sync.processedAt ?? null, latestMeasurementAt: sync.latestMeasurementAt ?? null,
    pendingDays: sync.pendingDays ?? 0, backfillRemainingDays: sync.backfillRemainingDays ?? 0,
    metricDefinitions: { heart_rate_variability: 'Withings SDNN1 (60-second window); RMSSD and quality stored separately',
      walking_running_distance: 'meters', active_energy: 'kcal; activity may originate in HealthKit' },
  }
}
