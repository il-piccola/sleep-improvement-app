import { randomUUID } from 'node:crypto'
import { chmod, link, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

export async function syncDir(path) {
  if (process.platform === 'win32') return
  const dir = await open(path, 'r')
  try { await dir.sync() } finally { await dir.close() }
}

export async function durableDirectory(path, mode = 0o700) {
  const first = await mkdir(path, { recursive: true, mode })
  if (!first) return
  // mkdir's mode is stripped by the unit umask (0077 would take the group
  // traversal a shared snapshot needs); set it explicitly on what we made.
  for (let dir = path; ; dir = dirname(dir)) {
    await chmod(dir, mode)
    if (dir === first) break
  }
  // Flush the entries that make newly created directories reachable.
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    await syncDir(dir)
    if (dir === dirname(first)) break
  }
}

export async function durableWrite(path, bytes, { exclusive = false } = {}) {
  const dir = dirname(path)
  await durableDirectory(dir)
  const tmp = `${path}.${randomUUID()}.tmp`
  const file = await open(tmp, 'wx', 0o600)
  try {
    try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
    // Linking a complete file gives no-clobber semantics without exposing
    // a partial authorization or immutable object if the process dies.
    if (exclusive) await link(tmp, path)
    else await rename(tmp, path)
    await syncDir(dir)
  } finally { await rm(tmp, { force: true }) }
}

export async function durableRemove(path) {
  await rm(path, { force: true })
  await syncDir(dirname(path))
}

// Serialize stale-lock reclamation separately. Without that guard a second
// reclaimer could unlink a live lock after the first reclaimer replaced it.
export async function withLocalLock(path, busy, run) {
  // Ownership is published whole (complete tmp file, then a no-clobber
  // link), so a kill during acquisition never leaves an unreadable owner.
  const acquire = async (target) => {
    const tmp = `${target}.${randomUUID()}.tmp`
    try {
      const file = await open(tmp, 'wx', 0o600)
      try { await file.writeFile(`${process.pid} ${new Date().toISOString()}\n`); await file.sync() }
      finally { await file.close() }
      await link(tmp, target)
    } finally { await rm(tmp, { force: true }) }
  }
  const deadOwner = async (target) => {
    const owner = await readFile(target, 'utf8').catch((failure) => {
      if (failure.code === 'ENOENT') return null
      throw failure
    })
    if (owner === null) return true
    const pid = Number(owner.split(' ')[0])
    if (!Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return false }
    catch (failure) { return failure.code === 'ESRCH' }
  }
  try { await acquire(path) }
  catch (error) {
    if (error.code !== 'EEXIST') throw error
    const reclaimPath = `${path}.reclaim`
    try { await acquire(reclaimPath) }
    catch (failure) {
      if (failure.code !== 'EEXIST') throw failure
      // A reclaim guard left by a dead process is itself reclaimable once.
      if (!await deadOwner(reclaimPath)) throw busy()
      await rm(reclaimPath, { force: true })
      try { await acquire(reclaimPath) }
      catch { throw busy() }
    }
    try {
      if (!await deadOwner(path)) throw busy()
      await rm(path, { force: true })
      try { await acquire(path) }
      catch (failure) { if (failure.code === 'EEXIST') throw busy(); throw failure }
    } finally { await rm(reclaimPath, { force: true }) }
  }
  try { return await run() }
  finally { await rm(path, { force: true }) }
}
