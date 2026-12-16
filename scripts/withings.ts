import { open, access } from 'node:fs/promises'
import { join } from 'node:path'
import { CALLBACK, loadConfig, locations } from '../server/withings/config.ts'
import { privateDirectory, withLock } from '../server/withings/storage.ts'
import { WithingsClient } from '../server/withings/client.ts'
import { connect, loadTokens, refresh } from '../server/withings/oauth.ts'
import { dateRange, probe } from '../server/withings/probe.ts'

async function main() {
  const command = process.argv[2]
  const paths = locations()
  if (command === 'setup') {
    await privateDirectory(paths.secretsDir)
    const path = join(paths.secretsDir, 'config.env')
    try { await access(path) } catch {
      const file = await open(path, 'wx', 0o600)
      try { await file.writeFile(`WITHINGS_CLIENT_ID=REPLACE_CLIENT_ID\nWITHINGS_CLIENT_SECRET=REPLACE_CLIENT_SECRET\nWITHINGS_REDIRECT_URI=${CALLBACK}\n`) } finally { await file.close() }
    }
    console.log(`設定先: ${path}\n登録するcallback候補: ${CALLBACK}\n同じPCのブラウザーで認可します。secretをチャットに貼り付けないでください。`)
    return
  }
  if (command === 'status') {
    try {
      const tokens = await loadTokens(paths)
      console.log(JSON.stringify({ connected: true, scope: tokens.scope, expiresAt: new Date(tokens.expiresAt).toISOString(), expired: tokens.expiresAt <= Date.now(), savedAt: tokens.savedAt }, null, 2))
    } catch { console.log(JSON.stringify({ connected: false })) }
    return
  }
  if (!['connect', 'probe', 'refresh'].includes(command)) throw new Error('Use setup, connect, status, refresh, or probe --from YYYY-MM-DD --to YYYY-MM-DD')
  // Network commands are deliberate operator actions under the collector
  // guard, never a side door around the cutover: guard 0 or absent refuses.
  // Connect additionally needs an explicit reauthorization decision, since
  // it replaces the token store and clears the refresh-uncertainty marker.
  if (process.env.SLEEP_COMPASS_COLLECTOR_ENABLED !== '1') throw new Error('collector-disabled')
  if (command === 'connect' && process.env.SLEEP_COMPASS_REAUTHORIZATION !== '1') {
    throw new Error('reauthorization-not-authorized')
  }
  const args = process.argv.slice(3)
  let from = '', to = ''
  if (command === 'probe') {
    if (args.length !== 4 || args[0] !== '--from' || args[2] !== '--to') throw new Error('Use probe --from YYYY-MM-DD --to YYYY-MM-DD (1–7 days)')
    from = args[1]; to = args[3]; dateRange(from, to)
  } else if (args.length) throw new Error('Unexpected arguments')
  const config = await loadConfig()
  await privateDirectory(config.secretsDir)
  const client = new WithingsClient()
  await withLock(config.secretsDir, async () => {
    if (command === 'connect') {
      await connect(config, client, url => console.log(`同じPCのブラウザーで開いて認可してください（10分待機）:\n${url}`))
      console.log('接続情報を保存しました。withings:refresh と withings:probe で検証してください。')
      return
    }
    let tokens = await loadTokens(config)
    if (command === 'refresh' || tokens.expiresAt < Date.now() + 5 * 60_000) tokens = await refresh(config, client, tokens)
    if (command === 'refresh') {
      await client.request('/v2/user', { action: 'getdevice' }, tokens.accessToken)
      console.log('更新したtokenを保存し、機器APIの成功を確認しました。'); return
    }
    console.log(JSON.stringify(await probe(config, client, tokens, from, to, console.log), null, 2))
  })
}
main().catch(error => {
  // Only known code-authored messages escape; filesystem errors may contain sensitive paths.
  const message = error instanceof Error && !('code' in error) ? error.message : 'Local operation failed; inspect private configuration and permissions'
  console.error(message); process.exitCode = 1
})
