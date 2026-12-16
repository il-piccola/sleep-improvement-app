import { join, resolve } from 'node:path'
import { loadConfig } from '../server/withings/config.ts'
import { loadTokens } from '../server/withings/oauth.ts'
import { WithingsClient, WithingsError } from '../server/withings/client.ts'
import { fetchPages, tokyoDate, SyncError } from '../server/withings/sync.ts'
import { atomicJson, privateDirectory } from '../server/withings/storage.ts'

async function main() {
  if (process.env.SLEEP_COMPASS_COLLECTOR_ENABLED !== '1') throw new SyncError('collector-disabled')
  const config = await loadConfig()
  // Read-only inventory: no refresh or current-state writes, independent of the daily sync.
  {
    const tokens = await loadTokens(config)
    if (tokens.expiresAt < Date.now() + 5 * 60000) throw new SyncError('Run normal sync to refresh authorization before history discovery')
    const root = resolve('server-data/withings/history-discovery')
    await privateDirectory(root)
    const client = new WithingsClient()
    const request = async (path: string, params: Record<string, string>) => {
      await new Promise(resolve => setTimeout(resolve, 800))
      return client.request(path, params, tokens.accessToken)
    }
    const rows = await fetchPages(request, '/v2/sleep', { action: 'getsummary', lastupdate: '0', data_fields: 'total_sleep_time' }, 'summary',
      (body, page) => atomicJson(join(root, `summary-${page}.json`), body))
    const dates = rows.map(row => Number(row.startdate)).filter(Number.isFinite).sort((a, b) => a - b)
    const report = { checkedAt: new Date().toISOString(), query: 'lastupdate=0; all reported pages', summaryCount: rows.length,
      earliest: dates.length ? tokyoDate(dates[0] * 1000) : null, latest: dates.length ? tokyoDate(dates.at(-1)! * 1000) : null }
    await atomicJson(join(root, 'report.json'), report)
    console.log(JSON.stringify(report))
  }
}
main().catch(error => {
  console.error(error instanceof WithingsError || error instanceof SyncError ? error.message : 'History discovery failed; current data retained')
  process.exitCode = 1
})
