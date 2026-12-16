# Sleep Compass systemd units (O-17 Phase 2)

**Do not enable these in Phase 2.** They are the shadow's units: installed
so their paths, environment and hardening can be checked, with
`SLEEP_COMPASS_COLLECTOR_ENABLED=0` in every one, no credentials anywhere,
and both timers left disabled. Enabling a timer, and flipping the guard to
`1`, are later phases with their own permission.

No API, Web or Tunnel unit exists here. Those are Phase 4/5.

## Layout they assume

```text
/home/nashiri/sleep-compass/
  node/bin/node        Node 22系, put here by the machine-side install
  repo/                git checkout, dependencies installed (tsx needed)
  collector/
    server-data/       restored collector state (HEALTH_IMPORT_DATA_DIR)
    outbox/
    canon-tree/        publisher's local canon tree, fetched from Drive
  display/
  secrets/withings/    empty in Phase 2; 0700
```

Create `collector/`, `display/` and `secrets/` (owned by `nashiri`,
`secrets/` 0700, empty private directories suffice in Phase 2) before
starting anything: `ReadWritePaths` on a missing directory fails the unit's
namespace setup before Node runs, guard or no guard. `~/.config/rclone`
must exist too (it holds the existing `gdrive:` remote; the publish and
display units pin `RCLONE_CONFIG` to it).

| Unit | Does | Writes | Cannot see |
|---|---|---|---|
| `sleep-compass-sync.service` | collector sync, then publish on success | `collector/`, `secrets/` | — |
| `sleep-compass-sync.timer` | `*:0/10`, `Persistent=false` | | |
| `sleep-compass-publish.service` | canon publish + rclone deploy | `collector/`, rclone config | `secrets/`, `display/` |
| `sleep-compass-display-update.service` | fetch canon, update display copy | `display/`, rclone config | `secrets/`, `collector/` |
| `sleep-compass-display-update.timer` | `*:5/10`, `Persistent=false` | | |

Secrets are the sync's alone: it is the only unit with
`SLEEP_COMPASS_WITHINGS_SECRETS_DIR`, and the other two have `secrets/` in
`InaccessiblePaths`. The rclone config directory is writable for publish
and display because a Drive token refresh rewrites it. `ProtectSystem=
strict`, `ProtectHome=read-only` with the `ReadWritePaths` above,
`NoNewPrivileges`, `PrivateTmp`, `PrivateDevices`, empty
`CapabilityBoundingSet`, `UMask=0077`; `MemoryDenyWriteExecute` is absent
on purpose, Node's JIT needs it off. `Persistent=false`: missed ticks are
skipped, not replayed — the next scheduled tick syncs everything since the
cursor.

Publish has no timer of its own: the sync unit starts it on success **and**
on failure, so an outbox-full or Withings-outage sync cannot be the reason
a queued bundle never gets its publish attempt after Drive returns.

## Installing (Phase 2 check only)

```sh
sudo cp deploy/systemd/sleep-compass-*.service deploy/systemd/sleep-compass-*.timer /etc/systemd/system/
sudo systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/sleep-compass-sync.service
systemctl list-timers 'sleep-compass-*'   # must stay empty in Phase 2
```

Starting `sleep-compass-sync.service` by hand in Phase 2 is a valid check
of the guard: it must fail with `collector-disabled` and create nothing.
The shadow's real checks are hand-run and read-only or local:

```sh
cd /home/nashiri/sleep-compass/repo
export HEALTH_IMPORT_DATA_DIR=/home/nashiri/sleep-compass/collector/server-data
export SLEEP_COMPASS_OUTBOX_DIR=/home/nashiri/sleep-compass/collector/outbox
export SLEEP_COMPASS_CANON_TREE_DIR=/home/nashiri/sleep-compass/collector/canon-tree
export SLEEP_COMPASS_DISPLAY_DIR=/home/nashiri/sleep-compass/display
export SLEEP_COMPASS_COLLECTOR_NAME=nashiri
/home/nashiri/sleep-compass/node/bin/node scripts/o17-collector.mjs verify
/home/nashiri/sleep-compass/node/bin/node scripts/o17-collector.mjs retention-dry-run
/home/nashiri/sleep-compass/node/bin/node scripts/o17-collector.mjs capture --outbox-dir /home/nashiri/sleep-compass/collector/outbox-shadow
/home/nashiri/sleep-compass/node/bin/node scripts/o17-collector.mjs publish --dry-run --outbox-dir /home/nashiri/sleep-compass/collector/outbox-shadow
```

`capture` of the restored state plus `publish --dry-run` against the
fetched canon tree should report the same generation, zero new files, and
`wouldReject: "generation-conflict"` — the immutable manifest pins the
original collector and commit, which is exactly why the shadow bundle goes
in `outbox-shadow`, never the production queue. That is the Phase 2
publisher proof; no Drive write is involved.

## Later, when a phase permits it

The guard is flipped by drop-in, never by editing these files in place, so
the shipped default stays `0`:

```sh
# /etc/systemd/system/sleep-compass-sync.service.d/enabled.conf
# (and the same for sleep-compass-publish.service)
[Service]
Environment=SLEEP_COMPASS_COLLECTOR_ENABLED=1
```

That, the credentials and `systemctl enable --now` of a timer all belong to
the cutover phase and its checklist, not to this directory.

Phase 3 pre-work (code only, guard still 0, timers still disabled): the sync unit requires sync authorization and can read the Drive pointer, the publish unit promotes the display snapshot. See `scripts/o17-cutover/README.md`.
