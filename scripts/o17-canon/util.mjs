// O-17 canon foundation: shared, dependency-free helpers.
// Nothing here logs file contents; errors carry only fixed codes and safe
// details (canon paths, IDs, hashes, field labels) — never raw input,
// JSON parser messages (which quote the input) or child-process stderr.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { gzipSync, gunzipSync } from 'node:zlib'

export class CanonError extends Error {
  constructor(code, detail = '') {
    super(detail ? `${code}: ${detail}` : code)
    this.code = code
    this.detail = detail
  }
}

/** A code safe to persist/print for any error; messages never travel. */
export function safeErrorCode(e) {
  const code = e?.code
  return typeof code === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(code) ? code : 'error'
}

export const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

/** JSON.parse without leaking the parser's input-quoting message. */
export function parseJson(bytes, code = 'invalid-json', detail = '') {
  try { return JSON.parse(Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes)) }
  catch { throw new CanonError(code, detail) }
}
export function parseJsonObject(bytes, code = 'invalid-json', detail = '') {
  const value = parseJson(bytes, code, detail)
  if (!isObject(value)) throw new CanonError(code, detail)
  return value
}

export const sha256 = (data) => createHash('sha256').update(data).digest('hex')

export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path).on('data', (c) => hash.update(c))
      .on('error', reject).on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * The existing Withings semantic hash, exactly as server/withings/sync.ts
 * computes it: SHA-256(JSON.stringify(JSON.parse(file))). Key order is the
 * file's own; no canonicalisation beyond JSON.parse/stringify is applied.
 */
export const semanticHash = (bytes) => sha256(JSON.stringify(parseJson(bytes)))

// mtime 0 makes gzip bytes reproducible for identical input on Node's zlib.
export const gzipDeterministic = (bytes) => gzipSync(bytes, { mtime: 0, level: 9 })
export function gunzip(bytes) {
  try { return gunzipSync(bytes) } catch { throw new CanonError('invalid-gzip') }
}

export const encodeJson = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`)

export const isHex64 = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
export const isCount = (v) => Number.isInteger(v) && v >= 0
export const isTime = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v))

// One path segment / identifier: no separators, no dot-segments, no leading dot.
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/
export function assertSafeId(value, label) {
  if (typeof value !== 'string' || !SEGMENT.test(value) || value.includes('..')) {
    throw new CanonError('invalid-id', label)
  }
  return value
}

/** Validate a canon-relative POSIX path; rejects traversal and absolutes. */
export function validateCanonPath(path) {
  if (typeof path !== 'string' || !path || path.includes('\\') || path.includes('\0') ||
      path.startsWith('/')) {
    throw new CanonError('invalid-path')
  }
  for (const segment of path.split('/')) assertSafeId(segment, 'path segment')
  return path
}

export function requireString(value, label) {
  if (typeof value !== 'string' || !value) throw new CanonError('invalid-field', label)
  return value
}
