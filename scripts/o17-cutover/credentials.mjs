import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, rmdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { CanonError, isHex64, isObject, sha256, sha256File } from '../o17-canon/util.mjs'
import { syncDir } from '../o17-canon/durable.mjs'
import { archiveTar, extractTar } from './tar.mjs'
import { startCommand } from './process.mjs'

const files = ['config.env', 'tokens.json']
const limits = { maxBytes: 1024 ** 2, maxFiles: files.length }

async function checkSource(root) {
  if (!(await lstat(root)).isDirectory() ||
      JSON.stringify((await readdir(root)).sort()) !== JSON.stringify(files)) {
    throw new CanonError('credential-file-set')
  }
  for (const name of files) {
    const info = await lstat(join(root, name))
    if (!info.isFile() || info.size > limits.maxBytes / 4) throw new CanonError('invalid-credential-file')
  }
}

export async function credentialsEncrypt({ source, output, recipient, recipientFile, age = 'age' }) {
  if (Boolean(recipient) === Boolean(recipientFile)) throw new CanonError('recipient-required')
  await checkSource(source)
  const fd = await open(output, 'wx', 0o600)
  let complete = false
  try {
    const { child, done } = startCommand([age, '--encrypt', ...(recipient ?
      ['--recipient', recipient] : ['--recipients-file', resolve(recipientFile)])], { input: true, timeout: 60000 })
    try {
      await Promise.all([
        pipeline(Readable.from(archiveTar(source, files)), child.stdin),
        (async () => { for await (const chunk of child.stdout) await fd.writeFile(chunk) })(),
        done,
      ])
      await fd.sync()
      await syncDir(dirname(resolve(output)))
      complete = true
    } catch {
      child.kill('SIGKILL')
      await done.catch(() => {})
      throw new CanonError('credential-encrypt-failed')
    }
  } finally {
    await fd.close()
    if (!complete) await rm(output, { force: true })
  }
  return { sha256: await sha256File(output), bytes: (await lstat(output)).size }
}

export async function credentialsDecrypt({ input, dest, identity, expectedHash, age = 'age' }) {
  if (!isHex64(expectedHash)) throw new CanonError('ciphertext-sha256-required')
  if (await lstat(dest).catch((error) => {
    if (error.code === 'ENOENT') return null
    throw error
  })) throw new CanonError('destination-exists')
  const parent = dirname(resolve(dest))
  const staging = await mkdtemp(join(parent, '.credentials-'))
  let reserved = false
  try {
    // Hash a bounded in-memory ciphertext and feed those exact verified
    // bytes to age, even if the input path changes after verification.
    const ciphertext = []
    let size = 0
    for await (const chunk of createReadStream(input)) {
      size += chunk.length
      if (size > limits.maxBytes * 2) throw new CanonError('archive-size-limit')
      ciphertext.push(chunk)
    }
    if (sha256(Buffer.concat(ciphertext)) !== expectedHash) throw new CanonError('ciphertext-hash-mismatch')
    const { child, done } = startCommand([age, '--decrypt', '--identity', resolve(identity)], { input: true, timeout: 60000 })
    try {
      await Promise.all([
        pipeline(Readable.from(ciphertext), child.stdin),
        extractTar(child.stdout, staging, { ...limits, allowed: files }),
        done,
      ])
      await checkSource(staging)
    } catch {
      child.kill('SIGKILL')
      await done.catch(() => {})
      throw new CanonError('credential-decrypt-failed')
    }
    await syncDir(staging)
    // Reserve the destination exclusively, then replace our own empty
    // reservation atomically. The caller controls the destination parent.
    try { await mkdir(dest, { mode: 0o700 }); reserved = true }
    catch (error) { if (error.code === 'EEXIST') throw new CanonError('destination-exists'); throw error }
    await rename(staging, dest)
    reserved = false
    await syncDir(parent)
    return { count: files.length, files: files.map((name) => ({ name, mode: '0600' })) }
  } finally {
    await rm(staging, { recursive: true, force: true })
    if (reserved) await rmdir(dest)
  }
}

/**
 * Format check after decryption, values never leaving this process: config
 * key names present and non-placeholder, tokens required keys and types,
 * and (when the collector current.json is named) whether the token account
 * is the collector's account. The account key itself is not reported.
 */
export async function credentialsCheck({ source, current = null }) {
  await checkSource(source)
  const env = await readFile(join(source, 'config.env'), 'utf8')
  const keys = {}
  for (const line of env.split(/\r?\n/)) {
    const match = /^\s*(WITHINGS_CLIENT_ID|WITHINGS_CLIENT_SECRET|WITHINGS_REDIRECT_URI)\s*=\s*(\S.*)$/.exec(line)
    if (match) keys[match[1]] = !match[2].trim().startsWith('REPLACE_')
  }
  let tokens
  try { tokens = JSON.parse(await readFile(join(source, 'tokens.json'), 'utf8')) }
  catch { throw new CanonError('invalid-credential-format') }
  const shape = isObject(tokens) && typeof tokens.userid === 'string' && Boolean(tokens.userid) &&
    typeof tokens.accessToken === 'string' && Boolean(tokens.accessToken) &&
    typeof tokens.refreshToken === 'string' && Boolean(tokens.refreshToken) &&
    typeof tokens.scope === 'string' && Number.isFinite(tokens.expiresAt) &&
    typeof tokens.savedAt === 'string'
  let accountMatches = null
  if (current && shape) {
    const state = JSON.parse(await readFile(current, 'utf8'))
    accountMatches = isObject(state) &&
      state.account === sha256(JSON.stringify(['withings', tokens.userid]))
  }
  const ok = Boolean(keys.WITHINGS_CLIENT_ID && keys.WITHINGS_CLIENT_SECRET && shape &&
    accountMatches !== false)
  return { ok, clientId: Boolean(keys.WITHINGS_CLIENT_ID),
    clientSecret: Boolean(keys.WITHINGS_CLIENT_SECRET),
    redirectUri: Boolean(keys.WITHINGS_REDIRECT_URI), tokensShape: Boolean(shape), accountMatches }
}
