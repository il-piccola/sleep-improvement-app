import { durableWrite } from './durable.mjs'
// O-17 storage abstraction.
//
// A backend addresses files by canon-relative POSIX path and provides:
//   stat(path)            -> {id?, name, size, sha256Checksum?, ...} | null
//   read(path)            -> Buffer | null
//   readTo(path, dest)    -> copy/download to a local file
//   hash(path, meta)      -> SHA-256 hex (backend checksum if usable, else bytes)
//   create(path, buffer)  -> meta; must fail if the file already exists
//   createFile(path, file)-> meta; same, from a local file (large archives)
//   update(path, buffer)  -> meta; pointer/status only, by fixed ID on Drive
//
// Immutable semantics (verify-or-stop) live in putImmutable* below, shared by
// both backends. Nothing here deletes canon content. Errors are fixed codes
// plus safe paths/IDs: child stderr and raw CLI output never travel.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { CanonError, isHex64, isObject, parseJson, sha256, sha256File, validateCanonPath } from './util.mjs'

const exec = promisify(execFile)
const FOLDER_MIME = 'application/vnd.google-apps.folder'
export const DRIVE_FIELDS = 'id,name,mimeType,size,parents,trashed,sha256Checksum,md5Checksum'
// Files whose parent listing is re-read fresh after every create/update.
// Ordinary shard uploads instead update the cached listing with the verified
// created item (single publisher), so a publish is not O(files^2) listings.
const CRITICAL = /^canon\/withings\/(current|status)\.json$|^canon\/withings\/generations\/[^/]+\/manifest\.json$/

/** Verify a stored file against expected size/SHA-256; stop on any mismatch. */
export async function verifyStored(backend, path, expected) {
  const meta = await backend.stat(path)
  if (!meta) throw new CanonError('missing', path)
  const size = expected.bytes ?? expected.size
  // A missing backend size is a failure, never filled in from the local copy.
  if (size !== undefined && (meta.size === undefined || Number(meta.size) !== size)) {
    throw new CanonError('size-mismatch', path)
  }
  if (expected.sha256 && (await backend.hash(path, meta)) !== expected.sha256) {
    throw new CanonError('sha256-mismatch', path)
  }
  return meta
}

async function putImmutableCommon(backend, path, expected, create, { deferHash = false } = {}) {
  validateCanonPath(path)
  const existing = await backend.stat(path)
  if (existing) {
    await verifyStored(backend, path, deferHash ? { bytes: expected.bytes } : expected)
    return { meta: existing, created: false, ...expected }
  }
  const meta = await create()
  if (!meta || meta.size === undefined || Number(meta.size) !== expected.bytes) {
    throw new CanonError('size-mismatch', path)
  }
  // New uploads are verified too: backend SHA-256 checksum when it is a
  // usable hex digest, otherwise the bytes are read back and hashed
  // (backend.hash). deferHash is only for callers that read back themselves
  // before publishing anything that depends on the file (legacy backup).
  if (!deferHash && (await backend.hash(path, meta)) !== expected.sha256) {
    throw new CanonError('sha256-mismatch', path)
  }
  return { meta, created: true, ...expected }
}

export const putImmutable = (backend, path, buffer, opts) =>
  putImmutableCommon(backend, path, { bytes: buffer.length, sha256: sha256(buffer) },
    () => backend.create(path, buffer), opts)

export async function putImmutableFile(backend, path, file, opts) {
  const { size } = await lstat(file)
  return putImmutableCommon(backend, path, { bytes: size, sha256: await sha256File(file) },
    () => backend.createFile(path, file), opts)
}

// ---------------------------------------------------------------- local ----
export class LocalStorage {
  constructor(root) { this.root = resolve(root) }
  #path(path) { return join(this.root, ...validateCanonPath(path).split('/')) }
  async stat(path) {
    try {
      const s = await lstat(this.#path(path))
      if (!s.isFile()) throw new CanonError('not-a-file', path)
      return { name: path.split('/').at(-1), size: s.size }
    } catch (e) { if (e.code === 'ENOENT') return null; throw e }
  }
  async read(path) { return (await this.stat(path)) ? readFile(this.#path(path)) : null }
  async readTo(path, dest) { await mkdir(dirname(dest), { recursive: true }); await copyFile(this.#path(path), dest) }
  async hash(path) { return sha256File(this.#path(path)) }
  async create(path, buffer) {
    await durableWrite(this.#path(path), buffer, { exclusive: true })
    return this.stat(path)
  }
  async createFile(path, file) {
    const p = this.#path(path); await mkdir(dirname(p), { recursive: true })
    await copyFile(file, p, constants.COPYFILE_EXCL)
    return this.stat(path)
  }
  async update(path, buffer) {
    await durableWrite(this.#path(path), buffer)
    return this.stat(path)
  }
}

// ---------------------------------------------------------------- Drive ----
/** Exact-name child selection: same-name duplicates under one parent stop us. */
export function selectUniqueChild(children, name) {
  const matches = children.filter((c) => c.name === name)
  if (matches.length > 1) throw new CanonError('duplicate-name', name)
  return matches[0] ?? null
}

/**
 * CLI output must be one JSON object; surrounding non-JSON lines are
 * tolerated, but empty, non-object or unparseable output is a fixed-code
 * failure (the output itself is never quoted).
 */
export function parseCliJson(out) {
  if (isObject(out)) return out
  const text = typeof out === 'string' ? out.trim() : ''
  if (!text) throw new CanonError('drive-cli-malformed-output')
  let value
  try { value = parseJson(text, 'drive-cli-malformed-output') } catch {
    const start = text.indexOf('{'); const end = text.lastIndexOf('}')
    if (start < 0 || end <= start) throw new CanonError('drive-cli-malformed-output')
    value = parseJson(text.slice(start, end + 1), 'drive-cli-malformed-output')
  }
  if (!isObject(value)) throw new CanonError('drive-cli-malformed-output')
  return value
}

const normalize = (m) => m && ({ ...m, size: m.size === undefined ? undefined : Number(m.size) })
const isDriveItem = (m) => isObject(m) && typeof m.id === 'string' && m.id &&
  typeof m.name === 'string' && m.name &&
  (m.size === undefined || (Number.isFinite(Number(m.size)) && Number(m.size) >= 0))
const insideHome = (p) => {
  const rel = relative(homedir(), resolve(p))
  return rel && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Google Drive via /opt/hatch/bin/hatch_gws_cli. NOT exercised in Phase 0
 * tests except through an injected fake runner.
 *
 * Identity rules from the design: the root is a supplied folder ID, or an
 * exact name under a supplied parent (default Drive root); pointer/status may
 * be pinned by fixed file ID; everything else is resolved parent-by-parent,
 * and same-name duplicates under one parent are an error, never a choice.
 * A fixed ID is not trusted on its own: its metadata (name, parent, type,
 * not trashed) must match the canon path, and the canonical parent must
 * contain exactly one same-name item, with that ID.
 *
 * Folder IDs and child listings are cached for the run. This is sound only
 * under the operational rule of a single publisher (canon.mjs also takes a
 * local exclusive lock; there is no Drive-wide lock). Creates update the
 * cached listing with the verified item; pointer/status/generation-manifest
 * creates and updates re-list the parent fresh. Transfers stay serial:
 * bounded concurrency would race the listing caches for little Phase 0/1 gain.
 */
export class DriveCliStorage {
  constructor({
    rootId = null, rootName = 'Sleep Compass', parentId = 'root', fixedIds = {},
    workDir = join(homedir(), '.cache', 'sleep-compass-o17'),
    cliPath = '/opt/hatch/bin/hatch_gws_cli', runCli = null, createRoot = true,
    cliTimeoutMs = 120_000, transferTimeoutMs = 1_800_000, maxListPages = 200,
  } = {}) {
    if (!insideHome(workDir)) throw new CanonError('work-dir-outside-home')
    for (const [k, v] of Object.entries({ cliTimeoutMs, transferTimeoutMs, maxListPages })) {
      if (!Number.isInteger(v) || v <= 0) throw new CanonError('invalid-field', k)
    }
    Object.assign(this, {
      rootId, rootName, parentId, fixedIds, workDir, cliPath, runCli, createRoot,
      cliTimeoutMs, transferTimeoutMs, maxListPages,
    })
    this.folderCache = new Map()   // canon folder path -> folder ID
    this.childrenCache = new Map() // folder ID -> [meta]
  }

  async #cli(args, { transfer = false } = {}) {
    try {
      if (this.runCli) return await this.runCli(args)
      const { stdout } = await exec(this.cliPath, args, {
        maxBuffer: 32 * 1024 * 1024,
        timeout: transfer ? this.transferTimeoutMs : this.cliTimeoutMs,
      })
      return stdout
    } catch (e) {
      if (e instanceof CanonError) throw e
      // Fixed codes only: child stderr may quote paths, IDs or input.
      if (e?.killed) throw new CanonError('drive-cli-timeout')
      throw new CanonError('drive-cli-failed', Number.isInteger(e?.code) ? `exit ${e.code}` : '')
    }
  }
  async #json(args, opts) { return parseCliJson(await this.#cli(args, opts)) }

  async listChildren(parentId, { fresh = false } = {}) {
    if (!fresh && this.childrenCache.has(parentId)) return this.childrenCache.get(parentId)
    if (!/^[A-Za-z0-9_-]+$/.test(parentId)) throw new CanonError('invalid-drive-id')
    const files = []; const seenTokens = new Set(); let pageToken
    for (let page = 0; ; page++) {
      if (page >= this.maxListPages) throw new CanonError('drive-list-page-limit')
      const params = {
        q: `'${parentId}' in parents and trashed = false`,
        fields: `nextPageToken,files(${DRIVE_FIELDS})`, pageSize: 1000,
        ...(pageToken ? { pageToken } : {}),
      }
      const result = await this.#json(['drive', 'files', 'list', '--params', JSON.stringify(params)])
      if (!Array.isArray(result.files) || !result.files.every(isDriveItem)) {
        throw new CanonError('drive-cli-malformed-output', 'files list')
      }
      files.push(...result.files.map(normalize))
      pageToken = result.nextPageToken
      if (pageToken === undefined || pageToken === null || pageToken === '') break
      if (typeof pageToken !== 'string' || seenTokens.has(pageToken)) {
        throw new CanonError('drive-list-page-loop')
      }
      seenTokens.add(pageToken)
    }
    this.childrenCache.set(parentId, files)
    return files
  }

  /** Fold a verified created item into the cached listing; duplicates stop us. */
  #cacheChild(parentId, meta) {
    const children = this.childrenCache.get(parentId)
    if (!children) return meta
    const kept = children.filter((c) => c.id !== meta.id)
    if (kept.some((c) => c.name === meta.name)) throw new CanonError('duplicate-name', meta.name)
    kept.push(meta)
    this.childrenCache.set(parentId, kept)
    return meta
  }

  /** Fresh parent listing must hold exactly one same-name item (the given ID). */
  async #confirmUnique(parentId, name, id = null) {
    const found = selectUniqueChild(await this.listChildren(parentId, { fresh: true }), name)
    if (!found || (id && found.id !== id)) throw new CanonError('drive-upload-unconfirmed', name)
    return found
  }

  async #createFolder(parentId, name) {
    const made = normalize(await this.#json(['drive', 'files', 'create',
      '--params', JSON.stringify({ ignoreDefaultVisibility: true }),
      '--json', JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] })]))
    let folder
    if (typeof made.id === 'string' && made.id) {
      if ((made.name !== undefined && made.name !== name) ||
          (made.mimeType !== undefined && made.mimeType !== FOLDER_MIME)) {
        throw new CanonError('drive-create-mismatch', name)
      }
      folder = this.#cacheChild(parentId, { ...made, name, mimeType: FOLDER_MIME })
    } else {
      // Valid object without an ID: one explicit fresh re-list, never a guess.
      folder = await this.#confirmUnique(parentId, name)
      if (folder.mimeType !== FOLDER_MIME) throw new CanonError('not-a-folder', name)
    }
    this.childrenCache.set(folder.id, [])
    return folder.id
  }

  async #root() {
    if (this.rootId) return this.rootId
    const found = selectUniqueChild(await this.listChildren(this.parentId), this.rootName)
    if (found) {
      if (found.mimeType !== FOLDER_MIME) throw new CanonError('drive-root-not-a-folder')
      return (this.rootId = found.id)
    }
    if (!this.createRoot) throw new CanonError('drive-root-missing')
    return (this.rootId = await this.#createFolder(this.parentId, this.rootName))
  }

  /** Resolve folder segments; null when missing and create is false. */
  async #folder(segments, create) {
    let id = await this.#root(); let path = ''
    for (const segment of segments) {
      path = path ? `${path}/${segment}` : segment
      if (this.folderCache.has(path)) { id = this.folderCache.get(path); continue }
      const found = selectUniqueChild(await this.listChildren(id), segment)
      if (found && found.mimeType !== FOLDER_MIME) throw new CanonError('not-a-folder', path)
      if (!found && !create) return null
      id = found ? found.id : await this.#createFolder(id, segment)
      this.folderCache.set(path, id)
    }
    return id
  }

  async #locate(path, createParent = false) {
    const segments = validateCanonPath(path).split('/')
    const name = segments.at(-1)
    const parentId = await this.#folder(segments.slice(0, -1), createParent)
    if (!parentId) return { parentId: null, name, meta: null }
    return { parentId, name, meta: selectUniqueChild(await this.listChildren(parentId), name) }
  }

  async #metadata(fileId) {
    const meta = normalize(await this.#json(['drive', 'files', 'get', '--params',
      JSON.stringify({ fileId, fields: DRIVE_FIELDS })]))
    if (!isDriveItem(meta) || meta.id !== fileId) {
      throw new CanonError('drive-cli-malformed-output', 'files get')
    }
    return meta
  }

  async stat(path) {
    const fixedId = this.fixedIds[path]
    if (!fixedId) {
      const { meta } = await this.#locate(path)
      if (meta?.mimeType === FOLDER_MIME) throw new CanonError('not-a-file', path)
      return meta
    }
    // Pinned pointer/status: metadata and canonical parent must both agree.
    const meta = await this.#metadata(fixedId)
    const segments = validateCanonPath(path).split('/')
    const name = segments.at(-1)
    const parentId = await this.#folder(segments.slice(0, -1), false)
    if (!parentId) throw new CanonError('fixed-id-parent-missing', path)
    if (meta.name !== name || typeof meta.mimeType !== 'string' ||
        meta.mimeType === FOLDER_MIME || meta.trashed === true ||
        !Array.isArray(meta.parents) || !meta.parents.includes(parentId)) {
      throw new CanonError('fixed-id-mismatch', path)
    }
    const listed = selectUniqueChild(await this.listChildren(parentId, { fresh: true }), name)
    if (!listed || listed.id !== fixedId) throw new CanonError('fixed-id-mismatch', path)
    return meta
  }

  async #temp(suffix = '') {
    await mkdir(this.workDir, { recursive: true, mode: 0o700 })
    return join(this.workDir, `${randomUUID()}${suffix}`)
  }
  async #download(fileId, dest) {
    await mkdir(dirname(dest), { recursive: true })
    await this.#cli(['drive', 'files', 'get', '--params',
      JSON.stringify({ fileId, alt: 'media' }), '--output', dest], { transfer: true })
  }
  async readTo(path, dest) {
    const meta = await this.stat(path)
    if (!meta?.id) throw new CanonError('missing', path)
    await this.#download(meta.id, dest)
  }
  async read(path) {
    const meta = await this.stat(path)
    if (!meta?.id) return null
    const tmp = await this.#temp()
    try { await this.#download(meta.id, tmp); return await readFile(tmp) }
    finally { await rm(tmp, { force: true }) }
  }
  async hash(path, meta = null) {
    const m = meta ?? await this.stat(path)
    const checksum = String(m?.sha256Checksum ?? '').toLowerCase()
    if (isHex64(checksum)) return checksum
    const tmp = await this.#temp()
    try { await this.readTo(path, tmp); return await sha256File(tmp) }
    finally { await rm(tmp, { force: true }) }
  }

  /** Uploads must be absolute paths inside home; stage a copy when needed. */
  async #stageFile(file) {
    const abs = resolve(file)
    if (insideHome(abs)) return { path: abs, cleanup: false }
    const tmp = await this.#temp()
    await copyFile(abs, tmp)
    return { path: tmp, cleanup: true }
  }

  async createFile(path, file) {
    const { parentId, name, meta } = await this.#locate(path, true)
    if (meta) throw new CanonError('already-exists', path)
    const staged = await this.#stageFile(file)
    try {
      // Octet-stream for every canon file: the connector reformats JSON
      // media downloads (and injects retrieved_at), which would break
      // byte-exact read-back. Verified against real Drive 2026-12-16.
      const made = normalize(await this.#json(['drive', 'files', 'create',
        '--params', JSON.stringify({ ignoreDefaultVisibility: true }),
        '--json', JSON.stringify({ name, mimeType: 'application/octet-stream', parents: [parentId] }),
        '--upload', staged.path, '--upload-content-type', 'application/octet-stream'],
        { transfer: true }))
      if (typeof made.id !== 'string' || !made.id) {
        return await this.#confirmUnique(parentId, name) // valid object, no ID
      }
      if (CRITICAL.test(path)) return await this.#confirmUnique(parentId, name, made.id)
      // Size/checksum come from Drive, never from the local file. One
      // metadata get only when the upload response lacks a usable pair.
      let item = made
      if (item.size === undefined || !isHex64(String(item.sha256Checksum ?? '').toLowerCase())) {
        item = await this.#metadata(made.id)
      }
      if ((item.name !== undefined && item.name !== name) || item.trashed === true ||
          item.mimeType === FOLDER_MIME ||
          (item.parents !== undefined &&
            (!Array.isArray(item.parents) || !item.parents.includes(parentId)))) {
        throw new CanonError('drive-create-mismatch', path)
      }
      return this.#cacheChild(parentId, { ...item, name })
    } finally { if (staged.cleanup) await rm(staged.path, { force: true }) }
  }
  async create(path, buffer) {
    const tmp = await this.#temp()
    try { await writeFile(tmp, buffer, { flag: 'wx', mode: 0o600 }); return await this.createFile(path, tmp) }
    finally { await rm(tmp, { force: true }) }
  }

  async update(path, buffer) {
    const existing = await this.stat(path) // validates a fixed ID when pinned
    if (!existing?.id) return this.create(path, buffer)
    const { parentId, name } = await this.#locate(path)
    const tmp = await this.#temp()
    try {
      await writeFile(tmp, buffer, { flag: 'wx', mode: 0o600 })
      const made = await this.#json(['drive', 'files', 'update', '--params',
        JSON.stringify({ fileId: existing.id }), '--upload', tmp, '--upload-content-type', 'application/octet-stream'], { transfer: true })
      if (made.id !== undefined && made.id !== existing.id) {
        throw new CanonError('drive-create-mismatch', path)
      }
    } finally { await rm(tmp, { force: true }) }
    // Pointer/status only: fresh listing confirms uniqueness and new metadata.
    return this.#confirmUnique(parentId, name, existing.id)
  }
}
