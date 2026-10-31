import { resolve, join } from 'node:path'
import { readFile, rm, access } from 'node:fs/promises'
import { loadConfig } from '../server/withings/config.ts'
import { WithingsClient, WithingsError } from '../server/withings/client.ts'
import { loadTokens, refresh } from '../server/withings/oauth.ts'
import { atomicJson, privateDirectory, withLock } from '../server/withings/storage.ts'
import { accountKey, syncOnce, syncState, withSyncLock, SyncError } from '../server/withings/sync.ts'

const root = resolve('server-data/withings/sync')
async function main() {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--status') {
    try { console.log(await readFile(join(root, 'status.json'), 'utf8')) }
    catch { console.log(JSON.stringify({ state: 'not-started' })) }
    return
  }
  let from: string | undefined, drain = false
  const acceptEmpty: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--from' && args[i + 1]) from = args[++i]
    else if (args[i] === '--drain') drain = true
    else if (args[i] === '--accept-empty' && /^\d{4}-\d{2}-\d{2}$/.test(args[i + 1] ?? '')) acceptEmpty.push(args[++i])
    else throw new SyncError('use: --from YYYY-MM-DD [--drain] [--accept-empty YYYY-MM-DD], or --status')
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
      try { await access(marker); throw new SyncError('reauthorization-required-refresh-uncertain') }
      catch (e) { if (e instanceof SyncError) throw e; if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
      if (tokens.expiresAt < Date.now() + 5 * 60000) tokens = await withLock(config.secretsDir, async () => {
        const latest = await loadTokens(config)
        if (latest.expiresAt >= Date.now() + 5 * 60000) return latest
        await atomicJson(marker, { startedAt: new Date().toISOString() })
        try {
          const next = await refresh(config, client, latest)
          await rm(marker)
          return next
        } catch { throw new SyncError('reauthorization-required-refresh-uncertain') }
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
