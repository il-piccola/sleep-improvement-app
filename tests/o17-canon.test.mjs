// O-17 Phase 0 fixture tests: synthetic data only, local backend plus a
// fake Drive CLI runner. No network, no real Drive, no health data.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import { execNodeFixture } from './o17-phase3-fixtures.mjs'
import { POINTER, STATUS, backupLegacy, publish, readPointer, readStatus, restore, updateDisplay } from '../scripts/o17-canon/canon.mjs'
import { DriveCliStorage, LocalStorage, putImmutable, selectUniqueChild } from '../scripts/o17-canon/storage.mjs'
import { semanticHash, sha256, validateCanonPath } from '../scripts/o17-canon/util.mjs'

const json = (v) => Buffer.from(JSON.stringify(v, null, 2))
async function put(root, rel, bytes) {
  const p = join(root, ...rel.split('/'))
  await mkdir(join(p, '..'), { recursive: true })
  await writeFile(p, bytes)
  return p
}

async function makeBundle(dir, { revision = 'rev1', capturedAt = '2026-12-16T01:02:03.000Z', value = 1 } = {}) {
  const snapshot = `snap-${revision}`
  const days = {}
  for (const day of ['2026-12-14', '2026-12-15']) {
    const bytes = json({ summary: [{ day, value }], detail: {}, activity: {} })
    await put(dir, `raw/run-${revision}/${day}.json`, bytes)
    days[day] = { run: `run-${revision}`, day, hash: semanticHash(bytes) }
  }
  const manifest = json({ snapshotId: snapshot, schemaVersion: 1, datasets: [] })
  await put(dir, 'snapshot/manifest.json', manifest)
  await put(dir, 'snapshot/data.json', json({ synthetic: value }))
  await put(dir, 'snapshot/complete.json',
    json({ snapshotId: snapshot, schemaVersion: 1, manifestSha256: sha256(manifest) }))
  await put(dir, 'metadata.json', json({ codeCommit: 'abc123', collector: 'fixture', capturedAt }))
  await put(dir, 'current.json', json({
    version: 1, revision, account: 'synthetic', from: '2026-12-14', days, cursor: 0,
    reconcileIndex: 0, snapshot, contentHash: sha256(`content-${value}`),
    processedAt: capturedAt, latestMeasurementAt: null,
  }))
  await put(dir, 'status.json', json({ state: 'ready', processedAt: capturedAt, pendingDays: 0 }))
  await put(dir, 'source-selection.json', json({ provider: 'withings', from: '2026-12-14' }))
  return dir
}

async function setup(t, { display = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'o17-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const canon = new LocalStorage(join(root, 'canon-root'))
  const first = await publish(canon, await makeBundle(join(root, 'src1')))
  const ctx = { root, canon, first, displayRoot: join(root, 'display') }
  if (display) await updateDisplay(canon, ctx.displayRoot)
  ctx.publishSecond = () => publish(canon, join(root, 'src2'))
  await makeBundle(join(root, 'src2'),
    { revision: 'rev2', capturedAt: '2026-12-16T02:02:03.000Z', value: 2 })
  return ctx
}
const activeId = async (ctx) => (await readlink(join(ctx.displayRoot, 'active'))).split('/').at(-1)
const exists = (p) => stat(p).then(() => true, () => false)

test('publish, restore and display a normal generation', async (t) => {
  const ctx = await setup(t)
  assert.equal(ctx.first.publication, 1)
  assert.equal(ctx.first.rawDays, 2)
  assert.match(ctx.first.checkpoint, /^canon\/withings\/checkpoints\/2026\/12\//)

  const restored = await restore(ctx.canon, join(ctx.root, 'restored'))
  assert.equal(restored.generationId, ctx.first.generationId)
  const sync = join(ctx.root, 'restored', 'server-data', 'withings', 'sync')
  assert.equal(JSON.parse(await readFile(join(sync, 'current.json'), 'utf8')).revision, 'rev1')
  assert.equal(JSON.parse(await readFile(join(sync, 'status.json'), 'utf8')).state, 'ready')
  assert.ok(await exists(join(ctx.root, 'restored', 'server-data', 'withings', 'source-selection.json')))
  assert.ok(await exists(join(sync, 'runs', 'run-rev1', '2026-12-15.json')))
  assert.ok(await exists(join(sync, 'processed', 'snapshots', 'snap-rev1', 'complete.json')))

  const shown = await updateDisplay(ctx.canon, ctx.displayRoot)
  assert.equal(shown.changed, true)
  assert.equal(await activeId(ctx), ctx.first.generationId)
  // Display copy carries no raw by default, but raw was still verified.
  assert.equal(await exists(join(ctx.displayRoot, 'active', 'server-data', 'withings', 'sync', 'runs')), false)
  const again = await updateDisplay(ctx.canon, ctx.displayRoot)
  assert.deepEqual([again.changed, again.publication], [false, 1])
})

test('republish is idempotent, even with a fresh capture time', async (t) => {
  const ctx = await setup(t)
  const same = await publish(ctx.canon, join(ctx.root, 'src1'))
  assert.deepEqual([same.publication, same.generationId, same.filesCreated],
    [1, ctx.first.generationId, 0])
  await put(join(ctx.root, 'src1'), 'metadata.json',
    json({ codeCommit: 'abc123', collector: 'fixture', capturedAt: '2026-12-16T03:00:00.000Z' }))
  const recaptured = await publish(ctx.canon, join(ctx.root, 'src1'))
  assert.equal(recaptured.publication, 1)
  assert.equal(recaptured.checkpoint, ctx.first.checkpoint)
  assert.equal(recaptured.filesCreated, 0)
  const second = await ctx.publishSecond()
  assert.equal(second.publication, 2)
})

test('incomplete generation (missing manifest) is rejected and remembered', async (t) => {
  const ctx = await setup(t, { display: true })
  const second = await ctx.publishSecond()
  await rm(join(ctx.canon.root, 'canon', 'withings', 'generations', second.generationId, 'manifest.json'))
  await assert.rejects(updateDisplay(ctx.canon, ctx.displayRoot), /missing/)
  assert.equal(await activeId(ctx), ctx.first.generationId)
  await assert.rejects(updateDisplay(ctx.canon, ctx.displayRoot), /failed-generation/)
  await assert.rejects(updateDisplay(ctx.canon, ctx.displayRoot, { force: true }), /missing/)
  assert.equal(await activeId(ctx), ctx.first.generationId)
})

test('missing snapshot complete.json is rejected', async (t) => {
  const ctx = await setup(t, { display: true })
  await ctx.publishSecond()
  await rm(join(ctx.canon.root, 'canon', 'withings', 'snapshots', 'snap-rev2', 'complete.json'))
  await assert.rejects(updateDisplay(ctx.canon, ctx.displayRoot), /missing/)
  assert.equal(await activeId(ctx), ctx.first.generationId)
})

test('missing raw object is rejected even for a raw-free display', async (t) => {
  const ctx = await setup(t, { display: true })
  const second = await ctx.publishSecond()
  const manifest = JSON.parse(await readFile(join(ctx.canon.root, 'canon', 'withings',
    'generations', second.generationId, 'manifest.json'), 'utf8'))
  await rm(join(ctx.canon.root, ...manifest.raw[0].path.split('/')))
  await assert.rejects(updateDisplay(ctx.canon, ctx.displayRoot), /missing/)
  assert.equal(await activeId(ctx), ctx.first.generationId)
})

test('SHA-256 mismatch is rejected', async (t) => {
  const ctx = await setup(t, { display: true })
  await ctx.publishSecond()
  const data = join(ctx.canon.root, 'canon', 'withings', 'snapshots', 'snap-rev2', 'data.json')
  const bytes = await readFile(data)
  bytes[bytes.length - 3] ^= 1 // same size, different hash
  await writeFile(data, bytes)
  await assert.rejects(updateDisplay(ctx.canon, ctx.displayRoot), /sha256-mismatch/)
  assert.equal(await activeId(ctx), ctx.first.generationId)
  await assert.rejects(restore(ctx.canon, join(ctx.root, 'bad')), /sha256-mismatch/)
})

test('publication rollback is rejected', async (t) => {
  const ctx = await setup(t, { display: true })
  const pointerPath = join(ctx.canon.root, 'canon', 'withings', 'current.json')
  const firstPointer = await readFile(pointerPath)
  const second = await ctx.publishSecond()
  await updateDisplay(ctx.canon, ctx.displayRoot)
  assert.equal(await activeId(ctx), second.generationId)
  await writeFile(pointerPath, firstPointer)
  await assert.rejects(updateDisplay(ctx.canon, ctx.displayRoot), /publication-rollback/)
  assert.equal(await activeId(ctx), second.generationId)
})

test('legacy backup is immutable and read back', async (t) => {
  const ctx = await setup(t)
  const file = await put(ctx.root, 'legacy.tar.gz', Buffer.from('synthetic archive'))
  const one = await backupLegacy(ctx.canon, file, 'apple-health-processed-2026-12-16.tar.gz')
  assert.equal(one.sha256, sha256(Buffer.from('synthetic archive')))
  assert.equal((await backupLegacy(ctx.canon, file, 'apple-health-processed-2026-12-16.tar.gz')).created, false)
  await writeFile(file, 'different bytes!!')
  await assert.rejects(backupLegacy(ctx.canon, file, 'apple-health-processed-2026-12-16.tar.gz'),
    /mismatch/)
})

test('Drive listing: pagination and duplicate detection (fake runner)', async () => {
  const pages = [
    { files: [{ id: 'a', name: 'one.json', size: '3' }], nextPageToken: 'p2' },
    { files: [{ id: 'b', name: 'two.json', size: '4' }] },
  ]
  const calls = []
  const drive = new DriveCliStorage({
    rootId: 'root1',
    runCli: async (args) => { calls.push(args); return JSON.stringify(pages[calls.length - 1]) },
  })
  const children = await drive.listChildren('root1')
  assert.deepEqual(children.map((c) => [c.name, c.size]), [['one.json', 3], ['two.json', 4]])
  assert.match(calls[1].at(-1), /"pageToken":"p2"/)
  assert.throws(() => selectUniqueChild(
    [{ id: 'x', name: 'dup' }, { id: 'y', name: 'dup' }], 'dup'), /duplicate-name/)

  const dupDrive = new DriveCliStorage({
    rootId: 'root1',
    runCli: async () => JSON.stringify({ files: [
      { id: 'x', name: 'a.json' }, { id: 'y', name: 'a.json' }] }),
  })
  await assert.rejects(dupDrive.stat('a.json'), /duplicate-name/)
})

test('path traversal is rejected', () => {
  for (const p of ['../x', 'a/../../x', '/abs', 'a\\b', 'a//b', '.hidden/x']) {
    assert.throws(() => validateCanonPath(p), /invalid-/)
  }
})

test('CLI publishes and restores with JSON-only summary output', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'o17-cli-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await makeBundle(join(root, 'src'))
  const cli = new URL('../scripts/o17-canon.mjs', import.meta.url).pathname
  const run = async (...args) => JSON.parse((await execNodeFixture(
    [cli, ...args, '--backend', 'local', '--root', join(root, 'canon')])).stdout)
  const published = await run('publish', '--isolated-tree', '--source', join(root, 'src'))
  assert.equal(published.publication, 1)
  assert.equal('sync' in published, false)
  const restored = await run('restore', '--dest', join(root, 'out'), '--no-raw')
  assert.deepEqual([restored.generationId, restored.includeRaw], [published.generationId, false])
})

test('old or same-instant generation cannot be republished', async (t) => {
  const ctx = await setup(t)
  await ctx.publishSecond()
  await assert.rejects(publish(ctx.canon, join(ctx.root, 'src1')), /old-generation/)
  await makeBundle(join(ctx.root, 'src3'),
    { revision: 'rev3', capturedAt: '2026-12-16T02:02:03.000Z', value: 3 })
  await assert.rejects(publish(ctx.canon, join(ctx.root, 'src3')), /old-generation/)
  // The pointed-to generation itself still retries idempotently.
  assert.equal((await ctx.publishSecond()).publication, 2)
})

test('manifest that disagrees with current.json is rejected', async (t) => {
  const ctx = await setup(t)
  const manifestPath = join(ctx.canon.root, 'canon', 'withings', 'generations',
    ctx.first.generationId, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.raw[0].run = 'run-other' // counts and paths still look fine
  const bytes = json(manifest)
  await writeFile(manifestPath, bytes)
  const pointerPath = join(ctx.canon.root, 'canon', 'withings', 'current.json')
  const pointer = JSON.parse(await readFile(pointerPath, 'utf8'))
  pointer.manifestSha256 = sha256(bytes) // hash gate passes; structure must not
  await writeFile(pointerPath, json(pointer))
  await assert.rejects(restore(ctx.canon, join(ctx.root, 'bad')), /manifest-current-mismatch/)
})

test('expected publication/generation pins are enforced', async (t) => {
  const ctx = await setup(t)
  await assert.rejects(restore(ctx.canon, join(ctx.root, 'bad'),
    { expected: { generationId: 'gen-other' } }), /expected-mismatch/)
  await assert.rejects(updateDisplay(ctx.canon, ctx.displayRoot,
    { expected: { manifestSha256: '0'.repeat(64) } }), /expected-mismatch/)
  const ok = await restore(ctx.canon, join(ctx.root, 'pinned'), {
    expected: { publication: 1, generationId: ctx.first.generationId,
      manifestSha256: ctx.first.manifestSha256 },
  })
  assert.equal(ok.publication, 1)
})

test('restore destination must be absent; publish lock is exclusive', async (t) => {
  const ctx = await setup(t)
  await mkdir(join(ctx.root, 'empty'))
  await assert.rejects(restore(ctx.canon, join(ctx.root, 'empty')), /destination-exists/)
  await writeFile(join(ctx.canon.root, 'o17-publish.lock'), 'held\n')
  await assert.rejects(ctx.publishSecond(), /publish-locked/)
})

test('Drive CLI strict output: malformed list and page loop (fake runner)', async () => {
  for (const out of ['', '{"files":{}}', '{"files":[{"id":"x"}]}', 'not json', '[]']) {
    const drive = new DriveCliStorage({ rootId: 'root1', runCli: async () => out })
    await assert.rejects(drive.listChildren('root1'), /drive-cli-malformed-output/)
  }
  const looping = new DriveCliStorage({
    rootId: 'root1',
    runCli: async () => JSON.stringify({ files: [], nextPageToken: 'same' }),
  })
  await assert.rejects(looping.listChildren('root1'), /drive-list-page-loop/)
})

test('newly uploaded Drive file with a wrong checksum is rejected (fake runner)', async (t) => {
  // Drive staging must live inside home. Prefer the writable repo in a
  // managed checkout, with the historical home cache as a fallback.
  const cwd = process.cwd()
  const parent = relative(homedir(), cwd).startsWith('..') ? join(homedir(), '.cache') : cwd
  await mkdir(parent, { recursive: true })
  const workDir = await mkdtemp(join(parent, '.o17-test-'))
  t.after(() => rm(workDir, { recursive: true, force: true }))
  const drive = new DriveCliStorage({
    rootId: 'root1', workDir,
    runCli: async (args) => JSON.stringify(args.includes('list') ? { files: [] } : {
      id: 'f1', name: 'a.json', size: '3', mimeType: 'application/json',
      parents: ['root1'], sha256Checksum: '0'.repeat(64),
    }),
  })
  await assert.rejects(putImmutable(drive, 'a.json', Buffer.from('abc')), /sha256-mismatch/)
})

test('publication 1 legacy status is readable and upgrades to immutable revision 1', async (t) => {
  const { canon, root, displayRoot } = await setup(t)
  const pointer = await readPointer(canon)
  const status = await readStatus(canon, pointer)
  const { statusRevision, statusSha256, statusPath, ...legacy } = pointer
  const { statusRevision: ignored, ...legacyStatus } = status
  await canon.update(POINTER, json(legacy))
  await canon.update(STATUS, json(legacyStatus))
  assert.deepEqual(await readStatus(canon, await readPointer(canon)), legacyStatus)
  await updateDisplay(canon, displayRoot)
  await publish(canon, join(root, 'src1'))
  const next = await readPointer(canon)
  assert.equal(next.statusRevision, 1)
  assert.equal(next.publication, 1)
  assert.equal(next.manifestSha256, legacy.manifestSha256)
  assert.deepEqual(await canon.read(STATUS), json(legacyStatus))
  await updateDisplay(canon, displayRoot)
  await canon.update(POINTER, json(legacy))
  await assert.rejects(updateDisplay(canon, displayRoot), /status-rollback/)
  await canon.update(POINTER, json({ ...legacy, statusRevision: 1 }))
  await assert.rejects(readPointer(canon), /invalid-pointer/)
})
