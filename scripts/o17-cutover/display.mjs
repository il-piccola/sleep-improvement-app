import { randomUUID } from 'node:crypto'
import { chmod, chown, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, rename, rm, symlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { POINTER, assertMonotonic, parsePointer, pointerTuple, updateDisplay, verifyGraph, walkFiles } from '../o17-canon/canon.mjs'
import { durableDirectory, durableWrite, syncDir } from '../o17-canon/durable.mjs'
import { LocalStorage } from '../o17-canon/storage.mjs'
import { CanonError, encodeJson, isTime, parseJsonObject, sha256 } from '../o17-canon/util.mjs'
import { extractTar } from './tar.mjs'
import { startCommand } from './process.mjs'

const snapshotName = /^\d+-\d+-[a-f0-9]{16}$/

export async function currentSnapshot(root) {
  const target = await readlink(join(root, 'current'))
  const name = target.split('/').at(-1)
  if (!snapshotName.test(name) || target !== `snapshots/${name}`) throw new CanonError('invalid-snapshot-link')
  const path = join(root, target)
  if (!(await lstat(path)).isDirectory()) throw new CanonError('invalid-snapshot-link')
  return path
}

async function inspectGraph(root) {
  const backend = new LocalStorage(root)
  const paths = new Set()
  // The restore's verified reads and stats define the required graph.
  // Raw compressed objects are included because raw-free restore verifies them.
  const track = (method) => (path) => { paths.add(path); return backend[method](path) }
  const bytes = await backend.read(POINTER)
  if (!bytes) throw new CanonError('missing-pointer')
  const pointer = parsePointer(bytes)
  await verifyGraph({
    read: (path) => { paths.add(path); return path === POINTER ? bytes : backend.read(path) },
    stat: track('stat'), hash: track('hash'),
  })
  // A very old tree may omit the mutable legacy status.
  const files = []
  for (const path of [...paths].sort()) {
    const info = await backend.stat(path)
    if (info) files.push({ path, bytes: info.size, sha256: path === POINTER ? sha256(bytes) : await backend.hash(path) })
  }
  return { ...pointerTuple(pointer), pointerSha256: sha256(bytes), files }
}

export async function verifySnapshot(path) {
  const record = parseJsonObject(await readFile(join(path, 'record.json')), 'invalid-snapshot-record')
  const verified = await inspectGraph(path)
  if (!isTime(record.promotedAt) || Object.keys(verified).some((key) =>
    JSON.stringify(record[key]) !== JSON.stringify(verified[key]))) throw new CanonError('snapshot-record-mismatch')
  const files = await walkFiles(path)
  if (files.length !== verified.files.length + 1) throw new CanonError('snapshot-extra-file')
  return verified
}

// Shared (group-readable) promotion metadata. Node copyFile preserves the
// source group, so group and mode are set explicitly on every inode and
// verified before current moves; the root directory's group is the shared
// group the operator configured. Group first, then chmod: an ownership
// change can clear the setgid bit.
async function setMetadata(path, gid, mode) {
  const info = await lstat(path)
  await chown(path, info.uid, gid)
  await chmod(path, mode)
}
async function verifyMetadataTree(path, gid, dirMode, fileMode) {
  const info = await lstat(path)
  const mode = info.isDirectory() ? dirMode : info.isFile() ? fileMode : null
  if (mode === null || info.gid !== gid || (info.mode & 0o7777) !== mode) {
    throw new CanonError('snapshot-metadata-mismatch')
  }
  if (info.isDirectory()) {
    for (const name of (await readdir(path)).sort()) {
      await verifyMetadataTree(join(path, name), gid, dirMode, fileMode)
    }
  }
}
async function realDirectory(path) {
  const info = await lstat(path)
  if (!info.isDirectory()) throw new CanonError('snapshot-metadata-mismatch')
  return info
}

export async function promoteDisplaySnapshot(tree, root, expectedHash = null) {
  if (!root) throw new CanonError('snapshot-dir-required')
  root = resolve(root)
  // A dedicated SSH user reads the promoted snapshot through a shared
  // group (setgid root); without that opt-in everything stays owner-only.
  const shared = process.env.SLEEP_COMPASS_DISPLAY_SNAPSHOT_GROUP_READABLE === '1'
  const dirMode = shared ? 0o2750 : 0o700
  const fileMode = shared ? 0o640 : 0o600
  const snapshots = join(root, 'snapshots')
  let gid = null
  if (shared) {
    // The root is a real directory before anything is created under it, so
    // a symlinked root cannot redirect creation or chmod into its target.
    if (!await lstat(root).catch((error) => {
      if (error.code === 'ENOENT') return null
      throw error
    })) await durableDirectory(root, dirMode)
    gid = (await realDirectory(root)).gid
  }
  await durableDirectory(snapshots, dirMode)
  if (shared) {
    await realDirectory(snapshots)
    await setMetadata(root, gid, dirMode)
    await setMetadata(snapshots, gid, dirMode)
    for (const dir of [root, snapshots]) {
      const info = await realDirectory(dir)
      if (info.gid !== gid || (info.mode & 0o7777) !== dirMode) {
        throw new CanonError('snapshot-metadata-mismatch')
      }
    }
  }
  let staging
  const tmpLink = join(root, `.current-${randomUUID()}`)
  try {
    const graph = await inspectGraph(tree)
    if (expectedHash && graph.pointerSha256 !== expectedHash) throw new CanonError('snapshot-pointer-mismatch')
    const previous = await currentSnapshot(root).catch((error) => {
      if (error.code === 'ENOENT' && error.syscall === 'readlink') return null
      throw error
    })
    if (previous) {
      // Metadata (and entry types) before any file in it is opened.
      if (shared) await verifyMetadataTree(previous, gid, dirMode, fileMode)
      assertMonotonic(await verifySnapshot(previous), graph)
    }
    const name = `${graph.publication}-${graph.statusRevision}-${graph.pointerSha256.slice(0, 16)}`
    const destination = join(snapshots, name)
    if (await lstat(destination).catch((error) => {
      if (error.code === 'ENOENT') return null
      throw error
    })) {
      // An existing destination is verified, never silently repaired: a
      // snapshot the SSH user cannot read must not become current again.
      if (shared) await verifyMetadataTree(destination, gid, dirMode, fileMode)
      if ((await verifySnapshot(destination)).pointerSha256 !== graph.pointerSha256) {
        throw new CanonError('snapshot-name-conflict')
      }
      await syncDir(snapshots)
    } else {
      staging = await mkdtemp(join(snapshots, '.staging-'))
      if (shared) await chown(staging, (await lstat(staging)).uid, gid)
      const madeDirs = new Set()
      for (const file of graph.files) {
        const to = join(staging, file.path)
        await durableDirectory(dirname(to), dirMode)
        if (shared) {
          // durableDirectory only chmods what it created; set every
          // directory on the way down once, explicitly.
          let dir = staging
          for (const part of file.path.split('/').slice(0, -1)) {
            dir = join(dir, part)
            if (!madeDirs.has(dir)) { await setMetadata(dir, gid, dirMode); madeDirs.add(dir) }
          }
        }
        await copyFile(join(tree, file.path), to)
        if (shared) await setMetadata(to, gid, fileMode)
        else await chmod(to, fileMode)
        const fd = await open(to, 'r')
        try { await fd.sync() } finally { await fd.close() }
        await syncDir(dirname(to))
      }
      const recordPath = join(staging, 'record.json')
      await durableWrite(recordPath, encodeJson({ ...graph, promotedAt: new Date().toISOString() }))
      if (shared) await setMetadata(recordPath, gid, fileMode)
      else await chmod(recordPath, fileMode)
      const recordFd = await open(recordPath, 'r')
      try { await recordFd.sync() } finally { await recordFd.close() }
      await chmod(staging, dirMode)
      // Final metadata is in place; flush directories bottom-up, then prove
      // content and (in shared mode) every group and mode before the rename.
      for (const dir of [...madeDirs].sort((a, b) => b.length - a.length)) await syncDir(dir)
      await syncDir(staging)
      await verifySnapshot(staging)
      if (shared) await verifyMetadataTree(staging, gid, dirMode, fileMode)
      await rename(staging, destination)
      staging = null
      await syncDir(snapshots)
    }
    await symlink(`snapshots/${name}`, tmpLink)
    await rename(tmpLink, join(root, 'current'))
    await syncDir(root)
    return { publication: graph.publication, generationId: graph.generationId,
      statusRevision: graph.statusRevision, pointerSha256: graph.pointerSha256, files: graph.files.length }
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true })
    await rm(tmpLink, { force: true })
  }
}

export async function displayFetch(displayRoot, argv, limits = {}) {
  await mkdir(displayRoot, { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(join(displayRoot, '.tailnet-fetch-'))
  try {
    const { child, done } = startCommand(argv, { timeout: limits.timeout })
    try { await extractTar(child.stdout, staging, limits); await done }
    catch (error) { child.kill('SIGKILL'); await done.catch(() => {}); throw error }
    await verifySnapshot(staging)
    return await updateDisplay(new LocalStorage(staging), displayRoot)
  } finally { await rm(staging, { recursive: true, force: true }) }
}
