import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import type { WithingsConfig } from './config.ts'
import { SCOPES } from './config.ts'
import { object, WithingsClient } from './client.ts'
import { atomicJson, readJson, syncDirectory } from './storage.ts'
import { refreshBoundary } from './refreshBoundary.ts'

export type Tokens = { userid: string; accessToken: string; refreshToken: string; expiresAt: number; scope: string; savedAt: string }
export function parseTokens(body: Record<string, unknown>, now = Date.now()): Tokens {
  if (!(typeof body.userid === 'number' || typeof body.userid === 'string') || !String(body.userid)
    || typeof body.access_token !== 'string' || !body.access_token || typeof body.refresh_token !== 'string' || !body.refresh_token
    || typeof body.expires_in !== 'number' || !Number.isFinite(body.expires_in) || body.expires_in <= 0
    || typeof body.scope !== 'string') throw new Error('Invalid Withings token response')
  const granted = body.scope.split(/[ ,]+/)
  if (!SCOPES.every(scope => granted.includes(scope))) throw new Error('Withings required scopes were not granted')
  return { userid: String(body.userid), accessToken: body.access_token, refreshToken: body.refresh_token,
    expiresAt: now + body.expires_in * 1000, scope: body.scope, savedAt: new Date(now).toISOString() }
}
export async function loadTokens(config: Pick<WithingsConfig, 'secretsDir'>): Promise<Tokens> {
  let value: unknown
  try { value = await readJson(join(config.secretsDir, 'tokens.json')) } catch { throw new Error('No readable token store; connect Withings first') }
  if (!object(value) || typeof value.userid !== 'string' || typeof value.accessToken !== 'string'
    || typeof value.refreshToken !== 'string' || typeof value.scope !== 'string'
    || typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt) || typeof value.savedAt !== 'string') throw new Error('Invalid token store')
  return value as Tokens
}
export async function requestRefresh(config: WithingsConfig, client: WithingsClient, tokens: Tokens): Promise<Tokens> {
  const body = await client.request('/v2/oauth2', { action: 'requesttoken', grant_type: 'refresh_token',
    client_id: config.clientId, client_secret: config.clientSecret, refresh_token: tokens.refreshToken })
  const next = parseTokens(body)
  if (next.userid !== tokens.userid) throw new Error('Withings refresh user mismatch')
  return next
}

export async function refresh(config: WithingsConfig, client: WithingsClient, tokens: Tokens): Promise<Tokens> {
  // Same uncertainty marker as the collector: a lost response here must
  // stop every later automatic refresh, not just the sync's.
  return refreshBoundary(join(config.secretsDir, 'refresh-in-progress.json'),
    join(config.secretsDir, 'tokens.json'), () => requestRefresh(config, client, tokens))
}

export async function connect(config: WithingsConfig, client: WithingsClient,
  announce: (url: string) => void, timeoutMs = 10 * 60_000): Promise<void> {
  const state = randomBytes(32).toString('hex')
  const authorize = new URL('https://account.withings.com/oauth2_user/authorize2')
  authorize.search = new URLSearchParams({ response_type: 'code', client_id: config.clientId,
    redirect_uri: config.redirectUri, scope: SCOPES.join(','), state }).toString()
  let consumed = false
  let timer: ReturnType<typeof setTimeout>
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer); server.close(); server.closeIdleConnections()
      if (error) reject(error); else resolve()
    }
    const server = createServer(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (req.method !== 'GET' || url.pathname !== '/withings/callback') { res.writeHead(404).end('Not found'); return }
      const actual = url.searchParams.getAll('state')
      if (actual.length !== 1 || !/^[a-f0-9]{64}$/.test(actual[0])
        || !timingSafeEqual(Buffer.from(actual[0]), Buffer.from(state))) { res.writeHead(400).end('Invalid state'); return }
      if (consumed) { res.writeHead(409).end('Already used'); return }
      consumed = true
      if (url.searchParams.has('error')) { res.writeHead(400).end('Authorization denied'); finish(new Error('Withings authorization denied')); return }
      const codes = url.searchParams.getAll('code')
      if (codes.length !== 1 || !codes[0]) { res.writeHead(400).end('Missing code'); finish(new Error('Missing authorization code')); return }
      try {
        const body = await client.request('/v2/oauth2', { action: 'requesttoken', grant_type: 'authorization_code',
          client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri, code: codes[0] })
        await atomicJson(join(config.secretsDir, 'tokens.json'), parseTokens(body))
        await rm(join(config.secretsDir, 'refresh-in-progress.json'), { force: true })
        await syncDirectory(config.secretsDir)
        res.end('Withingsに接続しました。このタブを閉じてください。'); finish()
      } catch { res.writeHead(502).end('Token exchange failed. Return to the terminal.'); finish(new Error('Withings token exchange or persistence failed; reconnect required')) }
    })
    server.on('error', () => finish(new Error('Cannot bind Withings callback port')))
    timer = setTimeout(() => finish(new Error('Withings authorization timed out')), timeoutMs)
    // localhost resolves IPv4 or IPv6; the OS loopback hostname binding is used consistently.
    server.listen(config.port, new URL(config.redirectUri).hostname, () => announce(authorize.toString()))
  })
}
