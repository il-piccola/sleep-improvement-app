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
