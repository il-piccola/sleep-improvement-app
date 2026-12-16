// All identities, health-shaped records and Drive state used here are synthetic.
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { POINTER, parsePointer, pointerTuple } from '../scripts/o17-canon/canon.mjs'
import { sha256 } from '../scripts/o17-canon/util.mjs'
import { setPeriodic } from '../scripts/o17-collector/collector.mjs'

export async function pointerAt(config) {
  const bytes = await readFile(join(config.canonTreeDir, POINTER))
  return { ...pointerTuple(parsePointer(bytes)), pointerSha256: sha256(bytes) }
}

export function fakeDrive(config, pointer = null) {
  const drive = { pointer, writes: 0, fail: null, invalid: false }
  const deps = {
    transport: async ([command]) => {
      if (command === 'read-pointer') return { pointer: drive.pointer }
      if (command !== 'deploy') throw new Error('unexpected-transport-command')
      drive.writes++
      if (drive.fail === 'before') throw new Error('synthetic-interruption')
      drive.pointer = await pointerAt(config)
      if (drive.fail === 'after') throw new Error('synthetic-interruption')
      return { ok: true }
    },
    verifyRemote: async () => {
      if (drive.invalid) throw new Error('synthetic-invalid-graph')
    },
  }
  return { drive, deps }
}

// Existing acquisition tests start after a successful, reconciled cutover.
// Permit behavior is tested separately through the real state transitions.
export async function enableFixturePeriodic(config) {
  const cutoverId = 'fixture-reconciled'
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 })
  for (const kind of ['consumed', 'success']) {
    await writeFile(join(config.stateDir, `${kind}-${cutoverId}.json`),
      JSON.stringify({ cutoverId }), { flag: 'wx', mode: 0o600 })
  }
  const pointer = await pointerAt(config)
  await setPeriodic(config, cutoverId, fakeDrive(config, pointer).deps)
}

// Use file descriptors for the CLI output so the same test works under
// sandboxes that restrict reading back a Node child's pipe.
export async function execNodeFixture(args, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'o17-cli-output-'))
  const out = await open(join(root, 'out'), 'wx', 0o600)
  const err = await open(join(root, 'err'), 'wx', 0o600)
  try {
    const { code, signal } = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, args, { ...options, stdio: ['ignore', out.fd, err.fd] })
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    const stdout = await readFile(join(root, 'out'), 'utf8')
    const stderr = await readFile(join(root, 'err'), 'utf8')
    if (code !== 0) throw Object.assign(new Error('fixture-child-failed'), { code, signal, stdout, stderr })
    return { stdout, stderr }
  } finally {
    await out.close()
    await err.close()
    await rm(root, { recursive: true, force: true })
  }
}
