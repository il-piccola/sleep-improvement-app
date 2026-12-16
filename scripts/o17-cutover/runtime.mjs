import { execFile } from 'node:child_process'
import { lstat, readFile, readlink, readdir, statfs } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { pointerTuple, readPointer, walkFiles } from '../o17-canon/canon.mjs'
import { LocalStorage } from '../o17-canon/storage.mjs'
import { CanonError, isTime, parseJsonObject, sha256File } from '../o17-canon/util.mjs'
import { authorizationStatus, listOutboxEntries, oauthState, readRemotePointer } from '../o17-collector/collector.mjs'

const exec = promisify(execFile)
const run = async (command, args) => (await exec(command, args, {
  timeout: 15000, maxBuffer: 256 * 1024, windowsHide: true,
})).stdout.trim()
const stat = (path) => lstat(path).catch((error) => {
  if (error.code === 'ENOENT') return null
  throw error
})
const json = async (path) => parseJsonObject(await readFile(path), 'invalid-runtime-json')
const optional = async (path) => await stat(path) ? json(path) : null
const commitPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
const allowedEnv = [
  'HEALTH_IMPORT_DATA_DIR', 'HEALTH_IMPORT_SERVER_PORT', 'HEALTH_IMPORT_WATCH_ENABLED',
  'HEALTH_IMPORT_STARTUP_SCAN_ENABLED', 'PROCESSED_DATA_DIR',
  'SLEEP_COMPASS_ROLE', 'SLEEP_COMPASS_COLLECTOR_ENABLED', 'SLEEP_COMPASS_COLLECTOR_NAME',
  'SLEEP_COMPASS_REPO_DIR', 'SLEEP_COMPASS_CODE_COMMIT', 'SLEEP_COMPASS_OUTBOX_DIR',
  'SLEEP_COMPASS_STATE_DIR', 'SLEEP_COMPASS_CANON_TREE_DIR', 'SLEEP_COMPASS_DISPLAY_DIR',
  'SLEEP_COMPASS_DISPLAY_SNAPSHOT_DIR', 'SLEEP_COMPASS_REQUIRE_SYNC_AUTHORIZATION',
  'SLEEP_COMPASS_WITHINGS_SECRETS_DIR', 'SLEEP_COMPASS_OUTBOX_MAX_BYTES',
]

const safeVersion = (output) => {
  const match = /^(?:rclone |age )?v?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)(?:\s|$)/.exec(output)
  if (!match) throw new CanonError('invalid-tool-version')
  return match[1]
}
// rclone is required everywhere except an explicitly display-only machine,
// which may record it absent -- but only a truly missing command counts.
// An existing candidate that fails to launch (missing interpreter or loader
// also reports ENOENT), exits nonzero, or prints a bad version still fails.
async function rcloneVersion(config, role) {
  const command = config.rclone ?? 'rclone'
  try { return safeVersion(await run(command, ['version'])) }
  catch (error) {
    if (role !== 'display-only' || error.code !== 'ENOENT') throw error
    const candidates = command.includes('/') ? [command]
      : (process.env.PATH ?? '/usr/bin:/bin').split(delimiter).map((dir) => `${dir || '.'}/${command}`)
    for (const candidate of candidates) if (await stat(candidate)) throw error
    return null
  }
}
async function gitHead(config, opts) {
  const head = await run(opts.git ?? 'git', ['-C', config.repoDir, 'rev-parse', 'HEAD'])
  if (!commitPattern.test(head)) throw new CanonError('invalid-code-commit')
  return head
}

async function fingerprints(paths) {
  return Promise.all([...new Set(paths)].sort().map(async (path) => {
    const info = await lstat(path)
    if (!info.isFile()) throw new CanonError('invalid-runtime-file')
    return { path, sha256: await sha256File(path), bytes: info.size }
  }))
}

export async function runtimeManifest(config, opts, pins = {}) {
  const checkout = resolve(config.repoDir)
  const lockfile = resolve(checkout, opts.lockfile ?? pins.lockfile ?? 'package-lock.json')
  const artifactRoot = resolve(checkout, opts['artifact-root'] ?? pins.artifactRoot ?? 'dist')
  const artifactPaths = (await walkFiles(artifactRoot)).map((path) => join(artifactRoot, path))
  if (!artifactPaths.length) throw new CanonError('build-artifacts-missing')
  const unitPaths = opts.units?.split(',').map((path) => resolve(checkout, path)) ??
    pins.unitFiles?.map(({ path }) => path) ?? []
  const plistPaths = opts.plists?.split(',').map((path) => resolve(checkout, path)) ??
    pins.plistFiles?.map(({ path }) => path) ?? []
  const envFile = opts['env-file'] ?? pins.envFile ?? null
  const effective = { ...process.env }
  const fileEnv = {}
  if (envFile) {
    for (const line of (await readFile(envFile, 'utf8')).split(/\r?\n/)) {
      const match = /^\s*([A-Z_][A-Z0-9_]*)\s*=(.*)$/.exec(line)
      if (match && allowedEnv.includes(match[1])) {
        // Same quote stripping as the server's env parser.
        fileEnv[match[1]] = match[2].trim().replace(/^(["'])(.*)\1$/, '$2')
        effective[match[1]] = fileEnv[match[1]]
      }
    }
  }
  const effectiveEnv = Object.fromEntries(allowedEnv.filter((key) => effective[key] !== undefined)
    .map((key) => [key, effective[key]]))
  // The role is pinned in the manifest and always recomputed from caller
  // inputs only -- --role, the process environment, or an env file the
  // caller named this time. An env file the manifest being verified points
  // at never supplies the role, so a role edit or a substituted absent
  // rclone shows as a mismatch. Conflicting or unknown roles fail; absent
  // means collector, as in the server.
  const roleSources = [opts.role, process.env.SLEEP_COMPASS_ROLE,
    opts['env-file'] ? fileEnv.SLEEP_COMPASS_ROLE : undefined].filter((v) => v !== undefined)
  if (new Set(roleSources).size > 1 ||
      roleSources.some((v) => !['collector', 'display-only'].includes(v))) {
    throw new CanonError('invalid-runtime-role')
  }
  const role = roleSources[0] ?? 'collector' 
  const [commit, buildArtifacts, unitFiles, plistFiles, node, rclone, age] = await Promise.all([
    gitHead(config, opts), fingerprints(artifactPaths), fingerprints(unitPaths), fingerprints(plistPaths),
    run(opts.node ?? process.execPath, ['--version']), rcloneVersion(config, role),
    run(opts.age ?? process.env.SLEEP_COMPASS_AGE ?? 'age', ['--version']),
  ])
  return { role, checkout, commit, lockfile, lockfileSha256: (await fingerprints([lockfile]))[0].sha256,
    artifactRoot, buildArtifacts, versions: { node: safeVersion(node), rclone, age: safeVersion(age) },
    unitFiles, plistFiles, envFile, effectiveEnv }
}

export async function verifyRuntimeManifest(config, opts) {
  const expected = await json(opts['runtime-manifest'])
  const actual = await runtimeManifest(config, opts, expected)
  const mismatches = Object.keys(actual).filter((key) => JSON.stringify(actual[key]) !== JSON.stringify(expected[key]))
  return { ok: !mismatches.length, mismatches }
}

const safeTime = (value) => isTime(value) ? new Date(value).toISOString() : null
const syncStates = new Set(['ready', 'complete', 'pending', 'syncing', 'error', 'failed', 'backfill', 'not-started',
  'backfilling', 'retrying', 'unchanged', 'up-to-date', 'committed', 'running', 'retry-needed'])
function freshness(status) {
  return { state: syncStates.has(status?.state) ? status.state : null,
    processedAt: safeTime(status?.processedAt), lastSyncAt: safeTime(status?.lastSyncAt),
    lastFetchSuccessAt: safeTime(status?.lastFetchSuccessAt), lastSuccessAt: safeTime(status?.lastSuccessAt), lastAttemptAt: safeTime(status?.lastAttemptAt),
    updatedAt: safeTime(status?.updatedAt) }
}

async function outbox(config) {
  return { entries: (await listOutboxEntries(config)).length,
    plan: Boolean(await stat(join(config.outboxDir, 'publish-plan.json'))),
    statusLatest: Boolean(await stat(join(config.outboxDir, 'status-latest.json'))) }
}

export async function observeCollection(config) {
  return { ...freshness(await optional(join(config.dataDir, 'withings/sync/status.json'))),
    ...await oauthState(config), ...await outbox(config) }
}

export async function observeDrive(config) {
  const pointer = await readRemotePointer(config)
  return pointer ? { ...pointerTuple(pointer), pointerSha256: pointer.pointerSha256 } : null
}

export async function observeDisplay(config) {
  const active = await readlink(join(config.displayDir, 'active')).catch((error) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!active) return { active: null }
  if (!/^generations\/[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(active)) throw new CanonError('invalid-active-link')
  const root = join(config.displayDir, active)
  const marker = await json(join(root, 'o17-generation.json'))
  const state = await optional(join(config.displayDir, 'state.json'))
  const sync = await optional(join(root, 'server-data/withings/sync/status.json'))
  const status = freshness(sync)
  const at = status.lastSuccessAt ?? status.lastSyncAt ?? status.lastFetchSuccessAt ?? status.processedAt
  const valid = (value) => value && /^gen-[A-Za-z0-9._-]+$/.test(value.generationId) &&
    /^[a-f0-9]{64}$/.test(value.manifestSha256) && Number.isSafeInteger(value.publication) &&
    (value.statusRevision === undefined || Number.isSafeInteger(value.statusRevision)) &&
    (value.statusSha256 == null || /^[a-f0-9]{64}$/.test(value.statusSha256))
  if (!valid(marker)) throw new CanonError('invalid-display-marker')
  return { active: pointerTuple(marker), accepted: valid(state?.accepted) ? pointerTuple(state.accepted) : null,
    ...status, ageSeconds: at ? Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000)) : null }
}

export async function preflight(config, opts) {
  const checks = []
  const check = async (name, probe) => {
    try {
      const { ok, ...detail } = await probe()
      checks.push({ name, ok, detail })
    } catch { checks.push({ name, ok: false, detail: { error: 'probe-failed' } }) }
  }
  await check('commit', async () => {
    const commit = await gitHead(config, opts)
    return { ok: commit === opts['expected-commit'], commit }
  })
  await check('worktree', async () => ({
    ok: !await run(opts.git ?? 'git', ['-C', config.repoDir, 'status', '--porcelain']),
  }))
  const systemctl = opts.systemctl ?? 'systemctl'
  if (opts['launchd-label']) {
    await check('launchd', async () => {
      const output = await run(opts.launchctl ?? 'launchctl', ['print-disabled', opts['launchd-domain'] ?? 'system'])
      const label = opts['launchd-label']
      return { ok: output.split('\n').some((line) => line.trim() === `"${label}" => disabled`) }
    })
  } else {
    for (const name of ['sleep-compass-sync.service', 'sleep-compass-publish.service',
      'sleep-compass-display-update.service',
      'sleep-compass-sync.timer', 'sleep-compass-display-update.timer']) {
      await check(name, async () => {
        const [active, enabled] = (await run(systemctl, ['show', '--property=ActiveState',
          '--property=UnitFileState', '--value', name])).split('\n')
        const inactive = active === 'inactive'
        const disabled = ['disabled', 'masked', 'static'].includes(enabled)
        // Pre-cutover stages expect everything stopped; later stages pass
        // --expect-units any and read the reported states instead.
        return { ok: opts['expect-units'] === 'any' || (inactive && disabled), inactive, disabled }
      })
    }
  }
  await check('guard', async () => {
    const expected = opts['expect-guard'] ?? '0'
    if (!['0', '1'].includes(expected)) throw new CanonError('invalid-option', 'expect-guard')
    // The last assignment wins in systemd; an earlier expected value under
    // a later drop-in must not pass.
    const assignments = opts['launchd-label'] ? [] :
      (await run(systemctl, ['show', '--property=Environment', '--value',
        'sleep-compass-sync.service'])).split(/\s+/)
        .filter((item) => item.startsWith('SLEEP_COMPASS_COLLECTOR_ENABLED='))
    const unit = Boolean(opts['launchd-label']) ||
      assignments.at(-1) === `SLEEP_COMPASS_COLLECTOR_ENABLED=${expected}`
    return { ok: config.enabled === (expected === '1') && unit, enabled: config.enabled }
  })
  await check('outbox', async () => {
    const state = await outbox(config)
    return { ok: opts['expect-outbox'] === 'any' ? !state.plan : !state.entries && !state.plan && !state.statusLatest, ...state }
  })
  await check('local-pointer', async () => {
    const pointer = await readPointer(new LocalStorage(config.canonTreeDir))
    return { ok: Boolean(pointer), ...(pointer ? pointerTuple(pointer) : {}) }
  })
  await check('disk', async () => {
    const fs = await statfs(config.repoDir)
    const freeBytes = fs.bavail * fs.bsize
    const minimum = Number(opts['min-free-bytes'] ?? 1024 ** 3)
    return { ok: Number.isSafeInteger(minimum) && minimum > 0 && freeBytes >= minimum, freeBytes }
  })
  await check('clock', async () => ({
    ok: (await run(opts.clock ?? 'timedatectl', opts.clock ? [] :
      ['show', '--property=NTPSynchronized', '--value'])) === 'yes',
  }))
  await check('drive', async () => {
    if (opts['skip-drive']) return { ok: true, skipped: true }
    const remote = await readRemotePointer(config)
    const local = await readPointer(new LocalStorage(config.canonTreeDir))
    const same = Boolean(remote && local &&
      JSON.stringify(pointerTuple(remote)) === JSON.stringify(pointerTuple(local)))
    return { ok: same, present: Boolean(remote), matchesLocal: same }
  })
  await check('oauth-state', async () => {
    const state = await oauthState(config)
    return { ok: !Object.values(state).some(Boolean), ...state }
  })
  await check('authorization', async () => {
    const state = await authorizationStatus(config)
    const expected = opts['expect-authorization'] ?? 'none'
    const ok = expected === 'any' ? true : expected === 'one-shot' ? state.oneShot && !state.periodic
      : expected === 'periodic' ? state.periodic : !state.oneShot && !state.periodic && !state.consumed
    return { ok, ...state }
  })
  await check('secrets-directory', async () => {
    const files = (await readdir(config.secretsDir)).sort()
    const names = ['config.env', 'tokens.json']
    const modes = {}
    const dir = await lstat(config.secretsDir)
    let ok = files.length === names.length && dir.isDirectory() && (dir.mode & 0o777) === 0o700
    for (const name of names) {
      const info = await stat(join(config.secretsDir, name))
      const mode = info ? info.mode & 0o777 : null
      modes[name] = mode?.toString(8) ?? null
      ok &&= Boolean(info?.isFile() && mode === 0o600)
    }
    if (opts['expect-secrets'] === 'empty') {
      ok = files.length === 0 && dir.isDirectory() && (dir.mode & 0o777) === 0o700
    }
    return { ok, count: files.length, ...modes }
  })
  if (opts['runtime-manifest']) await check('runtime-manifest', async () => {
    const result = await verifyRuntimeManifest(config, opts)
    return { ok: result.ok, mismatches: result.mismatches.length }
  })
  return { ok: checks.every(({ ok }) => ok === true), checks }
}
