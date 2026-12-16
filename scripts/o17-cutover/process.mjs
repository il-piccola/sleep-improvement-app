import { spawn } from 'node:child_process'
import { CanonError } from '../o17-canon/util.mjs'

export function startCommand(argv, { input = false, timeout = 900000 } = {}) {
  if (!Array.isArray(argv) || !argv.length || argv.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new CanonError('invalid-command')
  }
  const child = spawn(argv[0], argv.slice(1), { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore'] })
  let timer
  const done = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new CanonError('command-timeout'))
      child.kill('SIGKILL')
      child.stdout.destroy()
      child.stdin?.destroy()
    }, timeout)
    child.once('error', () => reject(new CanonError('command-unavailable')))
    child.once('close', (code) => code === 0 ? resolve() : reject(new CanonError('command-failed')))
  }).finally(() => clearTimeout(timer))
  // The stream and exit can fail in either order.
  done.catch(() => {})
  return { child, done }
}
