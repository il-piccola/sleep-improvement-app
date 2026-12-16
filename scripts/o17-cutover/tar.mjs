// The transfer format is a small ustar subset. Modes and ownership are
// assigned locally, and only validated regular files and directories enter staging.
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
function header(name, size, directory) {
  safeName(name)
  let prefix = ''
  if (name.length > 100) {
    const split = name.lastIndexOf('/', 155)
    if (split < 1 || name.length - split - 1 > 100) throw invalid()
    prefix = name.slice(0, split)
    name = name.slice(split + 1)
  }
  const block = Buffer.alloc(BLOCK)
  block.write(name)
  block.write(octal(directory ? 0o700 : 0o600, 8), 100)
  block.write(octal(0, 8), 108)
  block.write(octal(0, 8), 116)
  block.write(octal(size, 12), 124)
  block.write(octal(0, 12), 136)
  block.fill(32, 148, 156)
  block.write(directory ? '5' : '0', 156)
  block.write('ustar\0' + '00', 257)
  block.write(prefix, 345)
  const checksum = block.reduce((sum, byte) => sum + byte, 0)
  block.write(octal(checksum, 7) + ' ', 148)
  return block
}

export async function* writeTar(root, names = null, prefix = '') {
  for (const name of (names ?? await readdir(join(root, prefix))).slice().sort()) {
    const relative = safeName(prefix ? `${prefix}/${name}` : name)
    const path = join(root, relative)
    const info = await lstat(path)
    if (info.isDirectory()) {
      yield header(relative, 0, true)
      yield* writeTar(root, null, relative)
    } else if (info.isFile()) {
      yield header(relative, info.size, false)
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
  if (![0, 48, 53].includes(type)) throw invalid()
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
  return { name, size, directory }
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
  try {
    for (;;) {
      const block = await small(BLOCK)
      if (!block.some(Boolean)) {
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
      const { name, size, directory } = parseHeader(block)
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
