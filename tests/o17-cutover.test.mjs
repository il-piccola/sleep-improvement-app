import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readlink, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import test from 'node:test'
import { promisify } from 'node:util'
import { publish } from '../scripts/o17-canon/canon.mjs'
import { LocalStorage } from '../scripts/o17-canon/storage.mjs'
import { sha256, sha256File } from '../scripts/o17-canon/util.mjs'
import { collectorConfig } from '../scripts/o17-collector/collector.mjs'
import { credentialsDecrypt, credentialsEncrypt } from '../scripts/o17-cutover/credentials.mjs'
import { currentSnapshot, displayFetch, promoteDisplaySnapshot } from '../scripts/o17-cutover/display.mjs'
import { preflight } from '../scripts/o17-cutover/runtime.mjs'
import { archiveTar } from '../scripts/o17-cutover/tar.mjs'

const exec = promisify(execFile)
const json = (value) => Buffer.from(JSON.stringify(value))
async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), 'o17-cutover-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
async function bundle(root, revision, at) {
  const snapshot = `snap-${revision}`
  const manifest = json({ snapshotId: snapshot, schemaVersion: 1, datasets: [] })
  await mkdir(join(root, 'snapshot'), { recursive: true })
  const entries = {
    'metadata.json': { codeCommit: 'fixture', collector: 'fixture', capturedAt: at },
    'current.json': { version: 1, revision, snapshot, from: '2026-10-02',
      processedAt: at, days: {}, contentHash: sha256(revision) },
    'status.json': { state: 'ready', processedAt: at },
    'source-selection.json': { provider: 'withings', from: '2026-10-02' },
    'snapshot/complete.json': { schemaVersion: 1, snapshotId: snapshot, manifestSha256: sha256(manifest) },
  }
  for (const [name, data] of Object.entries(entries)) await writeFile(join(root, name), json(data))
  await writeFile(join(root, 'snapshot/manifest.json'), manifest)
  return root
}
async function tar(path, root, names) {
  await pipeline(Readable.from(archiveTar(root, names)), createWriteStream(path, { mode: 0o600 }))
}
function rewriteHeader(block, modify) {
  const header = Buffer.from(block)
  modify(header)
  header.fill(32, 148, 156)
  const sum = header.reduce((n, value) => n + value, 0)
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  return header
}

test('tailnet snapshots transfer verified generations and refuse the full failure matrix', async (t) => {
  const root = await temp(t)
  const tree = new LocalStorage(join(root, 'canon'))
  const snapshots = join(root, 'snapshots-root')
  const display = join(root, 'display')
  const path = join(root, 'fixture.tar')
  const transfer = (source = path) => displayFetch(display, ['/bin/cat', source])
  const source = await bundle(join(root, 'source'), 'rev1', '2026-10-03T00:00:00.000Z')
  await publish(tree, source)
  await promoteDisplaySnapshot(tree.root, snapshots)
  const first = await currentSnapshot(snapshots)
  await tar(path, first)
  assert.equal((await transfer()).publication, 1)
  const active = await readlink(join(display, 'active'))

  await publish(tree, source)
  await promoteDisplaySnapshot(tree.root, snapshots)
  const fresh = await currentSnapshot(snapshots)
  await tar(path, fresh)
  assert.equal((await transfer()).statusRevision, 2)
  await tar(path, first)
  await assert.rejects(transfer(), /status-rollback/)
  assert.equal(await readlink(join(display, 'active')), active)

  await publish(tree, await bundle(join(root, 'second'), 'rev2', '2026-10-04T00:00:00.000Z'))
  await promoteDisplaySnapshot(tree.root, snapshots)
  const second = await currentSnapshot(snapshots)
  const bad = join(root, 'mutated')
  await cp(second, bad, { recursive: true })
  const pointer = join(bad, 'canon/withings/current.json')
  const saved = await readFile(pointer)
  await writeFile(pointer, '{}')
  await tar(path, bad)
  await assert.rejects(transfer(), /invalid-pointer/)
  assert.equal(await readlink(join(display, 'active')), active)
  await rm(pointer)
  await tar(path, bad)
  await assert.rejects(transfer(), /missing-pointer/)
  assert.equal(await readlink(join(display, 'active')), active)
  await assert.rejects(displayFetch(display, ['/bin/false']))
  assert.equal(await readlink(join(display, 'active')), active)

  await tar(path, second)
  const valid = await readFile(path)
  for (const modify of [(h) => { h[156] = 50 }, (h) => { h.fill(0, 0, 100); h.write('../escape') }]) {
    await writeFile(path, Buffer.concat([rewriteHeader(valid.subarray(0, 512), modify), valid.subarray(512)]))
    await assert.rejects(transfer(), /invalid-ustar/)
    assert.equal(await readlink(join(display, 'active')), active)
  }
  await writeFile(path, Buffer.concat([valid.subarray(0, 512), valid]))
  await assert.rejects(transfer(), /invalid-ustar/)
  assert.equal(await readlink(join(display, 'active')), active)
  await writeFile(path, valid)
  assert.equal((await transfer()).publication, 2)
  const newer = await readlink(join(display, 'active'))
  await tar(path, fresh)
  await assert.rejects(transfer(), /publication-rollback/)
  assert.equal(await readlink(join(display, 'active')), newer)
  assert.ok((await readdir(display)).every((name) => !name.startsWith('.tailnet-fetch-')))
})

test('preflight exposes marker, operation lock and pending only as refusal flags', async (t) => {
  const root = await temp(t)
  const config = collectorConfig({ repoDir: root, dataDir: join(root, 'data'), secretsDir: join(root, 'private') }, {})
  const sync = join(config.dataDir, 'withings', 'sync')
  await mkdir(config.secretsDir, { mode: 0o700 })
  await mkdir(sync, { recursive: true })
  for (const [name, file] of [
    ['marker', join(config.secretsDir, 'refresh-in-progress.json')],
    ['operationLock', join(config.secretsDir, 'operation.lock')],
    ['pending', join(sync, 'pending.json')],
  ]) {
    await writeFile(file, 'fixture-body-must-not-travel', { mode: 0o600 })
    const report = await preflight(config, { git: '/bin/false', systemctl: '/bin/false',
      clock: '/bin/false', 'skip-drive': true })
    const oauth = report.checks.find((item) => item.name === 'oauth-state')
    assert.equal(oauth.ok, false)
    assert.equal(oauth.detail[name], true)
    assert.ok(!JSON.stringify(report).includes('fixture-body-must-not-travel'))
    await rm(file)
  }
})

test('age round trip, wrong key, changed ciphertext, existing destination and extra file', async (t) => {
  const age = process.env.SLEEP_COMPASS_AGE ?? 'age'
  const keygen = process.env.O17_TEST_AGE_KEYGEN ?? 'age-keygen'
  try { await exec(age, ['--version']); await exec(keygen, ['--version']) }
  catch (error) { if (error.code === 'ENOENT') { t.skip('age and age-keygen are unavailable'); return } throw error }
  const root = await temp(t)
  const source = join(root, 'source')
  await mkdir(source, { mode: 0o700 })
  await writeFile(join(source, 'config.env'), 'SYNTHETIC_ONLY=fixture\n', { mode: 0o600 })
  await writeFile(join(source, 'tokens.json'), '{"synthetic":true}\n', { mode: 0o600 })
  const key = join(root, 'age-key')
  const other = join(root, 'other-key')
  await exec(keygen, ['-o', key])
  await exec(keygen, ['-o', other])
  const recipient = (await exec(keygen, ['-y', key])).stdout.trim()
  const output = join(root, 'ciphertext')
  const encrypted = await credentialsEncrypt({ source, output, recipient, age })
  assert.equal(encrypted.sha256, await sha256File(output))
  assert.equal((await stat(output)).mode & 0o777, 0o600)
  const dest = join(root, 'restored')
  const args = { input: output, dest, identity: key, expectedHash: encrypted.sha256, age }
  await assert.rejects(credentialsDecrypt({ ...args, identity: other }), /credential-decrypt-failed/)
  await assert.rejects(credentialsDecrypt({ ...args, expectedHash: '0'.repeat(64) }), /ciphertext-hash-mismatch/)
  assert.equal((await credentialsDecrypt(args)).count, 2)
  assert.deepEqual((await readdir(dest)).sort(), ['config.env', 'tokens.json'])
  assert.equal((await stat(dest)).mode & 0o777, 0o700)
  assert.equal((await stat(join(dest, 'tokens.json'))).mode & 0o777, 0o600)
  await assert.rejects(credentialsDecrypt(args), /destination-exists/)
  await writeFile(join(source, 'extra.json'), '{}')
  await assert.rejects(credentialsEncrypt({ source, output: join(root, 'extra.age'), recipient, age }), /credential-file-set/)
  const extraTar = join(root, 'extra.tar')
  const extraAge = join(root, 'extra.age')
  await tar(extraTar, source)
  await exec(age, ['--encrypt', '--recipient', recipient, '--output', extraAge, extraTar])
  await assert.rejects(credentialsDecrypt({ ...args, input: extraAge, dest: join(root, 'never'),
    expectedHash: await sha256File(extraAge) }), /credential-decrypt-failed/)
})
