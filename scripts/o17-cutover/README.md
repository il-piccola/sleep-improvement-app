# O-17 Phase 3 cutover pre-work (code only)

Local code and synthetic tests. Nothing here permits a push, a real-machine
change, a Drive write, a credential move or a real Withings sync; those keep
their own permission. Design: the Phase 3 cutover design document (outside
this repo). Output everywhere is fixed codes, counts, IDs, hashes and times —
never secret values or health-data bodies.

## What changed

- **display-only** (`SLEEP_COMPASS_ROLE=display-only`, unknown roles fail
  closed): `POST /api/rescan` is 409 before any data load or spawn; watcher,
  startup scan/reconcile, Apple Health reprocessing and the raw-status timer
  never start. `SLEEP_COMPASS_COLLECTOR_ENABLED=0` stays the second layer.
- **Pointer-only commit point.** New pointers add `statusRevision` (global,
  monotonic; legacy absent = 0), `statusPath`, `statusSha256`, all three or
  none. Status is an immutable
  `canon/withings/statuses/<generationId>/<revision>-<sha256>.json` written
  before the pointer; the pointer is updated last, locally and on Drive.
  Publication 1 (no status fields, mutable `status.json`) stays readable via
  the legacy fallback, and the first new publish upgrades it to revision 1.
  New code never writes the mutable mirror, so **every reader must be on the
  cutover commit before the first new-format publish**. Status-only publishes
  keep publication/generation/manifest and advance the revision by one.
  Display update rejects publication rollback, status rollback and
  equal-revision-different-tuple, leaving `active` untouched.
- **Single publisher with a durable plan.** Manual deploy, periodic publish
  and resend are all `o17-collector.mjs publish` under the collector lock.
  Before the local pointer moves or anything uploads,
  `outbox/publish-plan.json` pins the expected old tuple, the planned tuple
  and the exact planned pointer bytes (base64), kind and entry IDs, fsynced.
  An unresolved plan blocks `sync` (`publish-recovery-required`); `publish`
  only recovers it: remote pointer exactly old → replay the deploy; exactly
  planned → fetch and verify the complete remote graph, then finish
  (promotion, entry archive, plan removal); anything else →
  `unexpected-remote-pointer`, plan preserved. Planned pointer with a
  missing/mismatched object → `committed-but-invalid`, collection and
  promotion blocked. Later `status-latest.json` stays queued. Published
  bundles are archived under `outbox/published-entries/`, not deleted;
  retention of that archive is a later, separate decision. The rclone
  transport `deploy` requires `--plan`, checks the remote pointer against
  expected-old before writing, uploads immutables (status included), verifies,
  and copies the pointer last with read-back. `read-pointer` reports the
  remote tuple or absence. There is no `deploy-status` any more.
  Single-writer prerequisite: Drive read-then-copy is not compare-and-swap,
  so the legacy writer and any other writer to the prefix must be quiesced.
- **One-shot permit, then explicit periodic.** State in
  `SLEEP_COMPASS_STATE_DIR`. `runSync` always needs authorization. One-shot
  consumption happens inside the collector lock, before OAuth: guard, commit,
  local tree pointer and the **live Drive pointer** must match the permit
  (unreachable Drive fails closed, nothing consumed), no unresolved plan,
  no marker/lock/pending. A no-clobber `consumed-<cutoverId>.json` is fsynced
  before the sync child starts; the same cutover ID can never be reissued or
  revived by crash, restart, timer, manual CLI or dependency start — all of
  them enter `runSync`. The sync script itself always requires guard `1`
  and must atomically take the per-run claim file its parent created, so a
  direct shell or npm start cannot reach OAuth; the API never spawns a
  Withings sync in any role, and legacy refresh/probe/history refuse
  without guard `1` (connect also needs
  `SLEEP_COMPASS_REAUTHORIZATION=1`). One-shot authorization and
  `set-periodic` verify the whole committed Drive graph, not just pointer
  bytes; periodic sync deliberately does not, so a Drive outage does not
  block collection. A new cutover ID is a new, deliberate operator
  authorization after investigation, not a revival of the old permit. `set-periodic` is a separate explicit
  state and requires the consumed record, a successful one-shot sync, an
  empty outbox/plan and local = Drive pointer.
- **Tailnet display snapshot.** After a verified deploy (plan still held),
  publish promotes a minimal verified canon tree — pointer, status, manifest,
  generation state, snapshot files, checkpoint and the compressed raw objects
  restore verifies even for a raw-free display — plus `record.json` into an
  immutable `snapshots/<publication>-<revision>-<hash16>` directory and
  switches `current` atomically; rollback is refused.
  `display-snapshot-forced-command.mjs` resolves `current` once and streams a
  strict ustar of that directory; it accepts no client path and only the exact
  `display-snapshot` request. A validated name ustar cannot split (a single
  component over 100 characters, e.g. a 105-character generation ID) travels
  as one pax extended header carrying exactly one canonical `path` record
  before a fixed placeholder entry; nothing else about the subset widens.
  yui `display-fetch` strict-extracts (no
  absolute/`..`/duplicate/link/special/global-pax/GNU-longname entries, no
  other pax keys or non-canonical records, count and byte limits,
  private staging), verifies record, pointer, manifest and every SHA-256,
  then lets `updateDisplay` re-verify and switch `active` atomically. Any
  failure leaves `active` where it was. Accuracy over size: the whole
  snapshot travels every time.
- **OAuth refresh boundary** (`server/withings/refreshBoundary.ts`): marker
  fsynced (file and directory) before the request, tokens fsynced before the
  marker is removed, directory fsynced after removal. A surviving marker
  stops automatic refresh; recovery is re-authorization, never hand deletion.
- **Preflight, runtime manifest, observation, age helpers**: below.

## CLI (`scripts/o17-cutover.mjs`)

Paths come from the collector environment or `--repo-dir/--data-dir/
--secrets-dir/--outbox-dir/--tree-dir/--state-dir/--display-dir/
--snapshot-dir/--remote`. Probe commands are injectable
(`--git/--systemctl/--launchctl/--clock/--rclone/--age/--node/--python`).

```text
issue-one-shot --cutover-id ID --publication N --generation-id G --manifest-sha256 H --code-commit C
set-periodic --cutover-id ID
authorization-status
promote-display-snapshot
display-fetch --host USER@HOST --key KEY --known-hosts FILE [--timeout-ms N] [--max-bytes N]
credentials-encrypt --source DIR --output FILE (--recipient KEY | --recipient-file FILE)
credentials-decrypt --input FILE --dest DIR --identity FILE --ciphertext-sha256 H
credentials-check --source DIR [--current collector-current.json]
preflight --expected-commit C [--expect-guard 0|1] [--expect-authorization none|one-shot|periodic|any]
          [--expect-outbox empty|any] [--expect-secrets present|empty] [--expect-units stopped|any]
          [--launchd-label LABEL --launchd-domain DOMAIN] [--skip-drive]
          [--min-free-bytes N] [--runtime-manifest FILE]
runtime-manifest [--role collector|display-only] [--lockfile P] [--artifact-root P] [--units a,b] [--plists a,b] [--env-file P]
verify-runtime-manifest --runtime-manifest FILE [--role collector|display-only]
observe-collection | observe-drive | observe-display
```

Preflight reports commit, work tree, unit/timer (or launchd) state, guard
(including the sync unit's effective environment), outbox, local pointer,
disk, clock sync, Drive reachability, OAuth marker/lock/pending as refusal
flags, authorization, secrets names/modes only, and optionally the runtime
manifest. Defaults describe the pre-cutover stage (guard 0, stopped units,
empty outbox, no authorization, two 0600 secret files); later stages pass the
`--expect-*` flags. An unresolved publish plan is never acceptable.

The runtime manifest pins role, checkout absolute path, commit, lockfile hash,
build artifacts, Node/rclone/age versions, unit/plist files (name drop-ins in
`--units` too) and an allowlisted effective environment. The role comes from
`--role` or `SLEEP_COMPASS_ROLE` (absent means collector, unknown fails, a
conflict fails); only an explicitly display-only machine may record rclone
absent (`null`, and only when no rclone candidate exists at all), while age
and Node are always required. Verification recomputes the role from the
invocation, never from the manifest, so a role edit or a substituted absent
rclone is a mismatch; pass the intended `--role` when verifying, including
in preflight. Manifests generated before the role field fail verification
and are regenerated. It is generated on the machine that will run the code,
saved by the operator, and re-verified in preflight; a configured commit
string alone pins nothing.

Observation is three commands on purpose: collection (sync state/times,
marker/pending, outbox/plan), Drive (remote pointer tuple), display (active
tuple and freshness age). A green one never implies the others.

## Tailnet key and forced command (machine-side setup)

yui creates a dedicated Ed25519 key used for nothing else. nashiri has a
dedicated OS user whose only access is the snapshot root: the root is setgid
to a group that user and the publisher share, the publisher unit sets
`SLEEP_COMPASS_DISPLAY_SNAPSHOT_GROUP_READABLE=1` (directories 2750, files
0640; default is owner-only). In that mode promotion takes the group from
the snapshot root, sets group and mode explicitly on the root, every
directory, copied file and `record.json` (copyFile alone preserves the
source group), and verifies the whole tree -- an existing destination too,
without silently repairing it -- before `current` moves. The collector,
secrets and canon tree stay
unreadable to that user. Tailnet ACL and a pinned SSH host key complete it.

```text
restrict,command="/home/nashiri/sleep-compass/node/bin/node /home/nashiri/sleep-compass/repo/scripts/o17-cutover/display-snapshot-forced-command.mjs /home/nashiri/sleep-compass/collector/display-snapshots" ssh-ed25519 AAAA... sleep-compass-display
```

`restrict` removes shell-adjacent features, forwarding and PTY; the forced
command ignores any client path.
No shipped file depends on an executable bit: systemd units and this forced
command invoke the Node interpreter explicitly, the transport is started
with `python3`, and a yui display-update LaunchAgent must do the same
(`ProgramArguments`: the node binary, then the script path), never the
script alone. Verify on the machine that the key cannot
get a shell, forward a port, or read collector/secrets.

## age credential transfer (both directions are the same commands)

The receiving side makes the age key in its 0700 secrets area; only the public
recipient travels, its fingerprint checked over a trusted path. Encrypt
streams tar of exactly `config.env` + `tokens.json` (plain ustar only; an
exact-allowed archive never carries a pax header) straight into age — no
plaintext temporary on disk — to a new 0600 ciphertext and prints its SHA-256
and size. That hash is checked over a path independent of the ciphertext.
Decrypt verifies the hash before age runs, strict-extracts exactly the two
files into 0700 staging under the destination parent (0600 files), and
installs with no-clobber semantics; an existing destination stops it.
`credentials-check` then reports key presence, token shape and account match
as booleans only. Marker/lock files never travel; their presence stops the
cutover instead. Reverse transfer: the other side's key, same commands,
rehearsed with synthetic files before it is ever needed.

## Pre-cutover manual preservation (no deletion anywhere)

Three different things, recorded separately with provenance and digest:

1. **Drive publication 1, verified.** Read-only fetch of the canon to a fresh
   directory, restore with publication/generation/manifest pins from the
   Phase 0/1 record, compare counts and hashes. This is the canon as first
   published, not current production.
2. **Legacy archive.** The Apple Health legacy tarball and its `.sha256`
   sidecar in Drive: read back, hash against the Phase 0/1 record. It is an
   archive, never a restore source for the collector.
3. **yui final capture, local preservation.** On cutover day, after sync is
   stopped and idle is proven, the capture bundle (current, status,
   source-selection, referenced raw, snapshot) is kept locally under a dated
   0700 directory with a file list and SHA-256 manifest of the bundle, before
   and independently of publishing it as the next publication. If publish
   fails, this bundle is the evidence and the retry source; it is not
   recaptured from a changed machine.

Record for each: what it is, where it sits, when captured, from which commit,
counts, and the digest that was verified. Cleanup of any of them is a later,
separate permission.

## Cutover record template

```text
Cutover ID:            Date (JST):
Cutover commit:        Runtime manifest SHA-256 (nashiri / yui):
Permission scope:      (what was permitted, what was not)
Publication 1 verified:  generation / manifest SHA-256 / counts / pass-fail
Legacy archive verified: bytes / SHA-256 / pass-fail
yui API display-only:    time / rescan 409 / no sync process / pass-fail
yui sync stopped:        time / LaunchAgent disabled / pending-marker-lock absent / 8789 free
Final capture preserved: path label / bundle manifest SHA-256 / counts
Published canon:         publication / generation / manifest SHA-256 / status revision / Drive read-back
nashiri collector:       restored tuple / verify counts
yui display:             active tuple / healthz / rescan 409
Credentials:             ciphertext SHA-256 / two files 0600 / format+account booleans / yui originals retired to 0700
Final preflight:         time / all checks ok (attach JSON)
One-shot:                issued time / consumed time / sync result code
Publish + display:       Drive tuple / snapshot / yui active tuple / healthz
Periodic:                set-periodic time / timer enabled / first timer tick observed
Observation owner/contact, thresholds:
Failures and stops:      (stage, fixed error code, what was left untouched)
Not done:                (deletions, reboots, Tunnel, retention — as applicable)
```

Times, commit, publication, generation, hashes, counts and pass/fail only.

## Left for the machine agent (not run locally)

Synthetic Drive prefix, never the production canon. Use a throwaway prefix
and a synthetic bundle (the test fixtures show the shape); guard 1 only in
this shell, units untouched:

```sh
export SLEEP_COMPASS_COLLECTOR_ENABLED=1
export SLEEP_COMPASS_DRIVE_REMOTE='gdrive:Sleep Compass O-17 Synthetic <date>'
# generation deploy, then an unchanged-sync status-only deploy, then recovery:
node scripts/o17-collector.mjs capture
node scripts/o17-collector.mjs publish            # generation, pointer last
node scripts/o17-cutover.mjs observe-drive        # tuple must match local
# (record fresh status-latest via a synthetic unchanged sync, or the fixture)
node scripts/o17-collector.mjs publish            # status-only, revision +1
node scripts/o17-cutover.mjs observe-drive
# recovery: interrupt a deploy after the plan exists (kill the publish),
# confirm sync refuses with publish-recovery-required, run publish again and
# confirm the same planned tuple lands exactly once.
python3 scripts/o17-canon/rclone_transport.py read-pointer --remote "$SLEEP_COMPASS_DRIVE_REMOTE"
```

systemd sandbox display-update, synthetic or read-only path, timer still
disabled:

```sh
systemd-analyze verify /etc/systemd/system/sleep-compass-*.service /etc/systemd/system/sleep-compass-*.timer
sudo systemd-run --unit=sleep-compass-display-sandbox-test --wait --collect \
  -p User=nashiri -p ProtectSystem=strict -p ProtectHome=read-only -p PrivateTmp=true \
  -p ReadWritePaths=/home/nashiri/sleep-compass/display \
  -p InaccessiblePaths='-/home/nashiri/sleep-compass/secrets -/home/nashiri/sleep-compass/collector' \
  --setenv=HOME=/home/nashiri --setenv=SLEEP_COMPASS_COLLECTOR_ENABLED=0 \
  /home/nashiri/sleep-compass/node/bin/node \
  /home/nashiri/sleep-compass/repo/scripts/o17-collector.mjs display-update --tree <synthetic-tree>
```

Then the real unit once by hand if permitted, timers still disabled, and
confirm `active` and the display state tuple. Also unproven until the
machines: real tailnet SSH fetch, launchd display-update, age on yui/nashiri,
reboot recovery, and any real Withings sync.
