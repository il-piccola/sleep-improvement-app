import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { WithingsClient, WithingsError } from '../server/withings/client.ts'
import { dateRange, extractRows, fieldStats, probe } from '../server/withings/probe.ts'
import { connect, loadTokens, parseTokens, refresh } from '../server/withings/oauth.ts'
import { withLock, atomicJson } from '../server/withings/storage.ts'
import { loadConfig, locations } from '../server/withings/config.ts'
import type { WithingsConfig } from '../server/withings/config.ts'

const bodyTokens = { userid: 123, access_token: 'ACCESS-SENSITIVE', refresh_token: 'REFRESH-SENSITIVE', expires_in: 10800, scope: 'user.activity,user.info' }
const ok = (body: unknown) => new Response(JSON.stringify({ status: 0, body }))
const client = (handler: (url: string, init?: RequestInit) => Promise<Response> | Response) => new WithingsClient({ fetch: (async (url, init) => handler(String(url), init)) as typeof fetch, wait: async () => {} })
async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'withings-test-'))
  const config: WithingsConfig = { clientId: 'test', clientSecret: 'SECRET-SENSITIVE', redirectUri: 'http://127.0.0.1:8788/withings/callback', port: 8788, secretsDir: join(dir, 'secrets'), rawDir: join(dir, 'raw') }
  await mkdir(config.secretsDir)
  return { dir, config, dispose: () => rm(dir, { recursive: true, force: true }) }
}

test('dates enforce real dates and bounded inclusive ranges before any request', () => {
  assert.equal(dateRange('2026-10-01', '2026-10-07').length, 7)
  for (const [a, b] of [['2026-02-30', '2026-03-01'], ['2026-10-01', '2026-10-08'], ['2026-10-02', '2026-10-01']]) assert.throws(() => dateRange(a, b))
})
test('missing, null, zero and time-map samples remain distinct', () => {
  const stats = fieldStats([{ data: { hr: 0 } }, { data: { hr: null } }, {}, { hr: { '1': 50, '2': 60 } }], ['hr']).hr
  assert.deepEqual({ missing: stats.missing, nulls: stats.nulls, zero: stats.zero, values: stats.values }, { missing: 1, nulls: 1, zero: 1, values: 3 })
  assert.throws(() => extractRows({ series: 'invalid' }, 'detail'))
  assert.deepEqual(extractRows({ series: [] }, 'detail'), [])
})
test('API status and HTTP status checked; provider secrets never included in error', async () => {
  const api = client(() => new Response(JSON.stringify({ status: 201, error: 'SECRET-SENSITIVE' })))
  await assert.rejects(api.request('/v2/sleep', { action: 'get' }), (error: unknown) => error instanceof WithingsError && error.apiStatus === 201 && !error.message.includes('SECRET-SENSITIVE'))
  await assert.rejects(client(() => ok({})).request('https://evil.invalid', {}))
})
test('read rate limits retry; token transport never retries', async () => {
  let calls = 0
  const api = client(() => ++calls === 1 ? new Response(JSON.stringify({ status: 601 })) : ok({ series: [] }))
  await api.request('/v2/sleep', { action: 'get' }); assert.equal(calls, 2)
  calls = 0
  await assert.rejects(client(() => { calls++; throw new Error('SECRET-SENSITIVE') }).request('/v2/oauth2', {}))
  assert.equal(calls, 1)
})
test('refresh persists rotation before returning and verifies account', async () => {
  const w = await workspace()
  try {
    const old = parseTokens(bodyTokens)
    const next = await refresh(w.config, client(() => ok({ ...bodyTokens, access_token: 'NEW', refresh_token: 'NEW-REFRESH' })), old)
    assert.equal((await loadTokens(w.config)).refreshToken, 'NEW-REFRESH')
    assert.equal(next.accessToken, 'NEW')
    await assert.rejects(refresh(w.config, client(() => ok({ ...bodyTokens, userid: 456 })), next))
    assert.equal((await loadTokens(w.config)).refreshToken, 'NEW-REFRESH')
    assert.throws(() => parseTokens({ ...bodyTokens, scope: 'user.info' }))
  } finally { await w.dispose() }
})
test('cross-process file lock rejects concurrent operation, releases after failure', async () => {
  const w = await workspace()
  try {
    await withLock(w.config.secretsDir, async () => { await assert.rejects(withLock(w.config.secretsDir, async () => {})) })
    await assert.rejects(withLock(w.config.secretsDir, async () => { throw new Error('failure') }))
    await withLock(w.config.secretsDir, async () => {})
  } finally { await w.dispose() }
})
test('setup configuration rejects nonlocal callbacks and placeholders', async () => {
  const w = await workspace()
  try {
    const path = locations(w.dir).secretsDir
    await mkdir(path, { recursive: true })
    await writeFile(join(path, 'config.env'), 'WITHINGS_CLIENT_ID=x\nWITHINGS_CLIENT_SECRET=y\nWITHINGS_REDIRECT_URI=https://public.invalid/withings/callback')
    await assert.rejects(loadConfig(w.dir))
    await writeFile(join(path, 'config.env'), 'WITHINGS_CLIENT_ID=x\nWITHINGS_CLIENT_SECRET=y')
    assert.equal((await loadConfig(w.dir)).port, 8788)
  } finally { await w.dispose() }
})
test('OAuth listener rejects bad state, exchanges once, persists tokens', async () => {
  const w = await workspace()
  const socket = createServer()
  await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve))
  const address = socket.address(); assert.ok(address && typeof address === 'object')
  w.config.port = address.port; w.config.redirectUri = `http://127.0.0.1:${address.port}/withings/callback`
  await new Promise<void>(resolve => socket.close(() => resolve()))
  let calls = 0
  let announce!: (value: string) => void
  const announced = new Promise<string>(r => { announce = r })
  const connected = connect(w.config, client((_url, init) => {
    calls++
    assert.equal(new URLSearchParams(String(init?.body)).get('code'), 'test-code')
    return ok(bodyTokens)
  }), announce, 3000)
  try {
    const authorization = new URL(await announced)
    const bad = await fetch(`${w.config.redirectUri}?state=wrong&code=bad`)
    assert.equal(bad.status, 400); assert.equal(calls, 0)
    const good = await fetch(`${w.config.redirectUri}?state=${authorization.searchParams.get('state')}&code=test-code`)
    assert.equal(good.status, 200)
    await connected; assert.equal(calls, 1)
    assert.equal((await loadTokens(w.config)).userid, '123')
  } finally { await w.dispose() }
})
test('probe saves raw and diagnostics, caps windows, exposes pagination limitation', async () => {
  const w = await workspace()
  const calls: Record<string, string>[] = []
  try {
    const api = client((_url, init) => {
      const params = Object.fromEntries(new URLSearchParams(String(init?.body))); calls.push(params)
      if (params.action === 'getdevice') return ok({ devices: [{ deviceid: 'PRIVATE-DEVICE', model: 'Example' }] })
      if (params.action === 'getsummary') return ok({ series: [{ id: 1, startdate: Date.parse('2026-10-01T22:00:00+09:00') / 1000, enddate: Date.parse('2026-10-02T07:00:00+09:00') / 1000, data: { total_sleep_time: 100 } }], more: true, offset: 1 })
      if (params.action === 'getactivity') return ok({ activities: [{ steps: 0, distance: null }] })
      return ok({ series: [{ startdate: Number(params.startdate), enddate: Number(params.enddate), state: 1, hr: { '1': 60 } }] })
    })
    const result = await probe(w.config, api, parseTokens(bodyTokens), '2026-10-02', '2026-10-02', () => {}, async () => {})
    assert.equal(result.failures, 0)
    assert.ok(calls.filter(c => c.action === 'get').every(c => Number(c.enddate) - Number(c.startdate) <= 86400))
    const manifest = JSON.parse(await readFile(join(result.directory, 'manifest.json'), 'utf8'))
    assert.equal(manifest.complete, true)
    assert.equal(manifest.observations[1].pagination, 'incomplete-more-returned')
    const text = JSON.stringify(manifest)
    assert.ok(!text.includes('PRIVATE-DEVICE') && !text.includes('SENSITIVE'))
    const report = await readFile(join(result.directory, 'report.md'), 'utf8')
    assert.ok(report.includes('incomplete-more-returned'))
    assert.ok(!report.includes('PRIVATE-DEVICE') && !report.includes('SENSITIVE'))
    await atomicJson(join(w.config.secretsDir, 'tokens.json'), parseTokens(bodyTokens))
  } finally { await w.dispose() }
})
