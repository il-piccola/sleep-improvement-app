#!/usr/bin/env python3
"""Byte-exact Drive transport. Deploy requires a pinned collector plan.

A single writer is required: rclone's precondition read and pointer copy
are separate operations. Immutable files are verified before pointer copy.
Child stderr and object bodies never appear in transport output.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

POINTER = "canon/withings/current.json"
STATUS = "canon/withings/status.json"
LEGACY_DIR = "backups/legacy"
# rclone exit codes: 3 = directory not found, 4 = file not found.
NOT_FOUND_EXIT_CODES = (3, 4)
CHUNK = 1024 * 1024
TRANSFERS = ("--transfers", "4", "--checkers", "8")
# One safe path segment, same shape as util.mjs assertSafeId.
SEGMENT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$")


class TransportError(Exception):
    """A fixed error code plus a safe detail (path, label or exit number)."""

    def __init__(self, code, detail=""):
        super().__init__(code)
        self.code = code
        self.detail = detail


# ------------------------------------------------------------------ local --
def validate_relative_path(path, code="invalid-path"):
    """A canon-relative POSIX path; rejects traversal, absolutes, controls."""
    if (not isinstance(path, str) or not path or path.startswith("/")
            or "\\" in path or any(ord(c) < 0x20 for c in path)
            or any(segment in ("", ".", "..") for segment in path.split("/"))):
        raise TransportError(code)
    return path


def hash_file(path):
    """Size, MD5 and SHA-256 of a file in one streamed pass."""
    md5, sha256, size = hashlib.md5(), hashlib.sha256(), 0
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(CHUNK), b""):
            md5.update(chunk)
            sha256.update(chunk)
            size += len(chunk)
    return {"bytes": size, "md5": md5.hexdigest(), "sha256": sha256.hexdigest()}


def walk_local(root):
    """Every regular file under root: {relative POSIX path: hash info}.

    Symlinks and special files stop the run rather than being silently
    skipped or followed by rclone.
    """
    files = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in dirnames:
            if (Path(dirpath) / name).is_symlink():
                rel = (Path(dirpath) / name).relative_to(root).as_posix()
                raise TransportError("unexpected-local-entry", rel)
        for name in sorted(filenames):
            path = Path(dirpath) / name
            rel = validate_relative_path(path.relative_to(root).as_posix())
            if path.is_symlink() or not path.is_file():
                raise TransportError("unexpected-local-entry", rel)
            files[rel] = {"path": path, **hash_file(path)}
    return files


# ----------------------------------------------------------------- rclone --
def check_remote(remote):
    if (not isinstance(remote, str) or not remote.strip() or remote.startswith("-")
            or any(ord(c) < 0x20 for c in remote)):
        raise TransportError("invalid-remote")
    # 'gdrive:Sleep Compass/' and 'gdrive:/' normalise without eating the
    # remote name's colon.
    stripped = remote.rstrip("/")
    return stripped or remote


def remote_join(remote, path):
    return remote + path if remote.endswith(":") else f"{remote}/{path}"


def run_rclone(rclone, args, capture=False):
    """Run rclone with stderr discarded; return (exit code, stdout bytes)."""
    try:
        done = subprocess.run(
            [rclone, *args],
            stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except OSError:
        raise TransportError("rclone-unavailable") from None
    return done.returncode, done.stdout or b""


def rclone_checked(rclone, args):
    code, _ = run_rclone(rclone, args)
    if code != 0:
        raise TransportError("rclone-failed", f"exit {code}")


def entry_md5(entry):
    hashes = entry.get("Hashes")
    if not isinstance(hashes, dict):
        return None
    for key, value in hashes.items():
        if key.lower() == "md5" and isinstance(value, str) and value:
            return value.lower()
    return None


def lsjson(rclone, remote, recursive=True):
    """Recursive listing with hashes and IDs, or None when absent.

    Absence is exit 3/4 only; empty output on success is an empty listing,
    and any other failure or malformed output is a fixed-code stop, so a
    broken remote is never mistaken for a missing one. Duplicate paths
    stop here, before any caller can write.
    """
    code, out = run_rclone(
        rclone, ["lsjson", *(["--recursive"] if recursive else []), "--hash", remote],
        capture=True)
    if code in NOT_FOUND_EXIT_CODES:
        return None
    if code != 0:
        raise TransportError("rclone-failed", f"exit {code}")
    if not out.strip():
        return []
    try:
        entries = json.loads(out)
    except ValueError:
        raise TransportError("rclone-malformed-output", "lsjson") from None
    if not isinstance(entries, list):
        raise TransportError("rclone-malformed-output", "lsjson")
    seen = set()
    for entry in entries:
        if (not isinstance(entry, dict) or not isinstance(entry.get("Path"), str)
                or not entry["Path"] or not isinstance(entry.get("IsDir"), bool)
                or type(entry.get("Size")) is not int or entry["Size"] < -1
                or (not entry["IsDir"] and entry["Size"] < 0)):
            raise TransportError("rclone-malformed-output", "lsjson entry")
        if entry["Path"] in seen:
            raise TransportError("duplicate-path", entry["Path"])
        seen.add(entry["Path"])
    return entries


def stat_id(rclone, remote):
    """The backend ID of one object when obtainable, else None.

    ``lsjson --stat`` prints a single object; a one-element list is also
    accepted. Never fatal: IDs are a record, the bytes were already
    verified by hash.
    """
    code, out = run_rclone(
        rclone, ["lsjson", "--stat", remote], capture=True)
    if code != 0 or not out.strip():
        return None
    try:
        value = json.loads(out)
    except ValueError:
        return None
    if isinstance(value, list):
        value = value[0] if len(value) == 1 else None
    if isinstance(value, dict) and isinstance(value.get("ID"), str) and value["ID"]:
        return value["ID"]
    return None


def cat_hash(rclone, remote):
    """Stream ``rclone cat`` and return (size, SHA-256), never the bytes."""
    try:
        child = subprocess.Popen(
            [rclone, "cat", remote],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except OSError:
        raise TransportError("rclone-unavailable") from None
    sha256, size = hashlib.sha256(), 0
    with child.stdout:
        for chunk in iter(lambda: child.stdout.read(CHUNK), b""):
            sha256.update(chunk)
            size += len(chunk)
    code = child.wait()
    if code != 0:
        raise TransportError("rclone-failed", f"exit {code}")
    return size, sha256.hexdigest()


def verify_immutable(local, entries, require_all):
    """Existing (or all) immutable files must match local size and MD5."""
    by_path = {entry["Path"]: entry for entry in entries}
    for path in sorted(local):
        entry = by_path.get(path)
        if entry is None:
            if require_all:
                raise TransportError("missing-remote-file", path)
            continue
        if entry["IsDir"]:
            raise TransportError("not-a-file", path)
        if entry["Size"] != local[path]["bytes"]:
            raise TransportError("immutable-mismatch", path)
        md5 = entry_md5(entry)
        if md5 is None:
            raise TransportError("hash-missing", path)
        if md5 != local[path]["md5"]:
            raise TransportError("immutable-mismatch", path)
    return by_path


# ----------------------------------------------------------------- deploy --
def pointer_tuple(data):
    try:
        pointer = json.loads(data)
        generation = pointer["generationId"]
        publication = pointer["publication"]
        manifest = pointer["manifestSha256"]
        if (type(publication) is not int or not 0 < publication < 2**53
                or not SEGMENT.fullmatch(generation)
                or not re.fullmatch(r"[a-f0-9]{64}", manifest)
                or pointer["manifestPath"] != f"canon/withings/generations/{generation}/manifest.json"):
            raise ValueError()
        revision = pointer.get("statusRevision", 0)
        status_hash = pointer.get("statusSha256")
        status_path = pointer.get("statusPath")
        if any(key in pointer for key in ("statusRevision", "statusSha256", "statusPath")):
            if (type(revision) is not int or not 0 < revision < 2**53
                    or not re.fullmatch(r"[a-f0-9]{64}", status_hash)
                    or status_path != f"canon/withings/statuses/{generation}/{revision}-{status_hash}.json"):
                raise ValueError()
    except (ValueError, TypeError, KeyError):
        raise TransportError("invalid-pointer") from None
    return {"publication": publication, "generationId": generation,
            "manifestSha256": manifest, "statusRevision": revision,
            "statusSha256": status_hash, "statusPath": status_path,
            "pointerSha256": hashlib.sha256(data).hexdigest()}


def read_pointer(rclone, remote, listing=None):
    remote = check_remote(remote)
    target = POINTER
    if listing is None:
        listing = lsjson(rclone, remote_join(remote, "canon/withings"), recursive=False) or []
        target = "current.json"
    entry = next((e for e in listing if e["Path"] == target), None)
    if entry is None:
        return None
    if entry["IsDir"] or entry["Size"] > 65536:
        raise TransportError("invalid-pointer")
    code, data = run_rclone(rclone, ["cat", remote_join(remote, POINTER)], capture=True)
    if code != 0 or len(data) != entry["Size"]:
        raise TransportError("pointer-read-failed")
    return pointer_tuple(data)


def check_transition(old, planned):
    if planned["statusRevision"] != (old["statusRevision"] if old else 0) + 1:
        raise TransportError("status-revision-conflict")
    if old is None:
        if planned["publication"] != 1:
            raise TransportError("publication-conflict")
        return
    if planned["publication"] == old["publication"]:
        if any(planned[k] != old[k] for k in ("generationId", "manifestSha256")):
            raise TransportError("publication-conflict")
    elif (planned["publication"] != old["publication"] + 1
          or planned["generationId"] == old["generationId"]):
        raise TransportError("publication-conflict")


def deploy(rclone, tree, remote, plan_path):
    # Deploy is the guarded collector publisher's subprocess, not a
    # standalone way to commit a plan (for example a local-only one).
    if os.environ.get("SLEEP_COMPASS_COLLECTOR_ENABLED") != "1":
        raise TransportError("collector-disabled")
    remote = check_remote(remote)
    root = Path(tree).resolve()
    if not root.is_dir():
        raise TransportError("tree-missing")
    files = walk_local(root)
    if POINTER not in files:
        raise TransportError("missing-local-file", POINTER)
    try:
        plan = json.loads(Path(plan_path).read_bytes())
        old = plan["expectedOld"]
        planned = plan["planned"]
        data = files[POINTER]["path"].read_bytes()
        if base64.b64decode(planned["pointerBase64"], validate=True) != data:
            raise ValueError()
        local = pointer_tuple(data)
        if any(local[k] != planned[k] for k in local):
            raise ValueError()
        pointer = json.loads(data)
        manifest_path = pointer["manifestPath"]
        status_path = local["statusPath"]
        if (files[manifest_path]["sha256"] != local["manifestSha256"]
                or files[status_path]["sha256"] != local["statusSha256"]):
            raise ValueError()
        status = json.loads(files[status_path]["path"].read_bytes())
        if (not isinstance(status["sync"], dict)
                or any(status[k] != local[k] for k in ("publication", "generationId", "statusRevision"))):
            raise ValueError()
        manifest = json.loads(files[manifest_path]["path"].read_bytes())
        if manifest["generationId"] != local["generationId"]:
            raise ValueError()
        refs = [(f["path"], f["bytes"], f["sha256"])
                for f in [*manifest["stateFiles"], *manifest["snapshot"], manifest["checkpoint"]]]
        refs += [(f["path"], f["gzipBytes"], f["gzipSha256"]) for f in manifest["raw"]]
        for path, size, digest in refs:
            validate_relative_path(path)
            if files[path]["bytes"] != size or files[path]["sha256"] != digest:
                raise ValueError()
    except (ValueError, KeyError, TypeError):
        raise TransportError("invalid-publish-plan") from None
    graph_paths = {path for path, _, _ in refs} | {manifest_path, status_path}
    if graph_paths & {POINTER, STATUS}:
        raise TransportError("invalid-publish-plan")
    immutable = {path: files[path] for path in sorted(graph_paths)}

    existing = lsjson(rclone, remote)
    remote_existed = existing is not None
    remote_pointer = read_pointer(rclone, remote, existing or [])
    if ((old is None) != (remote_pointer is None)
            or (old is not None and any(remote_pointer.get(k) != old[k] for k in
                ("publication", "generationId", "manifestSha256", "statusRevision", "pointerSha256")))):
        raise TransportError("unexpected-remote-pointer")
    check_transition(remote_pointer, local)
    by_path = verify_immutable(immutable, existing or [], require_all=False)
    already = sum(1 for path in immutable if path in by_path)
    # Paths absent now are the only immutables whose bodies this deploy
    # writes. Everything else is already proven by the listing's size and
    # Drive MD5, and the collector's post-deploy whole-canon fetch verifies
    # every SHA-256 before promotion or plan removal. Cat-ing all bodies
    # one by one here took hour-scale at real size (765 files) and would
    # time out every periodic publish.
    written = [path for path in immutable if path not in by_path]

    # Copy only the pinned graph. A crash can leave unreferenced files in
    # the tree and legacy mutable status is deliberately outside the graph.
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8") as paths:
        paths.write("".join(path + "\n" for path in immutable))
        paths.flush()
        rclone_checked(rclone, [
            "copy", str(root), remote, "--immutable", "--checksum",
            "--files-from-raw", paths.name, *TRANSFERS])

    listed = lsjson(rclone, remote)
    if listed is None:
        raise TransportError("remote-missing")
    by_path = verify_immutable(immutable, listed, require_all=True)
    for path in written:
        file = immutable[path]
        if cat_hash(rclone, remote_join(remote, path)) != (file["bytes"], file["sha256"]):
            raise TransportError("immutable-mismatch", path)

    def put_mutable(path, code):
        target = remote_join(remote, path)
        rclone_checked(rclone, [
            "copyto", str(files[path]["path"]), target, "--checksum"])
        size, sha256 = cat_hash(rclone, target)
        if size != files[path]["bytes"] or sha256 != files[path]["sha256"]:
            raise TransportError(code, path)
        return {"path": path, "bytes": files[path]["bytes"],
                "sha256": files[path]["sha256"], "id": stat_id(rclone, target)}

    # Recheck the pointer after upload. This narrows the race window,
    # but cannot replace quiescing every other writer.
    if read_pointer(rclone, remote) != remote_pointer:
        raise TransportError("unexpected-remote-pointer")
    pointer_summary = put_mutable(POINTER, "pointer-readback-mismatch")
    status_summary = {k: files[status_path][k] for k in ("bytes", "sha256")}
    status_summary["path"] = status_path

    manifest = None
    if manifest_path is not None:
        entry = by_path[manifest_path]
        manifest = {
            "path": manifest_path,
            "bytes": immutable[manifest_path]["bytes"],
            "sha256": immutable[manifest_path]["sha256"],
            "id": entry.get("ID") if isinstance(entry.get("ID"), str) and entry["ID"]
            else stat_id(rclone, remote_join(remote, manifest_path)),
        }
    files = {**immutable, POINTER: files[POINTER]}
    return {
        "command": "deploy", "remoteExisted": remote_existed,
        "rootId": stat_id(rclone, remote),
        "immutableFiles": len(immutable),
        "immutableBytes": sum(f["bytes"] for f in immutable.values()),
        "immutableAlreadyPresent": already,
        "immutableBodiesReadBack": len(written),
        "remoteFilesAfterImmutable": sum(1 for e in listed if not e["IsDir"]),
        "files": len(files), "bytes": sum(f["bytes"] for f in files.values()),
        "manifest": manifest, "pointer": pointer_summary, "status": status_summary,
    }


# ------------------------------------------------------------------ fetch --
def fetch(rclone, remote, dest, subpath=None):
    """Fetch the whole remote, or one subtree of it (``--subpath canon``).

    A display update needs the canon only; fetching the whole root would
    re-download the legacy archive on every tick. The subtree lands at
    the same relative path under the destination, so the result is still
    a canon tree the restore/display code can be pointed at.
    """
    remote = check_remote(remote)
    target = Path(dest).absolute()
    if os.path.lexists(target):
        raise TransportError("destination-exists")
    if subpath is not None:
        validate_relative_path(subpath)
        if subpath != "canon":  # the one subtree a display may fetch
            raise TransportError("invalid-path", "subpath")
        remote = remote_join(remote, subpath)
        target = target / subpath
    entries = lsjson(rclone, remote)  # duplicates stop here, before copying
    if entries is None:
        raise TransportError("remote-missing")
    remote_files = {}
    for entry in entries:
        if not entry["IsDir"]:
            remote_files[validate_relative_path(entry["Path"])] = entry

    target.parent.mkdir(parents=True, exist_ok=True)
    rclone_checked(rclone, ["copy", remote, str(target), *TRANSFERS])
    if not target.is_dir():
        raise TransportError("fetch-incomplete")
    # The copy is checked against the listing it was made from: same file
    # set, same sizes, same MD5 wherever the backend gave one. The canon
    # restore then verifies every referenced SHA-256 on top of this.
    local = walk_local(target)
    for path in sorted(set(remote_files) | set(local)):
        entry, mine = remote_files.get(path), local.get(path)
        if entry is None or mine is None or entry["Size"] != mine["bytes"]:
            raise TransportError("fetch-mismatch", path)
        md5 = entry_md5(entry)
        if md5 is not None and md5 != mine["md5"]:
            raise TransportError("fetch-mismatch", path)
    return {
        "command": "fetch", "remote": remote, "subpath": subpath,
        "dest": str(Path(dest).absolute()),
        "rootId": stat_id(rclone, remote),
        "files": len(remote_files),
        "bytes": sum(e["Size"] for e in remote_files.values()),
    }


# ----------------------------------------------------------- legacy backup --
def backup_legacy(rclone, file, remote, name, work_dir=None):
    remote = check_remote(remote)
    if not isinstance(name, str) or not SEGMENT.match(name) or ".." in name:
        raise TransportError("invalid-id", "legacy archive name")
    source = Path(file).resolve()
    if not source.is_file():
        raise TransportError("file-missing")
    mine = hash_file(source)  # streamed; the archive is around 1 GB
    sidecar_name = f"{name}.sha256"
    sidecar_bytes = f"{mine['sha256']}  {name}\n".encode()
    sidecar = {"bytes": len(sidecar_bytes),
               "md5": hashlib.md5(sidecar_bytes).hexdigest(),
               "sha256": hashlib.sha256(sidecar_bytes).hexdigest()}

    legacy_remote = remote_join(remote, LEGACY_DIR)
    entries = lsjson(rclone, legacy_remote) or []
    by_path = {entry["Path"]: entry for entry in entries}
    for label, expected in ((name, mine), (sidecar_name, sidecar)):
        entry = by_path.get(label)
        if entry is None:
            continue
        if entry["IsDir"]:
            raise TransportError("not-a-file", f"{LEGACY_DIR}/{label}")
        # Size always; MD5 when the backend has one. The archive's real
        # proof is the streamed SHA-256 read-back below either way.
        md5 = entry_md5(entry)
        if entry["Size"] != expected["bytes"] or (md5 is not None and md5 != expected["md5"]):
            raise TransportError("immutable-mismatch", f"{LEGACY_DIR}/{label}")

    archive_remote = remote_join(legacy_remote, name)
    created = name not in by_path
    if created:
        rclone_checked(rclone, [
            "copyto", str(source), archive_remote, "--immutable", "--checksum"])

    if work_dir:
        Path(work_dir).mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=work_dir) as tmp:
        # One download to a temp file (give --work-dir a disk with room for
        # the archive when the system temp is small), hashed as a stream.
        back = Path(tmp) / "archive"
        rclone_checked(rclone, ["copyto", archive_remote, str(back)])
        got = hash_file(back)
        if got["bytes"] != mine["bytes"] or got["sha256"] != mine["sha256"]:
            raise TransportError("legacy-readback-mismatch", name)
        # The .sha256 is published only after the archive proved itself.
        sidecar_created = sidecar_name not in by_path
        if sidecar_created:
            local_sidecar = Path(tmp) / sidecar_name
            local_sidecar.write_bytes(sidecar_bytes)
            rclone_checked(rclone, [
                "copyto", str(local_sidecar), remote_join(legacy_remote, sidecar_name),
                "--immutable", "--checksum"])
    size, sha256 = cat_hash(rclone, remote_join(legacy_remote, sidecar_name))
    if size != sidecar["bytes"] or sha256 != sidecar["sha256"]:
        raise TransportError("legacy-sidecar-mismatch", sidecar_name)
    return {
        "command": "backup-legacy", "remote": remote,
        "path": f"{LEGACY_DIR}/{name}", "sha256Path": f"{LEGACY_DIR}/{sidecar_name}",
        "bytes": mine["bytes"], "sha256": mine["sha256"],
        "id": stat_id(rclone, archive_remote),
        "sha256Id": stat_id(rclone, remote_join(legacy_remote, sidecar_name)),
        "created": created, "sidecarCreated": sidecar_created,
    }


# -------------------------------------------------------------------- CLI --
class Parser(argparse.ArgumentParser):
    def error(self, message):  # fixed code; argparse would quote the input
        raise TransportError("usage")


def parse_args(argv):
    common = Parser(add_help=False)
    common.add_argument("--rclone", default="rclone")
    common.add_argument("--remote", required=True)
    parser = Parser(prog="rclone_transport.py")
    commands = parser.add_subparsers(dest="command", parser_class=Parser)
    deploy_parser = commands.add_parser("deploy", parents=[common])
    deploy_parser.add_argument("--tree", required=True)
    deploy_parser.add_argument("--plan", required=True)
    commands.add_parser("read-pointer", parents=[common])
    fetch_parser = commands.add_parser("fetch", parents=[common])
    fetch_parser.add_argument("--dest", required=True)
    fetch_parser.add_argument("--subpath")
    legacy_parser = commands.add_parser("backup-legacy", parents=[common])
    legacy_parser.add_argument("--file", required=True)
    legacy_parser.add_argument("--name", required=True)
    legacy_parser.add_argument("--work-dir")
    args = parser.parse_args(argv)
    if not args.command:
        raise TransportError("usage", "deploy|fetch|backup-legacy")
    return args


def main(argv=None):
    try:
        args = parse_args(argv)
        if args.command == "deploy":
            summary = deploy(args.rclone, args.tree, args.remote, args.plan)
        elif args.command == "read-pointer":
            summary = {"pointer": read_pointer(args.rclone, args.remote)}
        elif args.command == "fetch":
            summary = fetch(args.rclone, args.remote, args.dest, args.subpath)
        else:
            summary = backup_legacy(args.rclone, args.file, args.remote,
                                    args.name, args.work_dir)
    except TransportError as error:
        print(json.dumps({"error": error.code,
                          **({"detail": error.detail} if error.detail else {})}),
              file=sys.stderr)
        return 1
    except OSError:
        print(json.dumps({"error": "io-error"}), file=sys.stderr)
        return 1
    except Exception:  # fixed codes only; a message may quote input
        print(json.dumps({"error": "error"}), file=sys.stderr)
        return 1
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
