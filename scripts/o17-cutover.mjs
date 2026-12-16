#!/usr/bin/env node
import { collectorConfig, authorizationStatus, issueOneShot, promoteCollectorSnapshot,
  setPeriodic } from './o17-collector/collector.mjs'
import { CanonError, safeErrorCode } from './o17-canon/util.mjs'
import { credentialsCheck, credentialsDecrypt, credentialsEncrypt } from './o17-cutover/credentials.mjs'
import { displayFetch } from './o17-cutover/display.mjs'
import { observeCollection, observeDisplay, observeDrive, preflight, runtimeManifest,
  verifyRuntimeManifest } from './o17-cutover/runtime.mjs'

const values = new Set(('repo-dir data-dir secrets-dir outbox-dir tree-dir state-dir display-dir snapshot-dir ' +
  'remote rclone python cutover-id publication generation-id manifest-sha256 code-commit expected-commit ' +
  'source-command-json host ssh key known-hosts timeout-ms max-bytes source output recipient recipient-file ' +
  'age input dest identity ciphertext-sha256 git systemctl launchctl launchd-label launchd-domain clock ' +
  'min-free-bytes runtime-manifest lockfile artifact-root units plists env-file node current role ' +
  'expect-guard expect-authorization expect-outbox expect-secrets expect-units').split(' '))

async function main([command, ...args]) {
  const opts = {}
  while (args.length) {
    const key = args.shift()
    if (!key.startsWith('--') || key.slice(2) in opts) throw new CanonError('usage')
    if (key === '--skip-drive') opts['skip-drive'] = true
    else {
      if (!values.has(key.slice(2)) || !args.length || args[0].startsWith('--')) throw new CanonError('usage')
      opts[key.slice(2)] = args.shift()
    }
  }
  const need = (key) => {
    if (!opts[key]) throw new CanonError('required-option', key)
    return opts[key]
  }
  const number = (key, fallback) => {
    const value = Number(opts[key] ?? fallback)
    if (!Number.isSafeInteger(value) || value < 1) throw new CanonError('invalid-option', key)
    return value
  }
  const config = collectorConfig({
    repoDir: opts['repo-dir'], dataDir: opts['data-dir'], secretsDir: opts['secrets-dir'],
    outboxDir: opts['outbox-dir'], canonTreeDir: opts['tree-dir'], displayDir: opts['display-dir'],
    stateDir: opts['state-dir'], displaySnapshotDir: opts['snapshot-dir'],
    remote: opts.remote, rclone: opts.rclone, python: opts.python,
  })
  const age = opts.age ?? process.env.SLEEP_COMPASS_AGE ?? 'age'
  switch (command) {
    case 'issue-one-shot':
      return issueOneShot(config, { cutoverId: need('cutover-id'), publication: number('publication'),
        generationId: need('generation-id'), manifestSha256: need('manifest-sha256'), codeCommit: need('code-commit') })
    case 'set-periodic': return setPeriodic(config, need('cutover-id'))
    case 'authorization-status': return authorizationStatus(config)
    case 'promote-display-snapshot': return promoteCollectorSnapshot(config)
    case 'display-fetch': {
      const source = opts['source-command-json'] ?? process.env.SLEEP_COMPASS_DISPLAY_SOURCE_COMMAND_JSON
      let argv
      if (source) {
        try { argv = JSON.parse(source) } catch { throw new CanonError('invalid-source-command') }
      } else {
        const host = need('host')
        if (!/^[A-Za-z0-9][A-Za-z0-9.-]*(?:@[A-Za-z0-9][A-Za-z0-9.-]*)?$/.test(host)) {
          throw new CanonError('invalid-ssh-host')
        }
        argv = [opts.ssh ?? 'ssh', '-F', '/dev/null', '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
          '-oGlobalKnownHostsFile=/dev/null', '-oUpdateHostKeys=no', '-oIdentitiesOnly=yes',
          '-oIdentityAgent=none', '-oConnectTimeout=10', '-oClearAllForwardings=yes',
          '-oForwardAgent=no', '-oForwardX11=no', '-oPermitLocalCommand=no',
          '-oUserKnownHostsFile=' + need('known-hosts'), '-i', need('key'), host, 'display-snapshot']
      }
      return displayFetch(config.displayDir, argv, {
        timeout: number('timeout-ms', 900000), maxBytes: number('max-bytes', 8 * 1024 ** 3),
      })
    }
    case 'credentials-encrypt':
      return credentialsEncrypt({ source: need('source'), output: need('output'),
        recipient: opts.recipient, recipientFile: opts['recipient-file'], age })
    case 'credentials-decrypt':
      return credentialsDecrypt({ input: need('input'), dest: need('dest'), identity: need('identity'),
        expectedHash: need('ciphertext-sha256'), age })
    case 'credentials-check':
      return credentialsCheck({ source: need('source'), current: opts.current ?? null })
    case 'preflight': return preflight(config, opts)
    case 'runtime-manifest': return runtimeManifest(config, opts)
    case 'verify-runtime-manifest': need('runtime-manifest'); return verifyRuntimeManifest(config, opts)
    case 'observe-collection': return observeCollection(config)
    case 'observe-drive': return observeDrive(config)
    case 'observe-display': return observeDisplay(config)
    default: throw new CanonError('unknown-cutover-command')
  }
}

main(process.argv.slice(2)).then((result) => {
  console.log(JSON.stringify(result, null, 2))
  if (result?.ok === false) process.exitCode = 1
}, (error) => {
  console.error(JSON.stringify({ error: safeErrorCode(error) }))
  process.exitCode = 1
})
