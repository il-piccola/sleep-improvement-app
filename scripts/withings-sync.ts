import { assertRefreshClear, refreshBoundary } from '../server/withings/refreshBoundary.ts'
import { resolve, join } from 'node:path'
import { readFile, rm, rename } from 'node:fs/promises'
import { loadConfig, locations } from '../server/withings/config.ts'
import { WithingsClient, WithingsError } from '../server/withings/client.ts'
import { loadTokens, requestRefresh } from '../server/withings/oauth.ts'
import { privateDirectory, withLock } from '../server/withings/storage.ts'
import { accountKey, syncOnce, syncState, withSyncLock, SyncError } from '../server/withings/sync.ts'

// O-17: HEALTH_IMPORT_DATA_DIR / SLEEP_COMPASS_WITHINGS_SECRETS_DIR name the
// collector data root and secrets directory (server/withings/config.ts).
// Unset, this is the historical cwd/server-data/withings/sync.
const root = resolve(locations().dataDir, 'withings/sync')
async function main() {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--status') {
    try {
      // Fixed projection: status extensions never travel to stdout.
      const value = JSON.parse(await readFile(join(root, 'status.json'), 'utf8'))
      const keys = ['state', 'error', 'pendingDays', 'lastAttemptAt', 'lastFetchSuccessAt',
        'processedAt', 'latestMeasurementAt', 'snapshot', 'backfillRemainingDays',
        'contentChanged', 'requiresReauthorization', 'snapshotCleanupPending']
      console.log(JSON.stringify(Object.fromEntries(keys.filter(k =>
        ['string', 'number', 'boolean'].includes(typeof value?.[k]) || value?.[k] === null)
        .map(k => [k, value[k]]))))
    } catch { console.log(JSON.stringify({ state: 'not-started' })) }
    return
  }
  // O-17: this script is not an entry point any more. The collector runner
  // (scripts/o17-collector.mjs sync) is the only acquisition path: it sets
  // the guard to exactly 1 and hands over a one-run claim created inside
  // the collector lock after the permit check. An absent guard, a direct
  // shell or npm start, a stale job or an API child therefore cannot reach
  // Withings. (The pre-cutover yui checkout is a different, older tree and
  // keeps syncing until it is stopped; this tree never runs unguarded.)
  // Checked before any config, token or directory is touched. --status
  // above stays read-only and allowed.
  if (process.env.SLEEP_COMPASS_COLLECTOR_ENABLED !== '1') throw new SyncError('collector-disabled')
  let from: string | undefined, drain = false
  const acceptEmpty: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--from' && args[i + 1]) from = args[++i]
    else if (args[i] === '--drain') drain = true
    else if (args[i] === '--accept-empty' && /^\d{4}-\d{2}-\d{2}$/.test(args[i + 1] ?? '')) acceptEmpty.push(args[++i])
    else throw new SyncError('use: --from YYYY-MM-DD [--drain] [--accept-empty YYYY-MM-DD], or --status')
  }
  { // The claim is always required, not an opt-in environment flag.
    const claim = process.env.SLEEP_COMPASS_SYNC_CLAIM
    const nonce = process.env.SLEEP_COMPASS_SYNC_NONCE
    const state = process.env.SLEEP_COMPASS_STATE_DIR
    if (!state || !nonce || !/^[a-f0-9-]{36}$/.test(nonce) ||
        claim !== resolve(state, `claim-${nonce}.json`)) throw new SyncError('sync-authorization-required')
    const taken = `${claim}.taken`
    try {
      await rename(claim, taken)
    } catch { throw new SyncError('sync-authorization-required') }
    try {
      const proof = JSON.parse(await readFile(taken, 'utf8'))
      if (proof?.nonce !== nonce || proof?.parentPid !== process.ppid) throw new Error()
    } catch { throw new SyncError('sync-authorization-required') }
    finally { await rm(taken, { force: true }) }
  }
  const config = await loadConfig(), client = new WithingsClient()
  await privateDirectory(root)
  await withSyncLock(async () => {
    const identity = accountKey((await loadTokens(config)).userid)
    const marker = join(config.secretsDir, 'refresh-in-progress.json')
    let lastRequest = 0
    const request = async (path: string, params: Record<string, string>) => {
      let tokens = await loadTokens(config)
      if (accountKey(tokens.userid) !== identity) throw new SyncError('account-changed')
      await assertRefreshClear(marker)
      if (tokens.expiresAt < Date.now() + 5 * 60000) tokens = await withLock(config.secretsDir, async () => {
        await assertRefreshClear(marker)
        const latest = await loadTokens(config)
        if (latest.expiresAt >= Date.now() + 5 * 60000) return latest
        return refreshBoundary(marker, join(config.secretsDir, 'tokens.json'),
          () => requestRefresh(config, client, latest))
      })
      await new Promise(r => setTimeout(r, Math.max(0, 700 - (Date.now() - lastRequest))))
      lastRequest = Date.now()
      try { return await client.request(path, params, tokens.accessToken) }
      catch (e) {
        if (e instanceof WithingsError && (e.httpStatus === 401 || [100, 101, 102, 200, 401].includes(e.apiStatus ?? -1))) throw new SyncError('reauthorization-required')
        throw e
      }
    }
    // A bounded drain makes initial backfill useful without an unbounded daemon in this process.
    for (let round = 0; round < (drain ? 20 : 1); round++) {
      const result = await syncOnce({ root, account: identity, request, from, acceptEmpty })
      console.log(JSON.stringify(result))
      if (!drain) break
      const state = await syncState(root)
      const status = JSON.parse(await readFile(join(root, 'status.json'), 'utf8'))
      if (result.committed && state && status.backfillRemainingDays === 0) break
    }
  })
}
main().catch(error => {
  console.error(error instanceof SyncError ? error.kind : error instanceof WithingsError ? error.message : 'Withings sync failed; previous completed snapshot retained')
  // Report only OS error identifiers, never paths, request bodies or credentials.
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
  if (code && /^E[A-Z0-9_]+$/.test(code)) console.error(`Local error code: ${code}`)
  process.exitCode = 1
})
