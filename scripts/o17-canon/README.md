# O-17 canon foundation (Phase 0)

Node standard library only, no new dependencies. Publishes a captured
Withings generation to an immutable canon, restores from the canon alone,
updates a display copy without ever breaking the active generation, and
seals a legacy archive. Design: O-17 nashiri collector / Drive canon.

The Google Drive connector backend (via `/opt/hatch/bin/hatch_gws_cli`) is
**not byte-exact for JSON** — verified 2026-12-16: the connector CLI
reformats JSON downloads and overrides the MIME type, so canon bytes do not
survive a round trip through it. It is not the production path and stays
only as Phase 0 code exercised by a fake CLI runner. Production transport
is a local publish plus `rclone_transport.py` (below), run on the machine
that holds the rclone remote (nashiri).

## Source bundle

Produced by a collector-side capture step (not by this code):

```text
source/metadata.json          {codeCommit, collector, capturedAt}
source/current.json           Withings sync state v1 {revision, from,
                              days:{day:{run,day,hash}}, snapshot,
                              contentHash, processedAt, ...}
source/status.json            sync status as captured
source/source-selection.json
source/raw/<run>/<day>.json   every day current.json references
source/snapshot/...           completed snapshot, incl. manifest.json
                              and complete.json
```

The raw semantic hash is exactly the existing one:
`SHA-256(JSON.stringify(JSON.parse(file)))`. The manifest also records the
stored file's own SHA-256; restore checks both.

## Canon layout

```text
canon/withings/objects/sha256/<first2>/<semantic-hash>.json.gz
canon/withings/snapshots/<snapshot-id>/...
canon/withings/generations/<generation-id>/{manifest,current,source-selection}.json
canon/withings/checkpoints/YYYY/MM/<timestamp>-<revision>.json.gz
canon/withings/{current,status}.json
backups/legacy/...
```

Generation ID is `gen-<revision>-<full contentHash>`. Everything except the
pointer (`current.json`) and `status.json` is immutable: an existing file is
reused only when size and SHA-256 match, otherwise the run stops. Snapshot
`complete.json` goes last in its snapshot, the generation manifest last among
generation data, the pointer only after manifest read-back, status after the
pointer. Republishing the same generation keeps its publication number (a
fresh `capturedAt`/status reuses the existing manifest and checkpoint when
the manifest core matches exactly); a new generation is previous + 1.
Manifest and pointer record the source `current.processedAt` (with revision
and contentHash): a different generation whose `processedAt` is not strictly
newer than the pointer's is refused, and a missing or hash-mismatched
pointed-to manifest stops the run before anything is written. Snapshot
`complete.json` must carry `manifestSha256` matching the manifest bytes.
New immutable uploads are verified against Drive metadata size and SHA-256
(read back and hashed when the checksum is absent or not hex); a missing
backend size is a failure, never filled in locally.

**One publisher is an operational rule.** Publish takes a local exclusive
lock file (`o17-publish.lock` in `--lock-dir`, else `--work-dir`, else the
backend work/root directory); there is no Drive-wide lock, so publishing
from two machines at once is not supported. A crashed run's lock is never
stolen — remove it by hand after checking no publish is running. Transfers
are serial; cached parent listings are updated with each verified created
item, and only pointer/status/generation-manifest writes re-list the parent
fresh. A pinned pointer/status ID is validated against its metadata (name,
parent, type, not trashed) and the canonical parent must contain exactly
one same-name item with that ID; first creation omits the ID and returns it.

Restore verifies the pointer, manifest hash, every referenced file, raw
semantic + file hashes and snapshot completeness, then reconstructs
`server-data/withings/source-selection.json` and
`server-data/withings/sync/{current,status}.json`, `runs/<run>/<day>.json`,
`processed/snapshots/<snapshot-id>/...` in a staging directory that is
renamed into place only on success. The destination must be absent (an
existing empty directory is refused, never removed) and files are created
exclusively. The manifest is validated structurally first: version, counts
recomputed from the entries, raw entries one-to-one with `current.days`, no
duplicate days/paths/names, fixed state/snapshot/object/checkpoint paths,
checkpoint current/selection consistency, and every pointer field present
agreeing with the manifest. Restore and display accept optional pins
`--expected-publication N`, `--expected-generation ID` and
`--expected-manifest-sha256 HEX`. A legacy archive is read back and verified
(one download) before its `.sha256` is published.

Display update keeps `generations/<id>/`, an atomically renamed `active`
symlink and `state.json` (last accepted publication/generation, failed
generations). Rollback, incomplete, missing or corrupt generations leave
`active` untouched; a failed generation is not retried unless `--force`.
The display copy omits raw files by default but still verifies every raw
object's size and gzip SHA-256 (backend checksum when available).

## Commands

```sh
node scripts/o17-canon.mjs publish        --isolated-tree --backend local --root DIR --source DIR
node scripts/o17-canon.mjs restore        --backend local --root DIR --dest DIR [--no-raw]
node scripts/o17-canon.mjs update-display --backend local --root DIR --display DIR [--include-raw] [--force]
node scripts/o17-canon.mjs backup-legacy  --backend local --root DIR --file FILE [--name NAME]
```

The non-production connector backend, for reference only: `--backend drive`
plus any of `--drive-root-id ID`,
`--drive-root-name NAME` (default `Sleep Compass`, exact name under
`--drive-parent-id`, default Drive root), `--drive-pointer-id ID`,
`--drive-status-id ID`, `--work-dir DIR` (must be inside home; uploads are
staged there, never `/tmp`), `--drive-cli PATH`. Same-name duplicates under
one parent stop the run. Read-only commands never create the root folder.
CLI output is strict (one JSON object; list needs a `files` array, page
tokens may not repeat, pages are capped) and every call has a timeout:
`--drive-timeout-ms` (default 120000) and `--drive-transfer-timeout-ms`
(default 1800000, for large uploads/downloads).

## Production transport: local publish + rclone

`scripts/o17-canon/rclone_transport.py`, Python standard library only, run
where rclone and its remote live. Publish to a local tree first; fetch into
an absent directory and point restore/display at that tree with
`--backend local`.

Production publication is `scripts/o17-collector.mjs publish` only (durable
plan, collector lock; see `scripts/o17-cutover/README.md`). The transport
`deploy` is its guarded subprocess and requires `--plan`; the canon CLI
publish is for isolated trees said out loud with `--isolated-tree`.

```sh
node scripts/o17-canon.mjs publish --isolated-tree --backend local --root TREE --source DIR
python3 scripts/o17-canon/rclone_transport.py fetch \
  --remote 'gdrive:Sleep Compass' --dest DIR [--subpath canon]
python3 scripts/o17-canon/rclone_transport.py read-pointer --remote 'gdrive:Sleep Compass'
python3 scripts/o17-canon/rclone_transport.py backup-legacy \
  --file FILE --remote 'gdrive:Sleep Compass' --name NAME [--work-dir DIR]
```

Phase 2 additions (collector runners, `scripts/o17-collector/README.md`):
`fetch --subpath canon` brings only the canon subtree, at the same relative
layout, so a display update does not re-download the legacy archive — no
other subpath is accepted. There is no `deploy-status` any more: status
is an immutable object and the pointer is the only commit point.

Deploy lists the remote first when it exists (`lsjson --recursive --hash
--show-ids`): a duplicate `Path` stops the run, and every existing
immutable file must match the local size and MD5 before anything is
written (pointer/status may differ). The tree then goes up in one
`rclone copy --immutable --checksum` excluding the pointer and status —
checksum, so a recreated tree whose mtimes moved still compares by
content — the remote is re-listed and every immutable file verified
exactly once by size and MD5, and only then the pointer is copied and read
back by SHA-256, then the status the same way. Root, pointer, status and
generation-manifest IDs (the manifest from the pointer's `manifestPath`)
are recorded when the backend provides them, null otherwise. Nothing is
deleted: no sync, purge or delete, and remote files outside the tree
(older generations, legacy backups) are left alone. Empty local
directories are not transported; the canon has none.

A missing remote is rclone's exit 3 (directory not found) or 4 (file not
found), empty `lsjson` output is an empty listing, and any other non-zero
exit is a fixed `rclone-failed` code with the exit number only, so a
broken remote is never mistaken for a missing one. Child stderr is
discarded, never quoted. Fetch refuses an existing destination and
duplicate remote paths, copies, then checks the result against the
listing (file set, sizes, MD5 where given); the canon restore verifies
every referenced SHA-256 on top of that. Legacy backup stops on a
duplicate or mismatched `backups/legacy/NAME` (or its sidecar), uploads
the archive only when absent, downloads it once to a temp file and
verifies SHA-256 as a stream — give `--work-dir` a disk with room for the
roughly 1 GB archive when the system temp is small — and publishes the
`.sha256` sidecar only after that, reading the sidecar back too. One
publisher is still an operational rule: rclone gives no Drive-wide lock.

Exercised so far only against a fake rclone executable over a local
directory; no real rclone or Drive run yet.

Output is one JSON object of counts, sizes, IDs, hashes and times. File
contents are never logged. Errors are fixed codes plus safe paths/IDs/hashes
only — JSON parser messages, raw exception messages and child stderr never
reach stderr or display state. Nothing here deletes canon content.

## Tests

```sh
node --test tests/o17-canon.test.mjs
python3 tests/o17-rclone-transport.test.py
```
