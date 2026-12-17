# O-17 display unit templates (candidate -- do not install or enable yet)

Templates for the nashiri display side, prepared in stage A. Nothing
here is installed, enabled or proven on the real machine; UID names,
groups, ACLs, parent-directory permissions and the mount settings are
confirmed with the machine-side work and proven inside the real units
in stage B (permission table, newly generated generations, cold start).

Three UIDs: `sc-updater` (snapshot read-only via a bind outside the
collector tree, display read/write), `sc-api` (API 127.0.0.1:8788
display-only plus Web loopback:5180, display parent read-only, never the
resolved generation), `sc-tunnel` (cloudflared, token file only,
`--protocol quic`). The existing `sc-display` user and `sc-snapshot`
group relationship is part of the B check; the display root needs a
shared group (setgid) that `sc-updater` writes and `sc-api` reads.

The updater oneshot is also the boot reconciliation (`WantedBy=
multi-user.target`; the API only orders after it). The 15-minute timer
is insurance; the normal chain is a B-stage `OnSuccess=` drop-in on the
publish unit, which is deliberately not part of this candidate because
stage A does not touch the running collector. `IPAddressAllow=localhost`
on API/Web is a template choice to verify in B (loopback bind is the
requirement; co-resident processes are trusted for display data by
decision, so this is not an authorization boundary).

Paths follow the collector layout under `/home/nashiri/sleep-compass`.
The shared checkout is a common fault point: keep the old and new
release directories, record commit, lockfile, Node, tsx and dist per
release, and never swap dependencies in the running checkout. Display
UIDs must not be able to modify code, dependencies or their parents.
cloudflared version, binary path, config search, default service and
auto-update are machine-side A items; `--no-autoupdate` here assumes the
installed build accepts it.
