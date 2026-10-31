import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse } from 'dotenv'

export const CALLBACK = 'http://localhost:8788/withings/callback'
export const SCOPES = ['user.activity', 'user.info']
export type WithingsConfig = {
  clientId: string; clientSecret: string; redirectUri: string; port: number
  secretsDir: string; rawDir: string
}

export function locations(cwd = process.cwd()) {
  return { secretsDir: resolve(cwd, 'runtime-secrets/withings'), rawDir: resolve(cwd, 'server-data/withings/probe') }
}

export async function loadConfig(cwd = process.cwd()): Promise<WithingsConfig> {
  const paths = locations(cwd)
  let settings: Record<string, string>
  try { settings = parse(await readFile(resolve(paths.secretsDir, 'config.env'))) }
  catch { throw new Error('Run npm run withings:setup and fill runtime-secrets/withings/config.env') }
  const clientId = settings.WITHINGS_CLIENT_ID?.trim()
  const clientSecret = settings.WITHINGS_CLIENT_SECRET?.trim()
  if (!clientId || !clientSecret || clientId.startsWith('REPLACE_') || clientSecret.startsWith('REPLACE_')) {
    throw new Error('Withings client ID and secret have not been configured')
  }
  const redirectUri = settings.WITHINGS_REDIRECT_URI || CALLBACK
  let url: URL
  try { url = new URL(redirectUri) } catch { throw new Error('Invalid Withings callback URL') }
  // Initial probe deliberately supports same-PC authorization only. No public auth endpoint.
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname)
    || url.pathname !== '/withings/callback' || url.search || url.hash || url.username || url.password
    || !url.port || Number(url.port) < 1024) throw new Error('Probe requires an explicit localhost callback port and /withings/callback path')
  return { ...paths, clientId, clientSecret, redirectUri, port: Number(url.port) }
}
