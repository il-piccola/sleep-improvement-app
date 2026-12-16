# O-17 collector runners (Phase 2, shadow build)

Node standard library only. Entrance and exit around existing code, which
is reused rather than reimplemented: `scripts/withings-sync.ts` (the sync),
`scripts/o17-canon/canon.mjs` (publish / restore / display update) and
`scripts/o17-canon/rclone_transport.py` (byte-exact Drive deploy / fetch).
Design: O-17 nashiri collector / Drive canon. Units: `deploy/systemd/`.

**Phase 2 is a shadow.** No credentials, no sync, no Drive write, timers not
enabled. What runs in Phase 2 is `verify`, `capture`, `publish --dry-run`,
`retention-dry-run` and a display update from an already-fetched tree.

## The guard

`SLEEP_COMPASS_COLLECTOR_ENABLED` must be exactly `1` for the sync runner
or for a publish that deploys to Drive. Unset, `0` or anything else and the
runner errors (`collector-disabled`) before a lock, a directory, a token or
Withings is touched.

Since the finished-code re-review, the sync script is not an entry point
at all: it requires the guard to be exactly `1` and the one-run claim the
runner created inside the collector lock, so a direct shell or npm start,
a stale job or an API child cannot reach Withings. The pre-cutover yui
checkout is a different, older tree and keeps syncing until it is stopped;
this tree never runs unguarded. Legacy network commands (`withings.ts`
refresh/probe, history) also refuse without guard `1`, refresh uses the
same uncertainty marker as the collector, and `connect` additionally needs
`SLEEP_COMPASS_REAUTHORIZATION=1`. `--status` stays read-only and allowed.
Flipping the variable to `1` is the Phase 3 cutover and belongs to that
phase's permission, not this one.

## Paths

| Variable | Meaning |
|---|---|
| `HEALTH_IMPORT_DATA_DIR` | the `server-data` equivalent |
| `SLEEP_COMPASS_WITHINGS_SECRETS_DIR` | Withings config/tokens, sync only |
| `SLEEP_COMPASS_OUTBOX_DIR` | unpublished complete bundles |
| `SLEEP_COMPASS_CANON_TREE_DIR` | publisher's local canon tree |
| `SLEEP_COMPASS_DISPLAY_DIR` | display copy root |
| `SLEEP_COMPASS_DRIVE_REMOTE` | rclone remote (`gdrive:Sleep Compass`) |
| `SLEEP_COMPASS_COLLECTOR_NAME` | name recorded in the canon |
| `SLEEP_COMPASS_CODE_COMMIT` | else `git rev-parse HEAD` in the repo |
| `SLEEP_COMPASS_OUTBOX_MAX_BYTES` | sync stops at this size (default 5 GiB) |
| `SLEEP_COMPASS_REPO_DIR` | repo checkout (else this file's) |

`HEALTH_IMPORT_DATA_DIR` is the existing display/API variable
(`server/config.ts`), reused instead of adding a second name for the same
directory. `server/withings/config.ts` `locations()` and the sync script
read it from the **process environment only**, deliberately not
`.env.local`: the sync never read that file, and starting to would change
what an existing install resolves to. With nothing set, the paths are the
historical `cwd/server-data` and `cwd/runtime-secrets/withings` — provided
the install's actual launch environment does not already export
`HEALTH_IMPORT_DATA_DIR` or the guard, which must be checked before this
code is applied to yui.

The display side needs nothing new: `HEALTH_IMPORT_DATA_DIR=
<display>/active/server-data` puts `source-selection.json`, the committed
`current.json` and its snapshot where `loadSelectedData` already looks,
and the `active` symlink is followed per request. `PROCESSED_DATA_DIR`
only matters for the Apple Health route, which a Withings selection never
takes. Stopping `POST /api/rescan` on a display-only host is Phase 3/4
work; no API unit exists here, and the guard above covers the sync script
meanwhile.

## Commands

```sh
node scripts/o17-collector.mjs verify
node scripts/o17-collector.mjs capture
node scripts/o17-collector.mjs publish --dry-run
node scripts/o17-collector.mjs retention-dry-run [--min-age-days 7]
node scripts/o17-collector.mjs display-update --tree DIR     # local tree
node scripts/o17-collector.mjs display-update                # rclone fetch
node scripts/o17-collector.mjs sync                          # guarded
node scripts/o17-collector.mjs publish [--local-only]        # deploy guarded
```

Every path also has a flag (`--data-dir`, `--outbox-dir`, `--tree-dir`,
`--display-dir`, `--secrets-dir`, `--remote`, …). Output is one JSON object
of counts, sizes, IDs, hashes and times. Health-data bodies, secrets, child
stderr and parser messages never travel; a failed sync reports the fixed
error kind the sync itself recorded in `status.json`.

- **verify** — read-only: current/status/source-selection agree, every
  referenced raw day present with its semantic hash
  (`SHA-256(JSON.stringify(JSON.parse(file)))`, the sync's own) and file
  SHA-256, snapshot complete by the canon's manifest/`complete.json`
  rules, pending reported.
- **sync** — guard, outbox capacity (at the limit the sync stops *before*
  Withings; an unpublished state is never quietly dropped), code commit
  resolved, then the existing sync script. An uncommitted sync
  (backfilling) makes no bundle. A committed state is verified whole, its
  freshness recorded, and — when `contentHash` or the snapshot changed
  since the latest outbox entry or published generation — captured as one
  complete source bundle. Identical content every ten minutes makes no new
  generation; the publish runner's status-only path carries the freshness.
- **capture** — the same bundle capture without a sync, for the shadow:
  restored state in, outbox entry out, nothing else touched.
- **publish** — latest entry into the local canon tree, then rclone deploy;
  entries leave the outbox only after the deploy succeeded and
  `published.json` was written, so a crash republishes idempotently.
  `--dry-run` verifies the bundle and reports what the local tree would
  gain (new raw objects / snapshot / generation files, checkpoint, next
  publication) or that it already holds this generation; it writes nothing
  anywhere and never calls rclone. `--local-only` publishes to the tree
  and keeps every entry. A tree without a canon pointer is refused unless
  `--allow-empty-tree`: the publisher's tree is initialised by fetching the
  Drive canon, because an empty tree would renumber publications and move
  the Drive pointer backwards. With no entry but recorded freshness for
  the generation the canon holds, a status-only plan advances the
  immutable status revision and the pointer (see
  `scripts/o17-cutover/README.md`; there is no `deploy-status` any more);
  freshness for a generation the canon does not hold and no entry covers
  is an error. Freshness recorded during a Drive outage is merged into a
  queued bundle's deployment rather than discarded.
- **display-update** — rclone fetch of the `canon` subtree only (the legacy
  archive is not re-downloaded every tick) into a staging sibling, or
  `--tree` for a local tree, then the canon display update: broken or
  rolled-back generations leave `active` where it was.
- **retention-dry-run** — dry-run only; there is no code here that deletes
  a collector run. References are traced from `current.json`, from
  `pending.json` (whose whole run is untouchable) and from every outbox
  bundle. Candidates are the remaining `runs/` files older than the limit,
  as counts and bytes. Malformed state stops the run instead of shrinking
  the reference set.

## Outbox

```text
outbox/collector.lock                 sync/publish lock (dead PID reclaimed)
outbox/entries/<processedAt>-<revision>/entry.json
outbox/entries/<processedAt>-<revision>/source/
    metadata.json  current.json  status.json  source-selection.json
    raw/<run>/<day>.json              every day current.json references
    snapshot/...                      completed snapshot
outbox/published.json                 last deployed generation
outbox/status-latest.json             freshness of the last good sync
```

An entry is a complete o17-canon source bundle, built in a staging sibling
and renamed into place, so it exists whole or not at all. `current.json` is
re-hashed after the copy: a state that changed during capture (a sync that
bypassed the runner) is refused rather than bundled mixed. One lock covers
sync and publish; a lock whose recorded PID is provably dead (a systemd
timeout kill) is reclaimed, a live or unreadable one never is. Deployed
entries are renamed aside before removal, so a kill mid-cleanup cannot
leave a half-entry in `entries/`.

A shadow `capture` of a restored generation goes in a **separate outbox**
(`--outbox-dir`): same generation, but the immutable manifest pins the
original collector name and code commit, so that bundle can never be
published — dry-run says `generation-conflict` — and it must not sit in the
production queue. The sync runner also takes the fetched canon tree's
pointer as its last reference, so an unchanged restored state is never
bundled in the first place.

Known limits, unchanged from Phase 0/1: one publisher is an operational
rule (no Drive-wide lock), and the local canon tree must be the tree that
publisher deployed last — nothing here re-checks the Drive pointer before
a deploy, so a tree left behind by another publisher must be re-fetched,
not deployed from. A display fetch is the whole canon subtree each time,
not an incremental copy.

## Tests

```sh
node --test tests/o17-collector.test.mjs
npx tsx --test tests/o17-collector-sync.test.ts
node --test tests/o17-canon.test.mjs
python3 tests/o17-rclone-transport.test.py
```

Synthetic data, injected request and transport only: no Withings, no Drive,
no tokens. The sync fixture restores a canon generation into an empty
collector, fails a delta on its second page (pointer and cursor unmoved),
then lands a late correction and a new day without duplicating unchanged
days, bundles, republishes locally and restores again.
