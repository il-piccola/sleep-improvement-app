import { lstat, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { atomicJson, syncDirectory } from './storage.ts'
import { SyncError } from './syncError.ts'

const uncertain = () => new SyncError('reauthorization-required-refresh-uncertain')

export async function assertRefreshClear(marker: string): Promise<void> {
  try { await lstat(marker) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  throw uncertain()
}

type Boundary = 'marker' | 'response' | 'tokens' | 'cleared'

// Caller holds the credentials operation lock across the entire exchange.
export async function refreshBoundary<T>(marker: string, tokens: string,
  request: () => Promise<T>, hook?: (boundary: Boundary) => void): Promise<T> {
  await assertRefreshClear(marker)
  try {
    await atomicJson(marker, { startedAt: new Date().toISOString() })
    hook?.('marker')
    const next = await request()
    hook?.('response')
    await atomicJson(tokens, next)
    hook?.('tokens')
    await rm(marker)
    await syncDirectory(dirname(marker))
    hook?.('cleared')
    return next
  } catch { throw uncertain() }
}
