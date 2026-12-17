# O-17 display unit templates (candidate -- do not install or enable yet)

Templates for the nashiri display side, prepared in stage A and corrected
after the stage A machine dummy test (2026-12-17). Nothing here is
installed or enabled; the real units are proven in stage B (permission
table, newly generated generations, cold start).

Three UIDs, created on the machine in stage A: `sc-updater` (snapshot
read-only via a bind outside the collector tree, display data read/write),
`sc-api` (API 127.0.0.1:8788 display-only plus Web loopback:5180, display
parent read-only, never the resolved generation), `sc-tunnel`
(cloudflared, token file only, `--protocol quic`). `sc-display-data` is
the shared group `sc-updater` writes and `sc-api` reads; `sc-tunnel` is
not in it. `sc-snapshot` reaches the updater only through the unit's
`SupplementaryGroups=`, not the passwd database.

What the dummy test proved, and what changed:

- `InaccessiblePaths=` is gone from all four services. `ProtectHome=tmpfs`
  hides `/home`, `/root` and `/run/user`, so listing unbound paths there
  failed namespace setup with `226/NAMESPACE` in all four. No `-` prefix
  to silence it: the explicit binds are the only `/home` content in each
  namespace, and stage B probes unbound known-existing host paths as
  ENOENT, not merely EACCES. `ProtectSystem=strict` still leaves `/var`
  and most of `/run` readable where DAC permits; nothing of ours lives
  there except the updater's snapshot bind. That bind leaves an empty
  root-owned `/run/sleep-compass/snapshots` mount point on the host, so
  the other units see an empty directory, never snapshot content
  (re-tested in A). systemd mounts these binds `nosuid`; `display-data`
  and the snapshot bind are also `noexec`.
- The updater alone has `RestrictSUIDSGID=false`: its code chmods the
  display root and every generation directory to 2750, which `true`
  rejects. `NoNewPrivileges` and the empty capability set stay, the other
  three units keep `true`, and `display-data` is `NoExecPaths=` in the
  units that bind it. The operator never executes or sources anything
  from `display-data` either.
- A bind bypasses parent traverse, not DAC on the bound root and contents:
  the collector's `repo` (0770), `node` and old `display` (0750, all
  `nashiri:nashiri`) are unreadable to the new UIDs. The design below
  therefore uses new roots only and changes no collector mode or ACL.
- cloudflared 2026.12.0 (same build as yui) is at `/usr/local/bin`, no
  default service or config. The tunnel unit pins the metrics/diagnostics
  listener to `127.0.0.1:20241`, turns in-depth diagnostics off and pins
  `--loglevel info`; a taken 20241 aborts startup instead of drifting to
  a random port, so stage D checks the port free before and owned by the
  connector after. The listener stays out of tunnel ingress.

## Stage B permission design (decided in A, applied in B)

New roots only. The collector checkout, its Node, the old `display/`,
collector ACLs and modes are not touched for display access; the
collector checkout update itself (sync-monitor code) is its own recorded
B step with its own rollback, and the display never depends on it.

```text
/home/nashiri/sleep-compass/
  display-releases/            0750 nashiri:sc-display-data
    <full-commit>/             one release, never rebuilt in place
      repo/                    archive export of the pinned commit
                               (no .git, no .env.local), npm ci, build, tests
      node/                    own copy of official Node v22.23.1
      RELEASE.md               commit, lockfile SHA-256, Node version and
                               binary SHA-256, tsx version, dist aggregate
                               hash, built/tested times
  display-data/                2750 sc-updater:sc-display-data, created empty
  tunnel/                      0700 sc-tunnel:sc-tunnel (stage D), token 0600
```

- Release: built by the operator, then frozen after `npm ci`, build and
  tests -- `chgrp -R sc-display-data`, directories 0750, files 0640,
  files that were executable 0750, owner stays `nashiri`, no ACLs, mode
  changes applied without following symlinks. `.bin` targets and other
  runtime symlinks must resolve inside the release or to intended system
  paths. The Node binary SHA-256 is verified against the collector's
  known hash; the collector's Node is untouched. Display UIDs can modify
  neither code, dependencies nor their parents (group has no write, and
  the binds are read-only). Keep old and new releases; pruning older ones
  is a separate decision.
- Units pin the explicit `<full-commit>` path -- no `current` symlink, so
  the 15-minute updater timer can never silently pick up a flipped
  release. At install, validate one full commit ID against `RELEASE.md`,
  render the three Node units together from these templates by
  substituting `__COMMIT__`, and reject any leftover placeholder and any
  legacy `sleep-compass/repo`, `sleep-compass/node` or
  `sleep-compass/display/` path in binds, `WorkingDirectory`, `PATH`,
  environment or `ExecStart`.
- `display-data`: the updater owns the root because its code chmods the
  root itself to 2750; setgid keeps `sc-display-data` on generations,
  the code sets directories 2750 and files 0640, `sc-api` reads via the
  group. The stale old `display/` stays `nashiri:nashiri` 0750, unbound
  everywhere; its cleanup is a later separate permission.
- Snapshot: unchanged. Updater-only read-only bind of the snapshot root
  (2750 `nashiri:sc-snapshot`, files 0640) to `/run/sleep-compass/snapshots`.
  B proves newly generated generations keep those modes.

## Stage B order (activation and rollback)

A disabled unit can still start via `OnSuccess=` or a timer, so triggers
come last:

1. Create the roots; build, test and freeze the release. Check the
   effective publish unit for any `OnSuccess=` before installing anything.
2. Render and `systemd-analyze verify` the units; install them disabled,
   with no publish hook and no timer yet.
3. Permission table inside the real units: exact mounted destinations,
   `WorkingDirectory` reachable as the service UID, unbound paths ENOENT,
   no unexpected submounts, write refusals, and the updater creating,
   chmodding and renaming a generation through its writable bind.
4. Cold start with the actual entry points (frozen binds, service UIDs,
   `HOME=/nonexistent`, cold private tmp): a manual updater run from the
   empty display root, API serving the new `active/server-data`, a Web
   asset plus a proxied API response, then a second generation promoted
   while the API stays up and served without a restart. This is where
   tsx, native loads and cache writes are proven; a dummy probe does not.
5. Only after acceptance: enable the 15-minute timer and add the publish
   `OnSuccess=` drop-in. The updater oneshot is also the boot
   reconciliation (`WantedBy=multi-user.target`; the API only orders
   after it, so a failed reconciliation still serves the last verified
   active).

Release update later: build the new release beside the old, quiesce the
updater triggers and let any in-flight update finish, install the unit
set and `daemon-reload`, run the pinned updater and check its result
before restarting API and Web (`After=` alone permits API startup after a
failed updater, and restarting the readers first can pair a new reader
with an old generation). Preserve the previous active generation through
acceptance and record how to restore it, or prove the old updater can
regenerate it; rollback needs the old unit set and a compatible verified
generation.

B rollback: remove the publish hook and reload first, stop the timer,
then stop the display services. The new roots can stay in place; the
collector never depended on them.

`IPAddressAllow=localhost` on API/Web is a template choice to verify in B
(loopback bind is the requirement; co-resident processes are trusted for
display data by decision, so this is not an authorization boundary).
