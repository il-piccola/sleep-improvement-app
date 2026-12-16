import assert from 'node:assert/strict'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { refreshBoundary } from '../server/withings/refreshBoundary.ts'
import { execNodeFixture } from './o17-phase3-fixtures.mjs'

const phase = process.argv[2]
if (phase) {
  const root = process.argv[3]
  await refreshBoundary(join(root, 'refresh-in-progress.json'), join(root, 'tokens.json'),
    async () => ({ synthetic: 'new' }), (boundary) => {
      if (boundary === phase) process.kill(process.pid, 'SIGKILL')
    })
} else {
  for (const boundary of ['marker', 'response', 'tokens', 'cleared']) {
    test(`refresh crash at ${boundary}`, async (t) => {
      if (process.platform === 'win32') { t.skip('requires SIGKILL'); return }
      const root = await mkdtemp(join(tmpdir(), 'o17-refresh-'))
      t.after(() => rm(root, { recursive: true, force: true }))
      const marker = join(root, 'refresh-in-progress.json')
      const tokens = join(root, 'tokens.json')
      await writeFile(tokens, '{"synthetic":"old"}', { mode: 0o600 })
      await assert.rejects(execNodeFixture([fileURLToPath(import.meta.url), boundary, root]),
        (error: { signal: string }) => error.signal === 'SIGKILL')
      assert.equal(await lstat(marker).then(() => true, () => false), boundary !== 'cleared')
      assert.equal(JSON.parse(await readFile(tokens, 'utf8')).synthetic,
        ['marker', 'response'].includes(boundary) ? 'old' : 'new')
      if (boundary !== 'cleared') {
        await assert.rejects(refreshBoundary(marker, tokens, async () => assert.fail('provider reached')),
          /reauthorization-required-refresh-uncertain/)
      } else {
        await refreshBoundary(marker, tokens, async () => ({ synthetic: 'newer' }))
        assert.equal(JSON.parse(await readFile(tokens, 'utf8')).synthetic, 'newer')
      }
    })
  }
}
