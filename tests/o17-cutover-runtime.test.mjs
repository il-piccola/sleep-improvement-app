// Synthetic fixtures only; no real credential or health values.
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { sha256 } from '../scripts/o17-canon/util.mjs'
import { collectorConfig } from '../scripts/o17-collector/collector.mjs'
import { credentialsCheck } from '../scripts/o17-cutover/credentials.mjs'
import { preflight, runtimeManifest, verifyRuntimeManifest } from '../scripts/o17-cutover/runtime.mjs'

async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), 'o17-runtime-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
async function tool(root, name, body) {
  const path = join(root, name)
  await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 })
  await chmod(path, 0o700)
  return path
}

test('credentials-check reports shape and account match, never values', async (t) => {
  const root = await temp(t)
  const source = join(root, 'secrets')
  await mkdir(source, { mode: 0o700 })
  await writeFile(join(source, 'config.env'),
    'WITHINGS_CLIENT_ID=synthetic-id\nWITHINGS_CLIENT_SECRET=synthetic-value\n', { mode: 0o600 })
  await writeFile(join(source, 'tokens.json'), JSON.stringify({
    userid: 'synthetic-user', accessToken: 'synthetic-a', refreshToken: 'synthetic-r',
    scope: 'user.activity', expiresAt: 1, savedAt: '2026-12-16T00:00:00Z',
  }), { mode: 0o600 })
  const current = join(root, 'current.json')
  await writeFile(current, JSON.stringify({
    account: sha256(JSON.stringify(['withings', 'synthetic-user'])),
  }))
  const report = await credentialsCheck({ source, current })
  assert.equal(report.ok, true)
  assert.equal(report.accountMatches, true)
  assert.ok(!JSON.stringify(report).includes('synthetic'))
  await writeFile(current, JSON.stringify({ account: '0'.repeat(64) }))
  assert.equal((await credentialsCheck({ source, current })).ok, false)
})

test('runtime manifest pins checkout, artifacts, versions, units and allowlisted env', async (t) => {
  const root = await temp(t)
  const commit = 'a'.repeat(40)
  const git = await tool(root, 'git', `echo ${commit}`)
  const rclone = await tool(root, 'rclone', 'echo "rclone v1.60.1"')
  const age = await tool(root, 'age', 'echo "v1.4.0"')
  await mkdir(join(root, 'dist'))
  await writeFile(join(root, 'dist', 'app.js'), 'synthetic build')
  await writeFile(join(root, 'package-lock.json'), '{}')
  await writeFile(join(root, 'sync.service'), '[Service]\n')
  await writeFile(join(root, 'env'), 'SLEEP_COMPASS_ROLE=collector\nUNLISTED_VALUE=synthetic\n')
  const config = collectorConfig({ repoDir: root, dataDir: join(root, 'data'), rclone }, {})
  const opts = { git, age, units: 'sync.service', 'env-file': join(root, 'env') }
  const manifest = await runtimeManifest(config, opts)
  assert.equal(manifest.commit, commit)
  assert.equal(manifest.buildArtifacts.length, 1)
  assert.equal(manifest.versions.rclone, '1.60.1')
  assert.equal(manifest.effectiveEnv.SLEEP_COMPASS_ROLE, 'collector')
  assert.ok(!JSON.stringify(manifest).includes('UNLISTED_VALUE'))
  const path = join(root, 'manifest.json')
  await writeFile(path, JSON.stringify(manifest))
  assert.equal((await verifyRuntimeManifest(config, { ...opts, 'runtime-manifest': path })).ok, true)
  await writeFile(join(root, 'dist', 'app.js'), 'changed build')
  const result = await verifyRuntimeManifest(config, { ...opts, 'runtime-manifest': path })
  assert.equal(result.ok, false)
  assert.ok(result.mismatches.includes('buildArtifacts'))
})

test('preflight expectations follow the cutover stage', async (t) => {
  const root = await temp(t)
  const config = collectorConfig({ repoDir: root, dataDir: join(root, 'data'),
    secretsDir: join(root, 'private') }, {})
  await mkdir(config.secretsDir, { mode: 0o700 })
  const launchctl = await tool(root, 'launchctl', 'echo \'"fixture.sync" => disabled\'')
  const clock = await tool(root, 'clock', 'echo yes')
  const opts = { git: '/bin/false', launchctl, 'launchd-label': 'fixture.sync', clock,
    'skip-drive': true, 'expect-secrets': 'empty' }
  const report = await preflight(config, opts)
  const byName = Object.fromEntries(report.checks.map((c) => [c.name, c]))
  assert.equal(byName.guard.ok, true)
  assert.equal(byName['secrets-directory'].ok, true)
  assert.equal(byName.clock.ok, true)
  assert.equal(byName.launchd.ok, true)
  const wrong = await preflight(config, { ...opts, 'expect-guard': '1' })
  assert.equal(wrong.checks.find((c) => c.name === 'guard').ok, false)
})

// --- O-17 Phase 3 pre-work defect regression: role-specific rclone ---

test('runtime manifest role: only display-only may record rclone absent', async (t) => {
  const root = await temp(t)
  const savedRole = process.env.SLEEP_COMPASS_ROLE
  delete process.env.SLEEP_COMPASS_ROLE
  t.after(() => {
    if (savedRole === undefined) delete process.env.SLEEP_COMPASS_ROLE
    else process.env.SLEEP_COMPASS_ROLE = savedRole
  })
  const git = await tool(root, 'git', `echo ${'a'.repeat(40)}`)
  const age = await tool(root, 'age', 'echo "v1.4.0"')
  const rclone = await tool(root, 'rclone', 'echo "rclone v1.60.1"')
  await mkdir(join(root, 'dist'))
  await writeFile(join(root, 'dist', 'app.js'), 'synthetic build')
  await writeFile(join(root, 'package-lock.json'), '{}')
  const envFor = async (name, role) => {
    const path = join(root, name)
    await writeFile(path, role ? `SLEEP_COMPASS_ROLE=${role}\n` : '')
    return path
  }
  const displayEnv = await envFor('display-env', 'display-only')
  const collectorEnv = await envFor('collector-env', 'collector')
  const emptyEnv = await envFor('empty-env', null)
  const missing = collectorConfig({ repoDir: root, dataDir: join(root, 'data'),
    rclone: join(root, 'no-such-rclone') }, {})
  const present = collectorConfig({ repoDir: root, dataDir: join(root, 'data'), rclone }, {})
  const base = { git, age }

  const manifest = await runtimeManifest(missing, { ...base, 'env-file': displayEnv })
  assert.equal(manifest.role, 'display-only')
  assert.equal(manifest.versions.rclone, null)
  assert.equal(manifest.versions.age, '1.4.0')
  const path = join(root, 'display-manifest.json')
  await writeFile(path, JSON.stringify(manifest))
  assert.equal((await verifyRuntimeManifest(missing,
    { ...base, 'env-file': displayEnv, 'runtime-manifest': path })).ok, true)
  // A role edit in the manifest is a mismatch, never a new instruction.
  await writeFile(path, JSON.stringify({ ...manifest, role: 'collector' }))
  let result = await verifyRuntimeManifest(missing,
    { ...base, 'env-file': displayEnv, 'runtime-manifest': path })
  assert.equal(result.ok, false)
  assert.ok(result.mismatches.includes('role'))
  // A pre-role manifest fails verification and is regenerated.
  const { role: _dropped, ...old } = manifest
  await writeFile(path, JSON.stringify(old))
  result = await verifyRuntimeManifest(missing,
    { ...base, 'env-file': displayEnv, 'runtime-manifest': path })
  assert.ok(result.mismatches.includes('role'))

  await assert.rejects(runtimeManifest(missing, { ...base, 'env-file': collectorEnv }))
  await assert.rejects(runtimeManifest(missing, { ...base, 'env-file': emptyEnv }))
  await assert.rejects(runtimeManifest(present, { ...base, role: 'banana' }),
    /invalid-runtime-role/)
  await assert.rejects(runtimeManifest(present,
    { ...base, role: 'collector', 'env-file': displayEnv }), /invalid-runtime-role/)
  // Age is never optional, and a broken existing rclone is not "absent".
  await assert.rejects(runtimeManifest(missing,
    { git, age: join(root, 'no-such-age'), 'env-file': displayEnv }))
  const broken = join(root, 'broken-rclone')
  await writeFile(broken, '#!/no-such-interpreter-xyz\n', { mode: 0o700 })
  await chmod(broken, 0o700)
  await assert.rejects(runtimeManifest(
    collectorConfig({ repoDir: root, dataDir: join(root, 'data'), rclone: broken }, {}),
    { ...base, 'env-file': displayEnv }))
  // Display-only with rclone present still records its version.
  assert.equal((await runtimeManifest(present, { ...base, 'env-file': displayEnv }))
    .versions.rclone, '1.60.1')
  // A manifest cannot choose its own role through the env file it pins:
  // without caller-supplied role inputs this is a collector, rclone required.
  await writeFile(path, JSON.stringify(manifest))
  await assert.rejects(verifyRuntimeManifest(missing, { ...base, 'runtime-manifest': path }))
  // Process role and caller env file may not disagree, quoted or not.
  process.env.SLEEP_COMPASS_ROLE = 'collector'
  try {
    await assert.rejects(runtimeManifest(missing, { ...base, 'env-file': displayEnv }),
      /invalid-runtime-role/)
  } finally { delete process.env.SLEEP_COMPASS_ROLE }
  const quoted = join(root, 'quoted-env')
  await writeFile(quoted, 'SLEEP_COMPASS_ROLE="display-only"\n')
  assert.equal((await runtimeManifest(missing, { ...base, 'env-file': quoted })).role,
    'display-only')
  const spaced = join(root, 'spaced-env')
  await writeFile(spaced, 'SLEEP_COMPASS_ROLE = "collector"\n')
  process.env.SLEEP_COMPASS_ROLE = 'display-only'
  try {
    await assert.rejects(runtimeManifest(missing, { ...base, 'env-file': spaced }),
      /invalid-runtime-role/)
  } finally { delete process.env.SLEEP_COMPASS_ROLE }
  // Substituting display-only + absent rclone into a collector manifest fails.
  const collector = await runtimeManifest(present, { ...base, 'env-file': collectorEnv })
  const collectorPath = join(root, 'collector-manifest.json')
  await writeFile(collectorPath, JSON.stringify({ ...collector, role: 'display-only',
    versions: { ...collector.versions, rclone: null } }))
  result = await verifyRuntimeManifest(present,
    { ...base, 'env-file': collectorEnv, 'runtime-manifest': collectorPath })
  assert.equal(result.ok, false)
  assert.ok(result.mismatches.includes('role') && result.mismatches.includes('versions'))
})
