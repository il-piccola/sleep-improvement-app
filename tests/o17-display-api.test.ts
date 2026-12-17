// O-17 display API tests: generation pinning and the display-only route
// inventory. Synthetic sync fixture only; no Withings, no health data.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { loadSelectedData } from '../server/withings/runtime.ts'
import { syncOnce, type Request } from '../server/withings/sync.ts'

const day = '2026-10-24', base = Date.parse(`${day}T00:00:00+09:00`) / 1000
const request: Request = async (_path, p) => {
  if (p.action === 'getsummary') return { series: [{ id: day, startdate: base + 3600,
    enddate: base + 7200, modified: base, model_id: 63, hash_deviceid: 'synthetic' }] }
  if (p.action === 'getactivity') return { activities: [{ date: p.startdateymd, timezone: 'Asia/Tokyo', steps: 1, brand: 18 }] }
  return { series: [{ startdate: base + 3600, enddate: base + 7200, state: 1, model_id: 63,
    hr: { [base + 3600]: 70 } }] }
}

test('a request pins one display generation; the next request sees the switch', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'o17-display-api-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const genA = join(root, 'generations', 'a', 'server-data')
  const syncRoot = join(genA, 'withings', 'sync')
  await mkdir(syncRoot, { recursive: true })
  await syncOnce({ root: syncRoot, account: 'synthetic-owner', request, from: day, today: day })
  await writeFile(join(genA, 'withings', 'source-selection.json'),
    JSON.stringify({ provider: 'withings', from: day }))
  // Generation B: same snapshot, a status that could only come from B.
  const genB = join(root, 'generations', 'b', 'server-data')
  await cp(genA, genB, { recursive: true })
  const statusPath = join(genB, 'withings', 'sync', 'status.json')
  const status = JSON.parse(await readFile(statusPath, 'utf8'))
  await writeFile(statusPath, JSON.stringify({ ...status, state: 'retry-needed', error: 'synthetic-b' }))

  await symlink(join('generations', 'a'), join(root, 'active'))
  const dataDir = join(root, 'active', 'server-data')
  const first = await loadSelectedData(join(root, 'legacy'), dataDir)
  assert.equal(first?.syncStatus?.state, 'ready')
  await rm(join(root, 'active'))
  await symlink(join('generations', 'b'), join(root, 'active'))
  const second = await loadSelectedData(join(root, 'legacy'), dataDir)
  // Same process, no restart: the new generation is read, and its status
  // arrives with its own snapshot, never mixed with A's.
  assert.equal(second?.syncStatus?.error, 'synthetic-b')
  assert.equal(second?.snapshotId, first?.snapshotId)
})

test('display-only inventory: no update route, no legacy fallback, fixed codes, boot id', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'o17-display-routes-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const listener = createServer()
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve)
  })
  const address = listener.address()
  assert.ok(address && typeof address === 'object')
  await new Promise<void>((resolve) => listener.close(() => resolve()))
  const log = await open(join(root, 'server.log'), 'wx', 0o600)
  const child = spawn(process.execPath,
    ['--import', import.meta.resolve('tsx'),
      fileURLToPath(new URL('../server/server.ts', import.meta.url))], {
      cwd: root, stdio: ['ignore', log.fd, log.fd],
      env: { ...process.env, SLEEP_COMPASS_ROLE: 'display-only', SLEEP_COMPASS_COLLECTOR_ENABLED: '0',
        HEALTH_IMPORT_DATA_DIR: join(root, 'missing-data'),
        HEALTH_IMPORT_SERVER_PORT: String(address.port), SLEEP_COMPASS_BOOT_ID: 'boot-fixture-1' },
    })
  const stopped = new Promise<void>((resolve) => { child.once('close', () => resolve()); child.once('error', () => resolve()) })
  const base = `http://127.0.0.1:${address.port}`
  try {
    let up = false
    for (let i = 0; i < 100 && !up; i++) {
      up = await fetch(`${base}/api/healthz`).then(() => true, () => false)
      if (!up) await delay(30)
    }
    assert.ok(up)
    // Every data route: fixed-code 503 without a display copy, no paths.
    for (const path of ['health-records', 'summaries', 'import-status', 'source-audit',
      'unified-timeline', 'sleep-health-context', 'drive-sync-status']) {
      const res = await fetch(`${base}/api/${path}`)
      assert.equal(res.status, 503, path)
      assert.deepEqual(await res.json(), { error: 'display-data-unavailable' }, path)
    }
    // The one update route refuses; other writes do not exist.
    assert.equal((await fetch(`${base}/api/rescan`, { method: 'POST' })).status, 409)
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      assert.equal((await fetch(`${base}/api/health-records`, { method })).status, 404, method)
    }
    const health = await fetch(`${base}/api/healthz`,
      { headers: { 'x-sleep-compass-request-id': 'req-fixture-1' } })
    const body = await health.json()
    assert.deepEqual([body.bootId, body.requestId], ['boot-fixture-1', 'req-fixture-1'])
    assert.equal(health.headers.get('cache-control'), 'no-store, max-age=0')
  } finally {
    child.kill()
    await stopped
    await log.close()
  }
  const logged = await readFile(join(root, 'server.log'), 'utf8')
  assert.ok(logged.includes('"event":"cutover-check"'))
  assert.ok(!logged.includes('missing-data')) // no filesystem path in the log
})
