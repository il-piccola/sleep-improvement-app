// The transfer format is a small ustar subset, plus one narrowly defined
// pax path record for validated names ustar cannot split (a single path
// component over 100 characters, e.g. a 105-character generation ID).
// Modes and ownership are assigned locally, and only validated regular
// files and directories enter staging.
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CanonError } from '../o17-canon/util.mjs'

const BLOCK = 512
const zero = Buffer.alloc(BLOCK)
const invalid = () => new CanonError('invalid-ustar')
const safeName = (name) => {
  if (typeof name !== 'string' || name.length > 256 ||
      !name.split('/').every((part) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part))) throw invalid()
  return name
}
const padded = (size) => (BLOCK - size % BLOCK) % BLOCK
const octal = (number, width) => {
  const value = number.toString(8)
  if (value.length >= width) throw invalid()
  return value.padStart(width - 1, '0') + '\0'
}
// The one splitter behind both encoding and the extractor's
// representability check: the rightmost slash at or before 155 gives the
// shortest eligible suffix, so null means no ustar split exists.
function ustarSplit(name) {
  if (name.length <= 100) return { base: name, prefix: '' }
  const split = name.lastIndexOf('/', 155)
  if (split < 1 || name.length - split - 1 > 100) return null
  return { base: name.slice(split + 1), prefix: name.slice(0, split) }
}
const PAX_HEADER = 'pax-header'
const PAX_PATH = 'pax-path'
// "<len> path=<name>\n" with len counting the whole record; a 256-character
// name makes the longest record 266 bytes.
function paxRecord(name) {
  let length = name.length + 8
  while (String(length).length + name.length + 7 !== length) {
    length = String(length).length + name.length + 7
  }
  return Buffer.from(`${length} path=${name}\n`, 'latin1')
}
function rawHeader(base, prefix, size, type, mode) {
  const block = Buffer.alloc(BLOCK)
  block.write(base)
  block.write(octal(mode, 8), 100)
  block.write(octal(0, 8), 108)
  block.write(octal(0, 8), 116)
  block.write(octal(size, 12), 124)
  block.write(octal(0, 12), 136)
  block.fill(32, 148, 156)
  block.write(type, 156)
  block.write('ustar\0' + '00', 257)
  block.write(prefix, 345)
  const checksum = block.reduce((sum, byte) => sum + byte, 0)
  block.write(octal(checksum, 7) + ' ', 148)
  return block
}
// Header blocks for one entry: plain ustar when it can hold the name,
// otherwise one pax 'x' header carrying exactly the path record, then the
// entry under a fixed placeholder name.
function* header(name, size, directory) {
  safeName(name)
  const mode = directory ? 0o700 : 0o600
  const type = directory ? '5' : '0'
  const split = ustarSplit(name)
  if (split) {
    yield rawHeader(split.base, split.prefix, size, type, mode)
    return
  }
  const record = paxRecord(name)
  yield rawHeader(PAX_HEADER, '', record.length, 'x', 0o600)
  yield record
  if (padded(record.length)) yield zero.subarray(0, padded(record.length))
  yield rawHeader(PAX_PATH, '', size, type, mode)
}
export async function* writeTar(root, names = null, prefix = '') {
  for (const name of (names ?? await readdir(join(root, prefix))).slice().sort()) {
    const relative = safeName(prefix ? `${prefix}/${name}` : name)
    const path = join(root, relative)
    const info = await lstat(path)
    if (info.isDirectory()) {
      yield* header(relative, 0, true)
      yield* writeTar(root, null, relative)
    } else if (info.isFile()) {
      yield* header(relative, info.size, false)
      let length = 0
      for await (const chunk of createReadStream(path)) {
        length += chunk.length
        if (length > info.size) throw invalid()
        yield chunk
      }
      if (length !== info.size) throw invalid()
      if (padded(length)) yield zero.subarray(0, padded(length))
    } else throw invalid()
  }
}

export async function* archiveTar(root, names) {
  yield* writeTar(root, names)
  yield zero
  yield zero
}

function field(bytes) {
  const nul = bytes.indexOf(0)
  if (nul >= 0 && bytes.subarray(nul).some(Boolean)) throw invalid()
  return bytes.subarray(0, nul < 0 ? bytes.length : nul).toString('latin1')
}

function number(bytes) {
  const value = bytes.toString('latin1')
  if (!/^ *[0-7]+[\0 ]*$/.test(value)) throw invalid()
  return Number.parseInt(value, 8)
}

function parseHeader(block) {
  if (block.subarray(257, 265).toString('latin1') !== 'ustar\0' + '00' ||
      block.subarray(157, 257).some(Boolean) || block.subarray(265, 345).some(Boolean) ||
      block.subarray(500).some(Boolean)) throw invalid()
  const checksum = block.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0)
  if (checksum !== number(block.subarray(148, 156))) throw invalid()
  const type = block[156]
  // Regular file, directory, or the one pax extended header. Global pax,
  // GNU longname/longlink, links and special entries never enter.
  if (![0, 48, 53, 120].includes(type)) throw invalid()
  const directory = type === 53
  const base = field(block.subarray(0, 100))
  const prefix = field(block.subarray(345, 500))
  const name = safeName((prefix ? `${prefix}/${base}` : base).replace(directory ? /\/$/ : /$^/, ''))
  const size = number(block.subarray(124, 136))
  // Only the subset our writer emits: fixed modes, no owner, no mtime.
  if (number(block.subarray(100, 108)) !== (directory ? 0o700 : 0o600) ||
      number(block.subarray(108, 116)) !== 0 || number(block.subarray(116, 124)) !== 0 ||
      number(block.subarray(136, 148)) !== 0) throw invalid()
  if (directory && size !== 0) throw invalid()
  return { name, size, directory, pax: type === 120, base, prefix }
}

export async function extractTar(stream, root, { maxBytes = 8 * 1024 ** 3,
  maxFiles = 100000, allowed = null } = {}) {
  const source = stream[Symbol.asyncIterator]()
  let chunk = Buffer.alloc(0), received = 0
  const next = async () => {
    const result = await source.next()
    if (result.done) return false
    chunk = Buffer.from(result.value)
    received += chunk.length
    if (received > maxBytes) throw new CanonError('archive-size-limit')
    return true
  }
  const take = async function* (size) {
    while (size) {
      if (!chunk.length && !await next()) throw invalid()
      const count = Math.min(size, chunk.length)
      yield chunk.subarray(0, count)
      chunk = chunk.subarray(count)
      size -= count
    }
  }
  const small = async (size) => {
    const pieces = []
    for await (const bytes of take(size)) pieces.push(bytes)
    return Buffer.concat(pieces)
  }
  const seen = new Set()
  let pendingPath = null
  try {
    for (;;) {
      const block = await small(BLOCK)
      if (!block.some(Boolean)) {
        if (pendingPath) throw invalid() // dangling pax header
        if ((await small(BLOCK)).some(Boolean)) throw invalid()
        let trailing = 0
        do {
          if (chunk.some(Boolean)) throw invalid()
          trailing += chunk.length
          chunk = Buffer.alloc(0)
        } while (await next())
        if (trailing % BLOCK) throw invalid()
        break
      }
      const entry = parseHeader(block)
      if (entry.pax) {
        // Exactly one canonical path record, only for a name ustar cannot
        // hold, never in an exact-allowed archive (credentials stay plain
        // ustar), and never twice in a row. Raw fields are compared, so a
        // trailing-slash or prefix alias cannot pass as the fixed name.
        if (pendingPath || allowed || entry.base !== PAX_HEADER || entry.prefix ||
            entry.size > 266) throw invalid()
        const body = await small(entry.size)
        if ((await small(padded(entry.size))).some(Boolean)) throw invalid()
        const match = /^([0-9]+) path=([^\n]+)\n$/.exec(body.toString('latin1'))
        if (!match || Number(match[1]) !== entry.size) throw invalid()
        pendingPath = safeName(match[2])
        if (ustarSplit(pendingPath) || !paxRecord(pendingPath).equals(body)) throw invalid()
        continue
      }
      const { size, directory } = entry
      let { name } = entry
      if (pendingPath) {
        if (entry.base !== PAX_PATH || entry.prefix) throw invalid()
        name = pendingPath
        pendingPath = null
      }
      if (seen.has(name) || (allowed && (directory || !allowed.includes(name)))) throw invalid()
      if (seen.size >= maxFiles || size > maxBytes) throw new CanonError('archive-limit')
      seen.add(name)
      const path = join(root, name)
      if (directory) await mkdir(path, { recursive: true, mode: 0o700 })
      else {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        const file = await open(path, 'wx', 0o600)
        try {
          for await (const bytes of take(size)) await file.writeFile(bytes)
          await file.sync()
        } finally { await file.close() }
      }
      if ((await small(padded(size))).some(Boolean)) throw invalid()
    }
  } finally { await source.return?.() }
  if (allowed && allowed.some((name) => !seen.has(name))) throw invalid()
  return seen
}
