import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse } from 'dotenv'

export const CALLBACK = 'http://localhost:8788/withings/callback'
export const SCOPES = ['user.activity', 'user.info']
export type WithingsConfig = {
  clientId: string; clientSecret: string; redirectUri: string; port: number
  secretsDir: string; rawDir: string; dataDir: string
}

/**
 * O-17: the collector's data root and Withings secrets directory can be
 * named in the process environment, so the repo checkout no longer has to
 * be the data directory.
 *
 *   HEALTH_IMPORT_DATA_DIR             the `server-data` equivalent. The
 *                                      existing display/API variable
 *                                      (server/config.ts), reused rather
 *                                      than adding a second name for the
 *                                      same directory: a display copy is
 *                                      already addressed by pointing it at
 *                                      <display>/active/server-data.
 *   SLEEP_COMPASS_WITHINGS_SECRETS_DIR  Withings config/tokens directory.
 *
 * Process environment only, deliberately not `.env.local`: the sync script
 * never read that file, and starting to would change what an existing
 * install (yui) resolves to. With neither variable set the paths are
 * exactly the historical cwd-relative ones.
 */
export function locations(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env) {
  const named = (key: string, fallback: string) => {
    const value = env[key]?.trim()
    return value ? resolve(cwd, value) : resolve(cwd, fallback)
  }
  const dataDir = named('HEALTH_IMPORT_DATA_DIR', 'server-data')
  return {
    dataDir,
    secretsDir: named('SLEEP_COMPASS_WITHINGS_SECRETS_DIR', 'runtime-secrets/withings'),
    rawDir: resolve(dataDir, 'withings/probe'),
  }
}

export async function loadConfig(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): Promise<WithingsConfig> {
  const paths = locations(cwd, env)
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
