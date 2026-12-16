#!/usr/bin/env node
// O-17 canon CLI. See scripts/o17-canon/README.md.
// Output is one JSON object of counts/sizes/IDs/hashes/times; never bodies.
// Errors are a fixed code plus a CanonError's safe detail (path/ID/hash/
// label) only — never a raw exception message, input or child stderr.
import { basename } from 'node:path'
import { POINTER, STATUS, backupLegacy, publish, restore, updateDisplay } from './o17-canon/canon.mjs'
import { DriveCliStorage, LocalStorage } from './o17-canon/storage.mjs'
import { CanonError, safeErrorCode } from './o17-canon/util.mjs'

function parseArgs(argv) {
  const [command, ...rest] = argv
  const opts = {}
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (!/^--[a-z][a-z0-9-]*$/.test(a)) throw new CanonError('usage', 'unexpected argument')
    const key = a.slice(2)
    if (['force', 'include-raw', 'no-raw', 'isolated-tree'].includes(key)) opts[key] = true
    else if (rest[i + 1] !== undefined) opts[key] = rest[++i]
    else throw new CanonError('usage', `--${key} needs a value`)
  }
  return { command, opts }
}
const need = (opts, key) => {
  if (!opts[key]) throw new CanonError('usage', `--${key} is required`)
  return opts[key]
}
function integer(opts, key) {
  if (opts[key] === undefined) return undefined
  if (!/^\d+$/.test(opts[key])) throw new CanonError('usage', `--${key} must be an integer`)
  return Number(opts[key])
}
/** --expected-publication / --expected-generation / --expected-manifest-sha256 */
function expected(opts) {
  const pin = {
    ...(opts['expected-publication'] !== undefined
      ? { publication: integer(opts, 'expected-publication') } : {}),
    ...(opts['expected-generation'] ? { generationId: opts['expected-generation'] } : {}),
    ...(opts['expected-manifest-sha256']
      ? { manifestSha256: opts['expected-manifest-sha256'] } : {}),
  }
  return Object.keys(pin).length ? pin : null
}

function backend(opts, { writable }) {
  const kind = opts.backend ?? 'local'
  if (kind === 'local') return new LocalStorage(need(opts, 'root'))
  if (kind !== 'drive') throw new CanonError('usage', '--backend local|drive')
  const fixedIds = {}
  if (opts['drive-pointer-id']) fixedIds[POINTER] = opts['drive-pointer-id']
  if (opts['drive-status-id']) fixedIds[STATUS] = opts['drive-status-id']
  return new DriveCliStorage({
    rootId: opts['drive-root-id'] ?? null,
    rootName: opts['drive-root-name'] ?? 'Sleep Compass',
    parentId: opts['drive-parent-id'] ?? 'root',
    fixedIds, createRoot: writable,
    ...(opts['work-dir'] ? { workDir: opts['work-dir'] } : {}),
    ...(opts['drive-cli'] ? { cliPath: opts['drive-cli'] } : {}),
    ...(opts['drive-timeout-ms'] ? { cliTimeoutMs: integer(opts, 'drive-timeout-ms') } : {}),
    ...(opts['drive-transfer-timeout-ms']
      ? { transferTimeoutMs: integer(opts, 'drive-transfer-timeout-ms') } : {}),
  })
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2))
  switch (command) {
    case 'publish':
      if (opts.backend === 'drive' || !opts['isolated-tree']) {
        // The publisher's tree moves only under the collector lock and a
        // durable plan; this CLI is for isolated trees, said out loud.
        throw new CanonError('use-collector-publish')
      }
      return publish(backend(opts, { writable: true }), need(opts, 'source'),
        { lockDir: opts['lock-dir'] ?? opts['work-dir'] })
    case 'restore':
      return restore(backend(opts, { writable: false }), need(opts, 'dest'),
        { includeRaw: !opts['no-raw'], expected: expected(opts) })
    case 'update-display':
      return updateDisplay(backend(opts, { writable: false }), need(opts, 'display'),
        { includeRaw: Boolean(opts['include-raw']), force: Boolean(opts.force),
          expected: expected(opts) })
    case 'backup-legacy': {
      const file = need(opts, 'file')
      return backupLegacy(backend(opts, { writable: true }), file,
        opts.name ?? basename(file), { workDir: opts['work-dir'] })
    }
    default:
      throw new CanonError('usage', 'publish|restore|update-display|backup-legacy')
  }
}

main().then(
  (summary) => console.log(JSON.stringify(summary, null, 2)),
  (e) => {
    console.error(JSON.stringify({
      error: safeErrorCode(e),
      ...(e instanceof CanonError && e.detail ? { detail: e.detail } : {}),
    }))
    process.exitCode = 1
  },
)
