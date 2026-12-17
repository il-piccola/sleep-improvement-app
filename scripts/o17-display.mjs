#!/usr/bin/env node
// O-17 display updater CLI. See scripts/o17-display/README.md.
// One JSON object of counts/IDs/hashes/times; errors are a fixed code.
import { CanonError, safeErrorCode } from './o17-canon/util.mjs'
import { updateDisplayFromSnapshot } from './o17-display/updater.mjs'

const VALUES = ['snapshot-dir', 'display-dir', 'keep', 'reserve-bytes', 'max-passes']

async function main(argv) {
  const [command, ...rest] = argv
  if (command !== 'update') throw new CanonError('usage', 'update')
  const opts = {}
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i].startsWith('--') ? rest[i].slice(2) : ''
    if (!VALUES.includes(key) || rest[i + 1] === undefined) throw new CanonError('usage', rest[i])
    opts[key] = rest[++i]
  }
  const integer = (key) => {
    if (opts[key] === undefined) return undefined
    if (!/^\d+$/.test(opts[key])) throw new CanonError('usage', `--${key} must be an integer`)
    return Number(opts[key])
  }
  return updateDisplayFromSnapshot({
    snapshotRoot: opts['snapshot-dir'] ?? process.env.SLEEP_COMPASS_DISPLAY_SNAPSHOT_DIR,
    displayRoot: opts['display-dir'] ?? process.env.SLEEP_COMPASS_DISPLAY_DIR,
    keep: integer('keep'), reserveBytes: integer('reserve-bytes'), maxPasses: integer('max-passes'),
  })
}

main(process.argv.slice(2)).then(
  (summary) => console.log(JSON.stringify({ command: 'display-update', ...summary }, null, 2)),
  (e) => {
    console.error(JSON.stringify({ error: safeErrorCode(e) }))
    process.exitCode = 1
  },
)
