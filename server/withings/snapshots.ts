import { randomBytes } from 'node:crypto'
import { lstat, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { publishProcessedSnapshot, validateCompletedSnapshot } from '../../processor/snapshot.ts'
import { object } from './client.ts'

const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}'
const managedSnapshot = new RegExp(`^withings-${uuid}-[a-f0-9]{64}(?:-[a-f0-9]{12})?$`)
const snapshotName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

type SnapshotOptions = Parameters<typeof publishProcessedSnapshot>[0]
type SnapshotState = { snapshot: string; snapshotFingerprint?: string; previousSnapshot?: string }

export async function publishWithingsSnapshot(
  options: SnapshotOptions,
  revision: string,
  fingerprint: string,
  current: SnapshotState | null,
): Promise<{ snapshot: string; previousSnapshot?: string }> {
  const snapshotsRoot = join(options.processedDataRoot, 'snapshots')
  const currentValid = current !== null && await isValidSnapshot(snapshotsRoot, current.snapshot)
  if (currentValid && current.snapshotFingerprint === fingerprint) {
    return { snapshot: current.snapshot, previousSnapshot: current.previousSnapshot }
  }

  const previousSnapshot = currentValid ? current.snapshot : current?.previousSnapshot
  // A retry after publication but before the current pointer changed can reuse this directory.
  const candidate = `withings-${revision}-${fingerprint}`
  if (!managedSnapshot.test(candidate)) throw new Error('Invalid Withings snapshot revision')
  if (await isValidSnapshot(snapshotsRoot, candidate)) return { snapshot: candidate, previousSnapshot }

  // Recover from an incomplete or damaged directory without replacing it in place.
  const existing = await lstat(join(snapshotsRoot, candidate)).catch(error => {
    if (object(error) && error.code === 'ENOENT') return null
    throw error
  })
  const snapshotId = existing ? `${candidate}-${randomBytes(6).toString('hex')}` : candidate
  const { snapshotId: snapshot } = await publishProcessedSnapshot({ ...options, snapshotId })
  return { snapshot, previousSnapshot }
}

async function isValidSnapshot(root: string, name: string): Promise<boolean> {
  if (!snapshotName.test(name)) return false
  try {
    const snapshot = await validateCompletedSnapshot(join(root, name))
    return snapshot.manifest.snapshotId === name
  } catch {
    return false
  }
}

/** Runs under the sync lock, after the new current pointer has been published. */
export async function pruneWithingsSnapshots(root: string, current: string, previous?: string): Promise<void> {
  const keep = new Set([current, previous])
  const auditRoot = dirname(root)
  const selectionFiles = (await readdir(auditRoot)).filter(name => /^selection-\d+\.json$/.test(name))
  for (const name of [...selectionFiles, 'source-selection.json', 'cutover-audit.json']) {
    const audit = await readFile(join(auditRoot, name), 'utf8').catch(error => {
      if (object(error) && error.code === 'ENOENT') return null
      throw error
    })
    if (audit === null) continue
    const state: unknown = JSON.parse(audit)
    if (!object(state)) throw new Error('Invalid Withings audit reference')
    for (const id of [state.firstWithingsSnapshot, state.apiSnapshot]) {
      if (typeof id === 'string') keep.add(id)
    }
  }

  const snapshotsRoot = join(await realpath(root), 'processed', 'snapshots')
  if (await realpath(snapshotsRoot) !== snapshotsRoot) throw new Error('Unexpected Withings snapshot directory')
  for (const entry of await readdir(snapshotsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !managedSnapshot.test(entry.name) || keep.has(entry.name)) continue
    const path = join(snapshotsRoot, entry.name)
    if (await realpath(path) !== path) throw new Error('Unexpected Withings snapshot path')
    await rm(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
  }
}
