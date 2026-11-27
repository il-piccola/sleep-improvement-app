import { randomBytes } from 'node:crypto'
import { lstat, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { publishProcessedSnapshot, validateCompletedSnapshot } from '../../processor/snapshot.ts'
import { object } from './client.ts'

const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}'
const managedSnapshot = new RegExp(`^withings-${uuid}-[a-f0-9]{64}(?:-[a-f0-9]{12})?$`)
const legacySnapshot = /^\d{8}T\d{6}Z-[a-f0-9]{8}$/
const snapshotName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

type SnapshotOptions = Parameters<typeof publishProcessedSnapshot>[0]
type SnapshotState = { snapshot: string; snapshotFingerprint?: string }

export async function publishWithingsSnapshot(
  options: SnapshotOptions,
  revision: string,
  fingerprint: string,
  current: SnapshotState | null,
): Promise<string> {
  const snapshotsRoot = join(options.processedDataRoot, 'snapshots')
  if (current?.snapshotFingerprint === fingerprint && await isValidSnapshot(snapshotsRoot, current.snapshot)) {
    return current.snapshot
  }
  // A retry after publication but before the current pointer changed can reuse this directory.
  const candidate = `withings-${revision}-${fingerprint}`
  if (!managedSnapshot.test(candidate)) throw new Error('Invalid Withings snapshot revision')
  if (await isValidSnapshot(snapshotsRoot, candidate)) return candidate

  // Recover from an incomplete or damaged directory without replacing it in place.
  const existing = await lstat(join(snapshotsRoot, candidate)).catch(error => {
    if (object(error) && error.code === 'ENOENT') return null
    throw error
  })
  const snapshotId = existing ? `${candidate}-${randomBytes(6).toString('hex')}` : candidate
  return (await publishProcessedSnapshot({ ...options, snapshotId })).snapshotId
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
export async function pruneWithingsSnapshots(root: string, current: string): Promise<void> {
  const snapshotsRoot = join(await realpath(root), 'processed', 'snapshots')
  if (await realpath(snapshotsRoot) !== snapshotsRoot) throw new Error('Unexpected Withings snapshot directory')
  for (const entry of await readdir(snapshotsRoot, { withFileTypes: true })) {
    if (entry.name === current || !(managedSnapshot.test(entry.name) || legacySnapshot.test(entry.name))) continue
    const path = join(snapshotsRoot, entry.name)
    if (!entry.isDirectory() || dirname(path) !== snapshotsRoot || await realpath(path) !== path) {
      throw new Error('Unexpected Withings snapshot path')
    }
    await rm(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
  }
}
