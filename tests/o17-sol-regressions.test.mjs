// Regressions from the finished-code Sol re-review (2026-12-16).
// Synthetic only: no Withings, no Drive, no real credentials.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { promisify } from 'node:util'
import { checkSnapshotMarkers } from '../scripts/o17-canon/canon.mjs'
import { sha256 } from '../scripts/o17-canon/util.mjs'
import { authorizationStatus, collectorConfig } from '../scripts/o17-collector/collector.mjs'
import { archiveTar, extractTar } from '../scripts/o17-cutover/tar.mjs'

const exec = promisify(execFile)
async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), 'o17-sol-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
async function refused(args, env, pattern) {
  await assert.rejects(exec(process.execPath, args, {
    cwd: process.cwd(),
    env: { ...process.env, SLEEP_COMPASS_COLLECTOR_ENABLED: undefined, ...env },
  }), (e) => pattern.test(e.stderr))
}

test('direct sync and legacy network commands refuse without the runner', async (t) => {
  const root = await temp(t)
  const paths = { HEALTH_IMPORT_DATA_DIR: join(root, 'data'),
    SLEEP_COMPASS_WITHINGS_SECRETS_DIR: join(root, 'secrets') }
  // Absent guard used to mean "legacy install, sync anyway".
  await refused(['--import', 'tsx', 'scripts/withings-sync.ts'], paths, /collector-disabled/)
  // Guard 1 alone is not authorization: the one-run claim is always needed.
  await refused(['--import', 'tsx', 'scripts/withings-sync.ts'],
    { ...paths, SLEEP_COMPASS_COLLECTOR_ENABLED: '1' }, /sync-authorization-required/)
  await refused(['--import', 'tsx', 'scripts/withings.ts', 'refresh'], paths, /collector-disabled/)
  await refused(['--import', 'tsx', 'scripts/withings.ts', 'probe',
    '--from', '2026-12-01', '--to', '2026-12-02'], paths, /collector-disabled/)
  await refused(['--import', 'tsx', 'scripts/withings-history.ts'], paths, /collector-disabled/)
  await refused(['--import', 'tsx', 'scripts/withings.ts', 'connect'],
    { ...paths, SLEEP_COMPASS_COLLECTOR_ENABLED: '1' }, /reauthorization-not-authorized/)
})

test('forced command requires the exact request', async (t) => {
  const root = await temp(t)
  const script = 'scripts/o17-cutover/display-snapshot-forced-command.mjs'
  for (const request of ['', 'display-snapshot extra', 'shell']) {
    await assert.rejects(exec(process.execPath, [script, root],
      { env: { ...process.env, SSH_ORIGINAL_COMMAND: request } }))
  }
})

test('tar reader rejects ignored-field tampering and unaligned trailing zeroes', async (t) => {
  const root = await temp(t)
  await writeFile(join(root, 'a.json'), '{}')
  const pieces = []
  for await (const chunk of archiveTar(root, ['a.json'])) pieces.push(chunk)
  const valid = Buffer.concat(pieces)
  const dest = async (name) => { const p = join(root, name); await mkdir(p); return p }
  await extractTar(Readable.from([valid]), await dest('ok'))
  await assert.rejects(extractTar(Readable.from([Buffer.concat([valid, Buffer.alloc(1)])]),
    await dest('trailing')), /invalid-ustar/)
  const tampered = Buffer.from(valid)
  tampered.write('0000777\0', 100) // mode outside the emitted subset
  tampered.fill(32, 148, 156)
  const sum = tampered.subarray(0, 512).reduce((n, v) => n + v, 0)
  tampered.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  await assert.rejects(extractTar(Readable.from([tampered]), await dest('mode')), /invalid-ustar/)
})

test('consumed permit is still reported after the authorization file is gone', async (t) => {
  const root = await temp(t)
  const config = collectorConfig({ dataDir: join(root, 'collector', 'server-data') }, {})
  assert.equal(config.stateDir, join(root, 'collector', 'state')) // shipped unit path
  await mkdir(config.stateDir, { recursive: true })
  await writeFile(join(config.stateDir, 'consumed-fixture.json'), '{}')
  assert.deepEqual(await authorizationStatus(config),
    { oneShot: false, periodic: false, consumed: true })
})

test('a snapshot missing a declared dataset is incomplete', () => {
  const manifest = Buffer.from(JSON.stringify({ snapshotId: 'snap1', schemaVersion: 1,
    datasets: [{ path: 'sleep-records.jsonl', byteLength: 2, sha256: sha256('{}') }] }))
  const files = new Map([['manifest.json', manifest],
    ['complete.json', Buffer.from(JSON.stringify({ snapshotId: 'snap1', schemaVersion: 1,
      manifestSha256: sha256(manifest) }))]])
  assert.throws(() => checkSnapshotMarkers(files, 'snap1'), /snapshot-incomplete/)
  files.set('sleep-records.jsonl', Buffer.from('{}'))
  checkSnapshotMarkers(files, 'snap1')
})
