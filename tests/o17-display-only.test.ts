import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { loadHealthImportConfig } from '../server/config.ts'

test('role honors .env.local and rejects unknown overrides', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'o17-role-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, '.env.local'), 'SLEEP_COMPASS_ROLE=display-only\n')
  assert.equal(loadHealthImportConfig(root, {}).role, 'display-only')
  assert.equal(loadHealthImportConfig(root, { SLEEP_COMPASS_ROLE: 'collector' }).role, 'collector')
  assert.throws(() => loadHealthImportConfig(root, { SLEEP_COMPASS_ROLE: 'unknown' }), /invalid-sleep-compass-role/)
})

test('display-only rescan returns before any data access or sync spawn', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'o17-display-only-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const data = join(root, 'data')
  const secrets = join(root, 'fixture-secrets')
  await mkdir(join(data, 'withings'), { recursive: true })
  await mkdir(secrets)
  // Invalid data makes any attempted source selection fail, including at startup.
  const sentinel = join(data, 'withings', 'source-selection.json')
  await writeFile(sentinel, 'synthetic-invalid-json')
  // Detached children would inherit cwd. A replacement sync entrypoint
  // proves a child was invoked independently of any collector script guard.
  await mkdir(join(root, 'scripts'))
  await writeFile(join(root, 'scripts/withings-sync.ts'),
    "import { writeFileSync } from 'node:fs'; writeFileSync('unexpected-sync', 'fixture')\n")
  // Resolve tsx in the repo, since the server runs with a private fixture cwd.
  const tsx = import.meta.resolve('tsx')
  const serverPath = fileURLToPath(new URL('../server/server.ts', import.meta.url))
  const listener = createServer()
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', resolve)
  })
  const address = listener.address()
  assert.ok(address && typeof address === 'object')
  await new Promise<void>((resolve) => listener.close(() => resolve()))
  const log = await open(join(root, 'server.log'), 'wx', 0o600)
  const child = spawn(process.execPath, ['--import', tsx, serverPath], {
    cwd: root, stdio: ['ignore', log.fd, log.fd],
    env: { ...process.env, SLEEP_COMPASS_ROLE: 'display-only', SLEEP_COMPASS_COLLECTOR_ENABLED: '1',
      HEALTH_IMPORT_DATA_DIR: data, HEALTH_IMPORT_STARTUP_SCAN_ENABLED: '1', HEALTH_IMPORT_WATCH_ENABLED: '1',
      SLEEP_COMPASS_WITHINGS_SECRETS_DIR: secrets, HEALTH_IMPORT_SERVER_PORT: String(address.port) },
  })
  const stopped = new Promise<void>((resolve) => { child.once('close', () => resolve()); child.once('error', () => resolve()) })
  try {
    let result: Response | undefined
    for (let attempt = 0; attempt < 100 && !result; attempt++) {
      result = await fetch(`http://127.0.0.1:${address.port}/api/rescan`, { method: 'POST' }).catch(() => undefined)
      if (!result) await delay(30)
    }
    assert.equal(result?.status, 409)
    assert.deepEqual(await result?.json(), { state: 'display-only', collector: 'nashiri', sync: 'periodic' })
    assert.deepEqual(await readdir(secrets), [])
    assert.deepEqual(await readdir(join(data, 'withings')), ['source-selection.json'])
    assert.equal(await readFile(sentinel, 'utf8'), 'synthetic-invalid-json')
    assert.ok(!(await readdir(root)).includes('unexpected-sync'))
  } finally {
    child.kill()
    await stopped
    await log.close()
  }
})
