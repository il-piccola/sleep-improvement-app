import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { atomicJson } from '../server/withings/storage.ts'

test('Windows reader contention retries atomic replacement without truncating the old file', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'withings-reader-'))
  const path = join(root, 'status.json')
  let reader: ReturnType<typeof spawn> | undefined
  try {
    await atomicJson(path, { revision: 'old' })
    reader = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$stream = [System.IO.File]::Open($env:WITHINGS_TEST_LOCK_FILE, "Open", "Read", "Read"); try { [Console]::WriteLine("locked"); Start-Sleep -Milliseconds 700 } finally { $stream.Dispose() }'],
    { windowsHide: true, env: { ...process.env, WITHINGS_TEST_LOCK_FILE: path } })
    const exited = once(reader, 'exit')
    const [output] = await once(reader.stdout!, 'data')
    assert.match(String(output), /locked/)
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { revision: 'old' })
    await atomicJson(path, { revision: 'new' })
    await exited
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { revision: 'new' })
  } finally {
    if (reader && reader.exitCode === null) reader.kill()
    await rm(root, { recursive: true, force: true })
  }
})
