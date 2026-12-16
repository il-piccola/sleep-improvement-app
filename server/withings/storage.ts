import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, chmod, lstat, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

const exec = promisify(execFile)

/** Restrict private directories before any credentials or health data are written. */
export async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if ((await lstat(path)).isSymbolicLink()) throw new Error('Private directory must not be a symbolic link')
  if (process.platform === 'win32') {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { windowsHide: true })
    const sid = stdout.trim()
    if (!/^S-1-[\d-]+$/.test(sid)) throw new Error('Cannot determine private directory owner')
    await exec('icacls.exe', [path, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`], { windowsHide: true })
  } else await chmod(path, 0o700)
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const directory = await open(path, 'r')
  try { await directory.sync() } finally { await directory.close() }
}

export async function atomicJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, 'wx', 0o600)
    try { await file.writeFile(JSON.stringify(value, null, 2)); await file.sync() } finally { await file.close() }
    // Windows readers/scanners can briefly deny replacement. Retain the old
    // complete file and retry the atomic rename; never truncate the target.
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, path); break }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || attempt >= 6) throw error
        await new Promise(resolve => setTimeout(resolve, 50 * 2 ** attempt))
      }
    }
    await syncDirectory(dirname(path))
  } finally { await rm(temporary, { force: true }) }
}

export async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'))
}

/** No automatic stale-lock stealing: a lost refresh response may have rotated credentials. */
export async function withLock<T>(directory: string, work: () => Promise<T>): Promise<T> {
  const path = join(directory, 'operation.lock')
  let lock
  try { lock = await open(path, 'wx', 0o600) } catch {
    throw new Error('Withings operation is locked. Check running commands before removing operation.lock.')
  }
  try { await lock.writeFile(String(process.pid)); return await work() }
  finally { await lock.close(); await rm(path, { force: true }) }
}
