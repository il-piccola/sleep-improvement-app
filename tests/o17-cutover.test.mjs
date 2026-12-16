import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { chmod, chown, cp, lstat, mkdir, mkdtemp, readFile, readlink, readdir, rm, stat, writeFile } from 'node:fs/promises'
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
import { archiveTar, extractTar } from '../scripts/o17-cutover/tar.mjs'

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

// --- O-17 Phase 3 pre-work defect regressions (synthetic only) ---

function craftedHeader(name, size, type = '0') {
  const block = Buffer.alloc(512)
  const octal = (n, w) => n.toString(8).padStart(w - 1, '0') + '\0'
  block.write(name)
  block.write(octal(type === '5' ? 0o700 : 0o600, 8), 100)
  block.write(octal(0, 8), 108); block.write(octal(0, 8), 116)
  block.write(octal(size, 12), 124); block.write(octal(0, 12), 136)
  block.fill(32, 148, 156); block.write(type, 156)
  block.write('ustar\0' + '00', 257)
  block.write(octal(block.reduce((n, v) => n + v, 0), 7) + ' ', 148)
  return block
}
const paddedBody = (body) =>
  Buffer.concat([body, Buffer.alloc((512 - body.length % 512) % 512)])
function craftedRecord(path) {
  let length = path.length + 8
  while (String(length).length + path.length + 7 !== length) {
    length = String(length).length + path.length + 7
  }
  return Buffer.from(`${length} path=${path}\n`, 'latin1')
}
const craftedPax = (path, body = craftedRecord(path)) =>
  Buffer.concat([craftedHeader('pax-header', body.length, 'x'), paddedBody(body)])
const craftedFile = (name, body = Buffer.from('x')) =>
  Buffer.concat([craftedHeader(name, body.length), paddedBody(body)])
const craftedArchive = (...parts) => Buffer.concat([...parts, Buffer.alloc(1024)])
async function collectTar(root, names) {
  const pieces = []
  for await (const chunk of archiveTar(root, names)) pieces.push(chunk)
  return Buffer.concat(pieces)
}

test('tar carries 100/101/105-char components and the 256 boundary, plain and pax', async (t) => {
  const root = await temp(t)
  const src = join(root, 'src')
  const generation = `canon/withings/generations/${'g'.repeat(105)}/manifest.json`
  const files = {
    ['a'.repeat(100)]: 'hundred',
    ['b'.repeat(101)]: 'hundred-one',
    ['c'.repeat(105)]: 'hundred-five',
    [generation]: 'generation',
    [`${'d'.repeat(150)}/${'e'.repeat(105)}`]: 'pax-256',
    [`${'f'.repeat(155)}/${'h'.repeat(100)}`]: 'ustar-256',
    'pax-path': 'literal-placeholder',
    'pax-header': 'literal-header',
  }
  for (const [name, body] of Object.entries(files)) {
    await mkdir(join(src, name, '..'), { recursive: true })
    await writeFile(join(src, name), body)
  }
  const bytes = await collectTar(src)
  const dest = join(root, 'dest')
  await mkdir(dest)
  // Fragmented delivery, as a stream may hand it over.
  const chunks = []
  for (let i = 0; i < bytes.length; i += 13) chunks.push(bytes.subarray(i, i + 13))
  await extractTar(Readable.from(chunks), dest)
  for (const [name, body] of Object.entries(files)) {
    assert.equal(await readFile(join(dest, name), 'utf8'), body, name.length)
  }
  // 257 characters stay outside the validated name space.
  const tooLong = join(root, 'too-long')
  await mkdir(join(tooLong, 'i'.repeat(150)), { recursive: true })
  await writeFile(join(tooLong, 'i'.repeat(150), 'j'.repeat(106)), 'x')
  await assert.rejects(collectTar(tooLong), /invalid-ustar/)
  // The credentials shape stays exact plain ustar.
  const creds = join(root, 'creds')
  await mkdir(creds)
  await writeFile(join(creds, 'config.env'), 'SYNTHETIC=1\n')
  await writeFile(join(creds, 'tokens.json'), '{}\n')
  const credDest = join(root, 'cred-dest')
  await mkdir(credDest)
  await extractTar(Readable.from([await collectTar(creds, ['config.env', 'tokens.json'])]),
    credDest, { allowed: ['config.env', 'tokens.json'], maxFiles: 2 })
  assert.deepEqual((await readdir(credDest)).sort(), ['config.env', 'tokens.json'])
})

test('tar extractor refuses malicious and non-canonical long names', async (t) => {
  const root = await temp(t)
  const long = 'g'.repeat(105)
  const valid = craftedArchive(craftedPax(long), craftedFile('pax-path'))
  const highBit = Buffer.from(craftedRecord(long))
  highBit[highBit.length - 2] = 0xe1
  const cases = {
    absolute: craftedArchive(craftedPax(`/${long}`), craftedFile('pax-path')),
    dotdot: craftedArchive(craftedPax(`../${long}`), craftedFile('pax-path')),
    'extra-record': craftedArchive(
      craftedPax(long, Buffer.concat([craftedRecord('k'.repeat(101)), Buffer.from('13 comment=xx\n')])),
      craftedFile('pax-path')),
    'wrong-length': craftedArchive(
      craftedPax(long, Buffer.from(`999 path=${long}\n`)), craftedFile('pax-path')),
    'high-bit': craftedArchive(craftedPax(long, highBit), craftedFile('pax-path')),
    'global-pax': craftedArchive(craftedHeader('pax-header', 0, 'g')),
    'gnu-longname': craftedArchive(craftedHeader('././@LongLink', 0, 'L')),
    link: craftedArchive(craftedHeader('a.json', 0, '2')),
    special: craftedArchive(craftedHeader('a.json', 0, '3')),
    dangling: craftedArchive(craftedPax(long)),
    repeated: craftedArchive(craftedPax(long), craftedPax(long), craftedFile('pax-path')),
    'short-name-pax': craftedArchive(craftedPax('short.json'), craftedFile('pax-path')),
    'representable-pax': craftedArchive(
      craftedPax(`${'f'.repeat(155)}/${'h'.repeat(100)}`), craftedFile('pax-path')),
    'placeholder-mismatch': craftedArchive(craftedPax(long), craftedFile('other.json')),
    'placeholder-slash-alias': craftedArchive(craftedPax(long), craftedHeader('pax-path/', 0, '5')),
    duplicate: craftedArchive(craftedPax(long), craftedFile('pax-path'),
      craftedPax(long), craftedFile('pax-path')),
    'zero-size-pax': craftedArchive(craftedHeader('pax-header', 0, 'x'), craftedFile('pax-path')),
    'oversized-pax': craftedArchive(craftedPax(long, Buffer.alloc(300, 97)), craftedFile('pax-path')),
    'leading-zero-length': craftedArchive(
      craftedPax(long, Buffer.from(`0112 path=${'k'.repeat(101)}\n`)), craftedFile('pax-path')),
    'pax-header-alias': craftedArchive(
      Buffer.concat([craftedHeader('pax-header2', craftedRecord(long).length, 'x'),
        paddedBody(craftedRecord(long))]), craftedFile('pax-path')),
  }
  for (const [name, bytes] of Object.entries(cases)) {
    const dest = join(root, name)
    await mkdir(dest)
    await assert.rejects(extractTar(Readable.from([bytes]), dest), /invalid-ustar/, name)
  }
  const allowedDest = join(root, 'allowed')
  await mkdir(allowedDest)
  await assert.rejects(extractTar(Readable.from([valid]), allowedDest,
    { allowed: [long] }), /invalid-ustar/) // x itself is banned, not just the name
  // Pax bytes count toward the byte limit; entries toward the count limit.
  const byteDest = join(root, 'bytes')
  await mkdir(byteDest)
  await assert.rejects(extractTar(Readable.from([valid]), byteDest,
    { maxBytes: valid.length - 1 }), /archive-size-limit/)
  const countDest = join(root, 'count')
  await mkdir(countDest)
  await assert.rejects(extractTar(Readable.from([craftedArchive(
    craftedPax(long), craftedFile('pax-path'), craftedFile('b.json'))]), countDest,
    { maxFiles: 1 }), /archive-limit/)
  const okDest = join(root, 'ok')
  await mkdir(okDest)
  await extractTar(Readable.from([valid]), okDest, { maxBytes: valid.length, maxFiles: 1 })
  assert.equal(await readFile(join(okDest, long), 'utf8'), 'x')
})

test('group-readable promotion sets and verifies group and mode; owner-only stays', async (t) => {
  const root = await temp(t)
  const tree = new LocalStorage(join(root, 'canon'))
  await publish(tree, await bundle(join(root, 'source'), 'rev1', '2026-10-03T00:00:00.000Z'))
  const walk = async (path, out = []) => {
    const info = await lstat(path)
    out.push({ path, gid: info.gid, mode: info.mode & 0o7777, dir: info.isDirectory() })
    if (info.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await walk(join(path, name), out)
    }
    return out
  }
  // A second group where the environment permits one (supplementary group,
  // or root in a test VM); the real unprivileged publisher/SSH-reader proof
  // stays with the machine stage.
  const other = process.getgroups?.().find((g) => g !== process.getgid()) ??
    (process.getuid?.() === 0 ? 65534 : null)
  const snapshots = join(root, 'shared-root')
  await mkdir(snapshots)
  if (other !== null) await chown(snapshots, process.getuid(), other)
  const gid = other ?? process.getgid()
  process.env.SLEEP_COMPASS_DISPLAY_SNAPSHOT_GROUP_READABLE = '1'
  try {
    await promoteDisplaySnapshot(tree.root, snapshots)
    const current = await currentSnapshot(snapshots)
    for (const entry of await walk(snapshots)) {
      if (entry.path === join(snapshots, 'current')) continue // the symlink itself
      assert.equal(entry.gid, gid, entry.path)
      assert.equal(entry.mode, entry.dir ? 0o2750 : 0o640, entry.path)
    }
    assert.ok((await walk(current)).some((e) => e.path.endsWith('record.json')))
    // An existing destination that lost its metadata is refused, not repaired.
    const link = await readlink(join(snapshots, 'current'))
    const record = await readFile(join(current, 'record.json'))
    await writeFile(join(current, 'record.json'), '{}')
    await chmod(join(current, 'record.json'), 0o600)
    // Metadata error first: the invalid record is never even opened.
    await assert.rejects(promoteDisplaySnapshot(tree.root, snapshots),
      /snapshot-metadata-mismatch/)
    assert.equal(await readlink(join(snapshots, 'current')), link)
    await writeFile(join(current, 'record.json'), record)
    await chmod(join(current, 'record.json'), 0o640)
    await promoteDisplaySnapshot(tree.root, snapshots)
  } finally { delete process.env.SLEEP_COMPASS_DISPLAY_SNAPSHOT_GROUP_READABLE }
  const plain = join(root, 'plain-root')
  await promoteDisplaySnapshot(tree.root, plain)
  for (const entry of await walk(await currentSnapshot(plain))) {
    assert.equal(entry.mode, entry.dir ? 0o700 : 0o600, entry.path)
  }
})
