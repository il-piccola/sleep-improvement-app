#!/usr/bin/env node
// O-17 collector CLI. See scripts/o17-collector/README.md.
// Output is one JSON object of counts/sizes/IDs/hashes/times; never bodies.
// Errors are a fixed code plus a CanonError's safe detail only.
import {
  CanonError, collectorConfig, createOutboxEntry, retentionDryRun,
  runDisplayUpdate, runPublish, runSync, verifyCollector,
} from './o17-collector/collector.mjs'
import { safeErrorCode } from './o17-canon/util.mjs'

const FLAGS = ['dry-run', 'local-only', 'allow-empty-tree', 'force', 'include-raw']
const VALUES = [
  'repo-dir', 'data-dir', 'secrets-dir', 'outbox-dir', 'tree-dir', 'display-dir',
  'remote', 'collector', 'code-commit', 'outbox-max-bytes', 'python', 'rclone',
  'tree', 'min-age-days', 'now', 'from',
]

function parseArgs(argv) {
  const [command, ...rest] = argv
  const opts = {}
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (!/^--[a-z][a-z0-9-]*$/.test(a)) throw new CanonError('usage', 'unexpected argument')
    const key = a.slice(2)
    if (FLAGS.includes(key)) opts[key] = true
    else if (!VALUES.includes(key)) throw new CanonError('usage', `unknown --${key}`)
    else if (rest[i + 1] !== undefined) opts[key] = rest[++i]
    else throw new CanonError('usage', `--${key} needs a value`)
  }
  return { command, opts }
}
function integer(opts, key) {
  if (opts[key] === undefined) return undefined
  if (!/^\d+$/.test(opts[key])) throw new CanonError('usage', `--${key} must be an integer`)
  return Number(opts[key])
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2))
  const config = collectorConfig({
    repoDir: opts['repo-dir'], dataDir: opts['data-dir'], secretsDir: opts['secrets-dir'],
    outboxDir: opts['outbox-dir'], canonTreeDir: opts['tree-dir'],
    displayDir: opts['display-dir'], remote: opts.remote, collector: opts.collector,
    codeCommit: opts['code-commit'], outboxMaxBytes: integer(opts, 'outbox-max-bytes'),
    python: opts.python, rclone: opts.rclone,
    // Only an explicit initial-history date is passed through to the sync
    // script; drain/accept-empty stay hand-run decisions, not timer ones.
    syncArgs: opts.from ? ['--from', opts.from] : [],
  })
  switch (command) {
    case 'verify': return verifyCollector(config)
    case 'sync': return runSync(config)
    case 'capture': return { command: 'capture', ...(await createOutboxEntry(config)) }
    case 'publish':
      return runPublish(config, {
        dryRun: Boolean(opts['dry-run']), localOnly: Boolean(opts['local-only']),
        allowEmptyTree: Boolean(opts['allow-empty-tree']),
      })
    case 'display-update':
      return runDisplayUpdate(config, {
        tree: opts.tree ?? null, force: Boolean(opts.force),
        includeRaw: Boolean(opts['include-raw']),
      })
    case 'retention-dry-run': {
      const now = opts.now ? new Date(opts.now) : new Date()
      if (!Number.isFinite(now.getTime())) throw new CanonError('usage', '--now must be a time')
      return retentionDryRun(config, { now, minAgeDays: integer(opts, 'min-age-days') ?? 7 })
    }
    default:
      throw new CanonError('usage',
        'verify|sync|capture|publish|display-update|retention-dry-run')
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
