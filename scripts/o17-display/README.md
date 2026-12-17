# O-17 display updater (candidate, not deployed)

`scripts/o17-display.mjs update` builds the nashiri display copy from the
snapshot the publisher promoted after the Drive read-back verification.
It reads only that snapshot root and writes only its display root: no
Drive credential, no collector work area, no secret, and nothing flows
back to the collector. The yui tailnet path keeps the older
`updateDisplay`; this entrance exists because that one rewrites
marker/status inside the active generation and never re-verifies a
same-tuple active.

## Tuple and acceptance

From the publisher code, not from ID shapes: `publication` (>= 1, +1 only
when the generation changes), `generationId` (`gen-<revision>-<contentHash>`,
no order), `manifestSha256`, `statusRevision` (previous + 1 on every
publish, across publications; never resets; legacy 0), `statusSha256`,
plus `pointerSha256` from the snapshot record.

| Input | Action |
|---|---|
| same tuple, same pointer, active verifies | no change (`lastPromotedAt` does not move) |
| same tuple, different pointer or content | conflict, stop, active untouched |
| same generation, statusRevision advances | new immutable generation, switch |
| older publication, or any lower statusRevision | rollback, refused |
| new publication | accepted only with a higher statusRevision, as this publisher always produces |
| record / pointer / manifest disagreement | refused by snapshot verification |
| intentional return to a past canon generation | manual recovery, below |

Manual recovery to a past generation is deliberately not a flag: stop
the updater and its timer, verify the Drive pointer and full graph of
the generation being restored, move the display `state.json` aside
(never edit the accepted floor in place while a timer can run), point
the snapshot root at the verified generation, run the updater once by
hand, check the served tuple, then re-enable. The same shape covers a
lost publish plan: the local pointer moves before the Drive deploy
(immutable files verified first, pointer last), so a plan lost in that
window leaves the local tree ahead of Drive and the publisher stops
safely (`unexpected-remote-pointer`, nothing written); a plan lost after
a committed deploy republishes the same generation as a status advance.
Drive ahead of the local tree needs a lost or rolled-back local tree.
Recovery in every case
is manual -- fetch the Drive canon to a staging tree, verify pointer
and graph, reconcile the local tree, outbox and statusRevision against
it, and only then resume. No automatic rediscovery is implemented.

## Generations, retention, capacity

Every accepted tuple is a new directory under `generations/`, verified
whole (hash list in `o17-display.json`) before `active` switches by
atomic symlink rename. A same-tuple active is re-hashed every run and
rebuilt under a fresh name when broken. Retention is active plus 3
completed generations; deletion is confined to format-matching
directories in this root, never active, and only past a one-hour age
guard, so a request that pinned a generation by realpath is finished
long before. Snapshot generations on the collector side are still never
deleted by any code; their retention is a separate decision, and the
updater never deletes collector-side anything. Before building, free
bytes must cover one staging copy plus a 5 GiB reserve (inodes too), or
the update is given up with `display-capacity` and active untouched.

`state.json` separates `lastCheckOkAt`, `lastPromotedAt`, the active
tuple, `lagging`, and `monitor`: sync state/error, last sync attempt and
success, consecutive sync failures (collector ledger, below), last
publish promotion, and the snapshot and display tuples side by side.

## Sync failure visibility

The collector runner keeps `stateDir/sync-monitor.json` (attempt,
success, consecutive failures; pre-flight refusals are not attempts) and
embeds it in the published status as `o17Monitor`. A failed sync also
writes a status-only `status-latest.json`, but only when no bundle or
earlier status is unpublished and the canon pointer already holds
exactly the committed current -- a failure never steps on unpublished
success; it is delivered by the next tick instead.

## API

`loadSelectedData` resolves the data root once per request, so selection,
current, snapshot and status come from one immutable generation.
Display-only serves only the Withings display copy (fixed-code 503
otherwise, no legacy store, watch directory, paths or exception
messages); the only update route, `POST /api/rescan`, already returned
409 before any data access. `SLEEP_COMPASS_BOOT_ID`, when set for a
cutover check, makes healthz echo that identifier and the caller's
`x-sleep-compass-request-id` and log the pair without a body; unset, it
adds nothing.

Unit templates: `deploy/systemd/display/` (not installed, not enabled).
