import { enableFixturePeriodic } from './o17-phase3-fixtures.mjs'
// O-17 Phase 2 acceptance fixture: a restored collector state takes the
// next incremental sync through the real syncOnce with an injected fake
// Withings request -- duplicate days, a late correction, a page failure
// that must not advance the cursor -- then outbox, local canon republication
// and a fresh restore. No network, no tokens (request injection only, in
// the style of tests/withings-sync.test.ts), no health data.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { syncOnce, syncState, type Request } from '../server/withings/sync.ts'
import { locations } from '../server/withings/config.ts'
// @ts-expect-error plain .mjs runner module, no type declarations
import { collectorConfig, createOutboxEntry, listOutboxEntries, runPublish, runSync, verifyCollector } from '../scripts/o17-collector/collector.mjs'
// @ts-expect-error plain .mjs canon module, no type declarations
import { restore } from '../scripts/o17-canon/canon.mjs'
// @ts-expect-error plain .mjs canon module, no type declarations
import { LocalStorage } from '../scripts/o17-canon/storage.mjs'

const day = '2026-10-24', base = Date.parse(`${day}T00:00:00+09:00`) / 1000
function fake() {
  const versions = new Map<string, number>()
  let failSecondPage = false
  const summary = (d: string) => ({ id: d, startdate: Date.parse(`${d}T01:00:00+09:00`) / 1000,
    enddate: Date.parse(`${d}T02:00:00+09:00`) / 1000, modified: base + (versions.get(d) ?? 0), model_id: 63, hash_deviceid: 'synthetic' })
  const request: Request = async (_path, p) => {
    if (p.action === 'getsummary' && p.lastupdate && failSecondPage) {
      // First delta page lands, the second dies: nothing may commit.
      if (p.offset) throw new Error('injected page outage')
      return { series: [...versions.keys()].map(summary), more: 1, offset: 1 }
    }
    if (p.action === 'getsummary') return { series: p.lastupdate ? [...versions.keys()].map(summary) : [summary(p.startdateymd)] }
    if (p.action === 'getactivity') return { activities: [{ date: p.startdateymd, timezone: 'Asia/Tokyo', steps: 1, brand: 18 }] }
    const date = new Date(Number(p.startdate) * 1000 + 9 * 3600000).toISOString().slice(0, 10)
    return { series: [{ startdate: Number(p.startdate) + 3600, enddate: Number(p.startdate) + 7200,
      state: versions.get(date) ? 2 : 1, model_id: 63, hr: { [Number(p.startdate) + 3600]: 70 } }] }
  }
  return { request, versions, setFailSecondPage: (v: boolean) => { failSecondPage = v } }
}
const configFor = (root: string, name: string, tree: string) => collectorConfig({
  dataDir: join(root, name, 'server-data'), outboxDir: join(root, name, 'outbox'),
  canonTreeDir: tree, displayDir: join(root, name, 'display'),
  collector: 'fixture', codeCommit: 'fixture-commit', enabled: true,
}, {})
const tick = () => new Promise(r => setTimeout(r, 5)) // strictly newer processedAt

test('restored state: page failure, duplicate and late correction, outbox, republication', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'o17-collector-sync-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const tree = join(root, 'canon-tree')
  const api = fake()

  // Generation 1 on a first collector, published to the local canon tree.
  const first = configFor(root, 'first', tree)
  const firstSync = join(first.dataDir, 'withings', 'sync')
  await syncOnce({ root: firstSync, account: 'synthetic-owner', request: api.request, from: day, today: '2026-10-27' })
  await writeFile(join(first.dataDir, 'withings', 'source-selection.json'),
    JSON.stringify({ provider: 'withings', from: day }))
  await createOutboxEntry(first)
  assert.equal((await runPublish(first, { localOnly: true, allowEmptyTree: true })).publication, 1)

  // The shadow collector is restored from the canon alone, into nothing.
  const shadow = configFor(root, 'shadow', tree)
  await mkdir(join(root, 'shadow'), { recursive: true })
  await enableFixturePeriodic(shadow)
  const restored = await restore(new LocalStorage(tree), join(root, 'shadow-state'))
  assert.equal(restored.publication, 1)
  shadow.dataDir = join(root, 'shadow-state', 'server-data')
  const shadowSync = join(shadow.dataDir, 'withings', 'sync')
  const before = (await syncState(shadowSync))!
  assert.equal((await verifyCollector(shadow)).rawDays, 4)
  assert.equal(before.cursor, base)

  // A late correction exists upstream, but the delta dies on page two:
  // pointer and cursor stay exactly where they were, no bundle is made.
  await tick()
  api.versions.set('2026-10-25', 20)
  api.setFailSecondPage(true)
  const incremental = () => syncOnce({ root: shadowSync, account: 'synthetic-owner',
    request: api.request, today: '2026-10-28' })
  await assert.rejects(runSync(shadow, { executeSync: incremental }))
  assert.deepEqual(await syncState(shadowSync), before)
  assert.equal((await listOutboxEntries(shadow)).length, 0)

  // Retry: the correction lands once, unchanged days keep their hash and
  // provenance (no duplicates), the new day arrives, the cursor advances
  // only to the correction actually stored.
  api.setFailSecondPage(false)
  const synced = await runSync(shadow, { executeSync: incremental })
  assert.equal(synced.bundleCreated, true)
  const after = (await syncState(shadowSync))!
  assert.equal(Object.keys(after.days).length, 5)
  assert.notEqual(after.days['2026-10-25'].hash, before.days['2026-10-25'].hash)
  assert.deepEqual(after.days['2026-10-26'], before.days['2026-10-26'])
  assert.ok(after.days['2026-10-28'])
  assert.equal(after.cursor, base + 20)
  assert.notEqual(after.contentHash, before.contentHash)

  // Dry-run sees only the corrected and the new raw object as new; the
  // republication is generation 2 and a fresh restore verifies whole.
  const dry = await runPublish(shadow, { dryRun: true })
  assert.deepEqual([dry.currentPublication, dry.nextPublication, dry.sameGeneration,
    dry.newRawObjects, dry.wouldReject], [1, 2, false, 2, null])
  const published = await runPublish(shadow, { localOnly: true })
  assert.equal(published.publication, 2)
  assert.equal(published.contentHash, after.contentHash)
  await restore(new LocalStorage(tree), join(root, 'again'))
  const again = configFor(root, 'again-check', tree)
  again.dataDir = join(root, 'again', 'server-data')
  const verified = await verifyCollector(again)
  assert.deepEqual([verified.rawDays, verified.contentHash, verified.cursor,
    verified.pending], [5, after.contentHash, base + 20, false])
})

test('collector paths come from the environment, defaults stay cwd-relative', () => {
  assert.deepEqual(locations('/repo', {}), {
    dataDir: '/repo/server-data',
    secretsDir: '/repo/runtime-secrets/withings',
    rawDir: '/repo/server-data/withings/probe',
  })
  assert.deepEqual(locations('/repo', {
    HEALTH_IMPORT_DATA_DIR: '/home/nashiri/sleep-compass/collector/server-data',
    SLEEP_COMPASS_WITHINGS_SECRETS_DIR: '/home/nashiri/sleep-compass/secrets/withings',
  }), {
    dataDir: '/home/nashiri/sleep-compass/collector/server-data',
    secretsDir: '/home/nashiri/sleep-compass/secrets/withings',
    rawDir: '/home/nashiri/sleep-compass/collector/server-data/withings/probe',
  })
})

test('sync script itself refuses when the collector guard is set and not 1', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'o17-guard-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const exec = promisify(execFile)
  const dataDir = join(root, 'server-data')
  await assert.rejects(
    exec(process.execPath, ['--import', 'tsx', 'scripts/withings-sync.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, HEALTH_IMPORT_DATA_DIR: dataDir,
        SLEEP_COMPASS_WITHINGS_SECRETS_DIR: join(root, 'secrets'),
        SLEEP_COMPASS_COLLECTOR_ENABLED: '0' },
    }),
    (e: { stderr: string }) => e.stderr.includes('collector-disabled'))
  // Refused before config, tokens or directories: nothing was created.
  assert.equal(await stat(dataDir).then(() => true, () => false), false)
})
