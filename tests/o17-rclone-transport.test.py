#!/usr/bin/env python3
"""O-17 rclone transport tests, against a fake rclone over a local dir.

No Drive, no network, no real data: the fake implements lsjson / copy /
copyto / cat with rclone's exit codes (3 = not found), --immutable,
--exclude, --hash and --show-ids, logs every invocation so write order
can be asserted, and puts a marker in its stderr that must never leak
through the transport. Run: python3 tests/o17-rclone-transport.test.py
"""

import base64
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TRANSPORT = ROOT / "scripts" / "o17-canon" / "rclone_transport.py"
REMOTE = "gdrive:Sleep Compass"
POINTER = "canon/withings/current.json"
LEGACY_STATUS = "canon/withings/status.json"
GENERATION = f"gen-r1-{'a' * 64}"
MANIFEST = f"canon/withings/generations/gen-r1-{'a' * 64}/manifest.json"

FAKE_RCLONE = r'''#!/usr/bin/env python3
import fnmatch, hashlib, json, os, shutil, sys
from pathlib import Path

def fail(code):
    sys.stderr.write("FAKE-SECRET-STDERR account and path detail\n")
    return code

def resolve(spec):
    if spec.startswith("gdrive:"):
        return Path(os.environ["FAKE_RCLONE_ROOT"]) / spec[7:].lstrip("/")
    return Path(spec)

def entry(path, rel, with_hash, show_ids):
    is_dir = path.is_dir()
    out = {"Path": rel, "Name": path.name, "IsDir": is_dir,
           "Size": -1 if is_dir else path.stat().st_size}
    if show_ids:
        out["ID"] = "id-" + hashlib.sha256(str(path).encode()).hexdigest()[:16]
    if with_hash and not is_dir and not os.environ.get("FAKE_RCLONE_OMIT_HASHES"):
        out["Hashes"] = {"md5": hashlib.md5(path.read_bytes()).hexdigest()}
    return out

def main(argv):
    log = os.environ.get("FAKE_RCLONE_LOG")
    if log:
        with open(log, "a") as handle:
            handle.write(json.dumps(argv) + "\n")
    command, positional, excludes, flags = argv[0], [], [], set()
    i = 1
    included = None
    while i < len(argv):
        arg = argv[i]
        if arg == "--exclude":
            excludes.append(argv[i + 1]); i += 2
        elif arg == "--files-from-raw":
            included = set(Path(argv[i + 1]).read_text().splitlines()); i += 2
        elif arg in ("--transfers", "--checkers"):
            i += 2
        elif arg.startswith("--"):
            flags.add(arg); i += 1
        else:
            positional.append(arg); i += 1

    if command == "lsjson":
        if os.environ.get("FAKE_RCLONE_FAIL_LSJSON"):
            return fail(int(os.environ["FAKE_RCLONE_FAIL_LSJSON"]))
        target = resolve(positional[0])
        if not target.exists():
            return fail(3)
        with_hash, show_ids = "--hash" in flags, True
        if "--stat" in flags:
            print(json.dumps(entry(target, target.name, with_hash, show_ids)))
            return 0
        if target.is_file():
            entries = [entry(target, target.name, with_hash, show_ids)]
        elif "--recursive" in flags:
            entries = [entry(p, p.relative_to(target).as_posix(), with_hash, show_ids)
                       for p in sorted(target.rglob("*"))]
        else:
            entries = [entry(p, p.name, with_hash, show_ids)
                       for p in sorted(target.iterdir())]
        duplicate = os.environ.get("FAKE_RCLONE_DUPLICATE_PATH")
        for item in list(entries):
            if duplicate and item["Path"] == duplicate:
                entries.append({**item, "ID": item.get("ID", "id") + "-dup"})
        print(json.dumps(entries))
        return 0

    if command == "copy":
        source, dest = resolve(positional[0]), resolve(positional[1])
        if not source.is_dir():
            return fail(3)
        dest.mkdir(parents=True, exist_ok=True)
        for path in sorted(source.rglob("*")):
            if not path.is_file():
                continue
            rel = path.relative_to(source).as_posix()
            if included is not None and rel not in included:
                continue
            if any(fnmatch.fnmatch(rel, p.lstrip("/")) for p in excludes):
                continue
            target = dest / rel
            if target.exists():
                if target.read_bytes() == path.read_bytes():
                    continue
                if "--immutable" in flags:
                    return fail(7)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
        return 0

    if command == "copyto":
        source, dest = resolve(positional[0]), resolve(positional[1])
        if not source.is_file():
            return fail(4)
        if dest.exists():
            if dest.read_bytes() == source.read_bytes():
                return 0
            if "--immutable" in flags:
                return fail(7)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, dest)
        return 0

    if command == "cat":
        source = resolve(positional[0])
        if not source.is_file():
            return fail(4)
        with open(source, "rb") as handle:
            shutil.copyfileobj(handle, sys.stdout.buffer)
        return 0

    return fail(2)

sys.exit(main(sys.argv[1:]))
'''


class RcloneTransportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.drive = self.base / "drive"          # what 'gdrive:' maps to
        self.remote_dir = self.drive / "Sleep Compass"
        self.log = self.base / "rclone.log"
        self.fake = self.base / "fake-rclone"
        self.fake.write_text(FAKE_RCLONE)
        self.fake.chmod(0o755)

    def run_transport(self, *args, expect=0, env_extra=None):
        env = {**os.environ, "SLEEP_COMPASS_COLLECTOR_ENABLED": "1",
               "FAKE_RCLONE_ROOT": str(self.drive),
               "FAKE_RCLONE_LOG": str(self.log), **(env_extra or {})}
        done = subprocess.run(
            [sys.executable, str(TRANSPORT), *args, "--rclone", str(self.fake)],
            capture_output=True, text=True, env=env)
        self.assertNotIn("FAKE-SECRET-STDERR", done.stdout + done.stderr)
        self.assertEqual(done.returncode, expect, done.stdout + done.stderr)
        return json.loads(done.stdout if expect == 0 else done.stderr)

    def invocations(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def clear_log(self):
        self.log.unlink(missing_ok=True)

    def make_tree(self):
        tree = self.base / "tree"
        files = {
            f"canon/withings/objects/sha256/ab/ab{'c' * 62}.json.gz":
                b"\x1f\x8b synthetic gzip \x00\xff\n",
            "canon/withings/snapshots/snap-1/manifest.json":
                b'{\n  "snapshotId": "snap-1"\n}\n',
            "canon/withings/snapshots/snap-1/complete.json":
                b'{"snapshotId":"snap-1"}\n',
            MANIFEST: b'{\n  "generationId": "gen-r1"\n}\n',
            MANIFEST.replace("manifest.json", "current.json"):
                b'{"revision": "r1"}\n',
            "canon/withings/checkpoints/2026/12/2026-12-16T00-00-00-000Z-r1.json.gz":
                b"\x1f\x8b checkpoint\n",
        }
        def ref(path):
            return {"path": path, "sha256": hashlib.sha256(files[path]).hexdigest(),
                    "bytes": len(files[path])}
        checkpoint = next(p for p in files if "/checkpoints/" in p)
        raw = next(p for p in files if "/objects/" in p)
        files[MANIFEST] = json.dumps({"generationId": GENERATION, "checkpoint": ref(checkpoint),
            "snapshot": [ref(p) for p in files if "/snapshots/" in p],
            "stateFiles": [ref(MANIFEST.replace("manifest.json", "current.json"))],
            "raw": [{"path": raw, "gzipBytes": len(files[raw]), "gzipSha256": ref(raw)["sha256"]}]
        }).encode()
        for rel, data in files.items():
            path = tree / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        files.update(self.make_status(tree))
        return tree, files

    def make_status(self, tree, revision=1):
        status = json.dumps({"publication": 1, "generationId": GENERATION,
                             "statusRevision": revision, "sync": {"state": "ready"}}).encode()
        digest = hashlib.sha256(status).hexdigest()
        path = f"canon/withings/statuses/{GENERATION}/{revision}-{digest}.json"
        pointer = json.dumps({"publication": 1, "generationId": GENERATION,
            "manifestPath": MANIFEST, "manifestSha256": hashlib.sha256((tree / MANIFEST).read_bytes()).hexdigest(),
            "statusRevision": revision, "statusPath": path, "statusSha256": digest,
        }, indent=4).encode()
        (tree / path).parent.mkdir(parents=True, exist_ok=True)
        (tree / path).write_bytes(status)
        (tree / POINTER).write_bytes(pointer)
        return {POINTER: pointer, path: status}

    def deploy(self, tree, old=None, **kwargs):
        data = (tree / POINTER).read_bytes()
        planned = self.tuple(data)
        plan = self.base / "plan.json"
        plan.write_text(json.dumps({"expectedOld": old, "planned": {
            **planned, "pointerBase64": base64.b64encode(data).decode()}}))
        return self.run_transport("deploy", "--tree", str(tree),
                                  "--plan", str(plan), "--remote", REMOTE, **kwargs)

    @staticmethod
    def tuple(data):
        return {**json.loads(data), "pointerSha256": hashlib.sha256(data).hexdigest()}

    @staticmethod
    def read_tree(root):
        return {p.relative_to(root).as_posix(): p.read_bytes()
                for p in sorted(root.rglob("*")) if p.is_file()}

    def test_deploy_to_missing_remote_and_fetch_round_trip(self):
        tree, files = self.make_tree()
        summary = self.deploy(tree)
        self.assertFalse(summary["remoteExisted"])
        self.assertEqual(summary["immutableFiles"], len(files) - 1)
        self.assertEqual(summary["immutableAlreadyPresent"], 0)
        self.assertEqual(summary["files"], len(files))
        self.assertEqual(summary["bytes"], sum(len(d) for d in files.values()))
        self.assertTrue(summary["rootId"])
        self.assertEqual(summary["manifest"]["path"], MANIFEST)
        self.assertTrue(summary["manifest"]["id"])
        self.assertEqual(summary["manifest"]["sha256"],
                         hashlib.sha256(files[MANIFEST]).hexdigest())
        self.assertEqual(summary["pointer"]["sha256"],
                         hashlib.sha256(files[POINTER]).hexdigest())
        self.assertTrue(summary["pointer"]["id"] and summary["status"]["sha256"])
        self.assertEqual(self.read_tree(self.remote_dir), files)

        dest = self.base / "fetched"
        fetched = self.run_transport("fetch", "--remote", REMOTE,
                                     "--dest", str(dest))
        self.assertEqual(fetched["files"], len(files))
        self.assertEqual(fetched["bytes"], summary["bytes"])
        self.assertEqual(self.read_tree(dest), files)
        again = self.run_transport("fetch", "--remote", REMOTE,
                                   "--dest", str(dest), expect=1)
        self.assertEqual(again["error"], "destination-exists")

    def test_pointer_and_status_go_last(self):
        tree, _ = self.make_tree()
        self.deploy(tree)
        calls = self.invocations()
        self.assertTrue(all(c[0] in ("lsjson", "copy", "copyto", "cat")
                            for c in calls))  # no sync, delete or purge, ever

        def index(predicate, start=0):
            return next(i for i in range(start, len(calls)) if predicate(calls[i]))

        bulk = index(lambda c: c[0] == "copy")
        self.assertIn("--immutable", calls[bulk])
        self.assertIn("--checksum", calls[bulk])
        self.assertIn("--files-from-raw", calls[bulk])
        relist = index(lambda c: c[0] == "lsjson" and "--recursive" in c, bulk + 1)
        pointer_put = index(lambda c: c[0] == "copyto"
                            and c[2].endswith(POINTER), relist + 1)
        pointer_cat = index(lambda c: c[0] == "cat"
                            and c[1].endswith(POINTER), pointer_put + 1)
        status_cat = index(lambda c: c[0] == "cat" and "/statuses/" in c[1], relist + 1)
        self.assertLess(status_cat, pointer_put)
        self.assertLess(pointer_put, pointer_cat)
        self.assertEqual([c[0] for c in calls if c[0] == "copyto"], ["copyto"])

    def test_duplicate_remote_path_stops_before_writing(self):
        tree, files = self.make_tree()
        object_path = next(p for p in files if "/objects/" in p)
        existing = self.remote_dir / object_path
        existing.parent.mkdir(parents=True)
        existing.write_bytes(files[object_path])
        env = {"FAKE_RCLONE_DUPLICATE_PATH": object_path}
        error = self.deploy(tree, expect=1, env_extra=env)
        self.assertEqual(error, {"error": "duplicate-path", "detail": object_path})
        self.assertEqual([c[0] for c in self.invocations()], ["lsjson"])

        dest = self.base / "fetched"
        error = self.run_transport("fetch", "--remote", REMOTE, "--dest",
                                   str(dest), expect=1, env_extra=env)
        self.assertEqual(error["error"], "duplicate-path")
        self.assertFalse(dest.exists())

    def test_existing_immutable_mismatch_stops_before_writing(self):
        tree, files = self.make_tree()
        object_path = next(p for p in files if "/objects/" in p)
        existing = self.remote_dir / object_path
        existing.parent.mkdir(parents=True)
        existing.write_bytes(b"x" * len(files[object_path]))  # same size, wrong MD5
        error = self.deploy(tree, expect=1)
        self.assertEqual(error, {"error": "immutable-mismatch",
                                 "detail": object_path})
        self.assertEqual([c[0] for c in self.invocations()], ["lsjson"])
        self.assertFalse((self.remote_dir / POINTER).exists())

    def test_existing_immutable_without_hash_stops(self):
        tree, files = self.make_tree()
        existing = self.remote_dir / MANIFEST
        existing.parent.mkdir(parents=True)
        existing.write_bytes(files[MANIFEST])
        error = self.deploy(tree, expect=1,
                            env_extra={"FAKE_RCLONE_OMIT_HASHES": "1"})
        self.assertEqual(error["error"], "hash-missing")
        self.assertEqual([c[0] for c in self.invocations()], ["lsjson"])

    def test_status_only_plan_preserves_publication_and_legacy_status(self):
        tree, files = self.make_tree()
        self.deploy(tree)
        old = self.tuple(files[POINTER])
        extra = self.remote_dir / LEGACY_STATUS
        extra.write_bytes(b"legacy status sentinel")
        planned = self.make_status(tree, revision=2)
        self.clear_log()
        summary = self.deploy(tree, old)
        self.assertEqual(summary["immutableAlreadyPresent"], summary["immutableFiles"] - 1)
        self.assertEqual((self.remote_dir / POINTER).read_bytes(), planned[POINTER])
        self.assertEqual(extra.read_bytes(), b"legacy status sentinel")
        readback = self.run_transport("read-pointer", "--remote", REMOTE)
        self.assertEqual(readback["pointer"]["statusRevision"], 2)
        self.assertEqual(readback["pointer"]["pointerSha256"], hashlib.sha256(planned[POINTER]).hexdigest())
        # Only the new status body is read back; existing immutables are
        # proven by the listing size+MD5, never cat-ed one by one.
        cats = [c[1] for c in self.invocations() if c[0] == "cat"]
        self.assertEqual(summary["immutableBodiesReadBack"], 1)
        self.assertTrue(all("/statuses/" in c or c.endswith(POINTER) for c in cats), cats)
        self.clear_log()
        failure = self.deploy(tree, old, expect=1)
        self.assertEqual(failure["error"], "unexpected-remote-pointer")
        self.assertFalse(any(c[0] in ("copy", "copyto") for c in self.invocations()))

    def test_missing_remote_and_other_rclone_errors_stay_distinct(self):
        dest = self.base / "fetched"
        error = self.run_transport("fetch", "--remote", REMOTE,
                                   "--dest", str(dest), expect=1)
        self.assertEqual(error, {"error": "remote-missing"})
        self.assertFalse(dest.exists())

        tree, _ = self.make_tree()
        self.clear_log()
        error = self.deploy(tree, expect=1,
                            env_extra={"FAKE_RCLONE_FAIL_LSJSON": "7"})
        self.assertEqual(error, {"error": "rclone-failed", "detail": "exit 7"})
        self.assertEqual([c[0] for c in self.invocations()], ["lsjson"])
        self.assertFalse(self.remote_dir.exists())

    def test_backup_legacy_verifies_before_sidecar_and_reruns(self):
        archive = self.base / "archive.tar.gz"
        data = b"synthetic legacy archive \x00" * 50000 + b"tail"
        archive.write_bytes(data)
        name = "legacy-2026-12-16.tar.gz"
        args = ("backup-legacy", "--file", str(archive), "--remote", REMOTE,
                "--name", name, "--work-dir", str(self.base / "work"))
        summary = self.run_transport(*args)
        digest = hashlib.sha256(data).hexdigest()
        self.assertTrue(summary["created"] and summary["sidecarCreated"])
        self.assertEqual(summary["bytes"], len(data))
        self.assertEqual(summary["sha256"], digest)
        self.assertEqual(summary["path"], f"backups/legacy/{name}")
        self.assertTrue(summary["id"] and summary["sha256Id"])
        stored = self.remote_dir / "backups" / "legacy" / name
        self.assertEqual(hashlib.sha256(stored.read_bytes()).hexdigest(), digest)
        self.assertEqual(Path(f"{stored}.sha256").read_bytes(),
                         f"{digest}  {name}\n".encode())

        copies = [c for c in self.invocations() if c[0] == "copyto"]
        self.assertEqual(len(copies), 3)
        self.assertTrue(copies[0][2].endswith(f"backups/legacy/{name}"))   # upload
        self.assertTrue(copies[1][1].endswith(f"backups/legacy/{name}"))   # read back
        self.assertTrue(copies[2][2].endswith(f"{name}.sha256"))           # sidecar last

        again = self.run_transport(*args)
        self.assertFalse(again["created"] or again["sidecarCreated"])
        self.assertEqual(again["sha256"], digest)

    def test_backup_legacy_mismatch_and_duplicate_stop(self):
        archive = self.base / "archive.tar.gz"
        archive.write_bytes(b"the real archive bytes")
        name = "legacy.tar.gz"
        stored = self.remote_dir / "backups" / "legacy" / name
        stored.parent.mkdir(parents=True)
        stored.write_bytes(b"x" * len(b"the real archive bytes"))
        args = ("backup-legacy", "--file", str(archive), "--remote", REMOTE,
                "--name", name)
        error = self.run_transport(*args, expect=1)
        self.assertEqual(error["error"], "immutable-mismatch")
        self.assertEqual([c[0] for c in self.invocations()], ["lsjson"])
        self.assertFalse(Path(f"{stored}.sha256").exists())

        self.clear_log()
        error = self.run_transport(
            *args, expect=1, env_extra={"FAKE_RCLONE_DUPLICATE_PATH": name})
        self.assertEqual(error, {"error": "duplicate-path", "detail": name})
        self.assertEqual([c[0] for c in self.invocations()], ["lsjson"])


    def test_fetch_subpath_brings_only_the_canon_subtree(self):
        tree, files = self.make_tree()
        self.deploy(tree)
        legacy = self.remote_dir / "backups" / "legacy" / "legacy.tar.gz"
        legacy.parent.mkdir(parents=True)
        legacy.write_bytes(b"large synthetic legacy archive")
        dest = self.base / "canon-only"
        fetched = self.run_transport("fetch", "--remote", REMOTE,
                                     "--dest", str(dest), "--subpath", "canon")
        self.assertEqual(fetched["subpath"], "canon")
        self.assertEqual(fetched["files"], len(files))
        # Same relative layout as the whole tree, legacy archive absent.
        self.assertEqual(self.read_tree(dest), files)
        bad = self.run_transport("fetch", "--remote", REMOTE,
                                 "--dest", str(self.base / "bad"),
                                 "--subpath", "../canon", expect=1)
        self.assertEqual(bad["error"], "invalid-path")


    def test_deploy_requires_plan_and_read_pointer_reports_absence(self):
        tree, _ = self.make_tree()
        result = self.run_transport("read-pointer", "--remote", REMOTE)
        self.assertIsNone(result["pointer"])
        failure = self.run_transport("deploy", "--tree", str(tree), "--remote", REMOTE, expect=1)
        self.assertEqual(failure["error"], "usage")
        plan = self.base / "plan.json"
        plan.write_text("{}")
        unguarded = self.run_transport(
            "deploy", "--tree", str(tree), "--remote", REMOTE, "--plan", str(plan),
            expect=1, env_extra={"SLEEP_COMPASS_COLLECTOR_ENABLED": "0"})
        self.assertEqual(unguarded["error"], "collector-disabled")


    def test_recovery_with_all_immutables_present_cats_no_immutable_body(self):
        # Killed after upload, before pointer: rerun sees every immutable
        # as existing. Listing MD5 must still pass, no body is cat-ed, and
        # the pointer lands with its own read-back.
        tree, files = self.make_tree()
        for rel, data in files.items():
            if rel == POINTER:
                continue
            path = self.remote_dir / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        summary = self.deploy(tree)
        self.assertEqual(summary["immutableBodiesReadBack"], 0)
        cats = [c[1] for c in self.invocations() if c[0] == "cat"]
        self.assertTrue(all(c.endswith(POINTER) for c in cats), cats)
        self.assertEqual((self.remote_dir / POINTER).read_bytes(), files[POINTER])

if __name__ == "__main__":
    unittest.main()

