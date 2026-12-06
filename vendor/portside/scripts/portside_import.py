import argparse
import fcntl
import json
import os
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
from pathlib import Path, PurePosixPath

from portside_files import (
    atomic_json, fingerprint, identity, inbox_name, open_regular,
    project_id, real_directory, sha256, sync_directory,
)


CONFIG = Path.home() / ".config/portside/config.toml"


class Conflict(Exception):
    pass


STATE_DIR = ".portside"
LEGACY_STATE_DIR = ".lan-project"


def read_json(path, default):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return default


def writer_open(path, lsof):
    if not lsof:
        return False
    result = subprocess.run([lsof, "-Fa", "--", str(path)], capture_output=True, text=True, timeout=10)
    if result.returncode not in (0, 1) or result.stderr.strip():
        raise OSError(f"Could not check whether a writer still has {path.name} open.")
    return any(line in ("aw", "au") for line in result.stdout.splitlines())


def remote_request(server, action, project, name, size, digest, body=None):
    target = server["ssh"]
    registry = PurePosixPath(server["registry"])
    if not registry.is_absolute() or not target or target.startswith("-") or any(c.isspace() for c in target):
        raise ValueError("Invalid SSH target or remote registry.")
    receiver = registry.parent / "scripts/receive.py"
    command = shlex.join([
        server.get("python", "/usr/bin/python3"), str(receiver), "--", action,
        project_id(project), inbox_name(name), str(size), digest,
    ])
    ssh = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=5",
           "-o", "ServerAliveInterval=20", "-o", "ServerAliveCountMax=3", target, command]
    stream = body if body is not None else subprocess.DEVNULL
    result = subprocess.run(ssh, stdin=stream, capture_output=True, text=True, timeout=14400)
    if result.returncode:
        raise OSError(result.stderr.strip() or f"SSH receiver returned {result.returncode}.")
    answer = json.loads(result.stdout)
    if answer.get("status") == "conflict":
        raise Conflict(answer.get("message", "The LAN destination conflicts."))
    return answer


def verified_upload(server, project, path):
    with open_regular(path) as file:
        info = os.fstat(file.fileno())
        digest = sha256(file)
        if fingerprint(os.fstat(file.fileno())) != fingerprint(info):
            raise OSError("The source changed while being read.")
        args = (project, path.name, info.st_size, digest)
        receipt = remote_request(server, "probe", *args)
        if receipt.get("status") == "upload":
            file.seek(0)
            receipt = remote_request(server, "receive", *args, body=file)
        expected = {
            "status": "verified", "project": project, "path": f"inbox/{path.name}",
            "size": info.st_size, "sha256": digest,
        }
        if any(receipt.get(key) != value for key, value in expected.items()) or not receipt.get("received_at"):
            raise ValueError("The receiver did not return a matching verification receipt.")
    return info, receipt


def recover_ticket(ticket, inbox):
    record = read_json(ticket / "record.json", {})
    claimed = ticket / "file"
    if claimed.exists() or claimed.is_symlink():
        original = inbox / inbox_name(record["name"])
        os.link(claimed, original, follow_symlinks=False)
        sync_directory(inbox)
        claimed.unlink()
    (ticket / "record.json").unlink(missing_ok=True)
    ticket.rmdir()


def recover_pending(pending, inbox):
    for ticket in sorted(pending.iterdir()):
        try:
            recover_ticket(real_directory(ticket), inbox)
        except (KeyError, OSError, ValueError) as error:
            print(f"Recovery pending for {ticket}: {error}", file=sys.stderr)


def reclaim(path, info, receipt, pending, lsof):
    if fingerprint(path.lstat()) != fingerprint(info) or writer_open(path, lsof):
        raise OSError("The local file changed or is still open for writing.")
    ticket = Path(tempfile.mkdtemp(dir=pending, prefix="claim-"))
    try:
        atomic_json(ticket / "record.json", {"name": path.name, "receipt": receipt})
        claimed = ticket / "file"
        path.rename(claimed)
        sync_directory(path.parent)
        sync_directory(ticket)
        with open_regular(claimed) as file:
            recorded = os.fstat(file.fileno())
            if identity(recorded) != identity(info) or sha256(file) != receipt["sha256"]:
                raise OSError("The claimed file differs from the verified upload.")
            if fingerprint(os.fstat(file.fileno())) != fingerprint(recorded) or writer_open(claimed, lsof):
                raise OSError("The claimed file changed or is still open for writing.")
        claimed.unlink()
        sync_directory(ticket)
    finally:
        recover_ticket(ticket, path.parent)


def import_file(server, project, path, pending, previous, reclaim_enabled, lsof, settle):
    try:
        inbox_name(path.name)
    except ValueError:
        return None
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        return None
    if fingerprint(info) == previous:
        return None
    if time.time() - max(info.st_mtime, info.st_ctime) < settle or writer_open(path, lsof):
        return None
    try:
        verified, receipt = verified_upload(server, project, path)
        if reclaim_enabled:
            reclaim(path, verified, receipt, pending, lsof)
        print(f"{project}: {receipt['path']} ({receipt['size']} bytes) verified; "
              f"local {'reclaimed' if reclaim_enabled else 'retained'}.", flush=True)
        return fingerprint(verified)
    except Conflict as error:
        raise OSError(f"{error} 本机原件保留，请改名后重试。") from error


def import_inbox(server, project, settings):
    inbox = real_directory(Path(settings["path"]).expanduser())
    state = real_directory(inbox / STATE_DIR, create=True)
    pending = real_directory(state / "pending", create=True)
    legacy_pending = inbox / LEGACY_STATE_DIR / "pending"
    reclaim_enabled = settings.get("reclaim", False)
    lsof = shutil.which("lsof")
    if reclaim_enabled and not lsof:
        raise OSError("lsof is required to check for active writers before reclaiming files.")
    settle = settings.get("settle_seconds", 15)
    if settle < 0:
        raise ValueError("settle_seconds must be nonnegative.")
    failures = 0
    with (state / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0
        if legacy_pending.exists():
            recover_pending(real_directory(legacy_pending), inbox)
        recover_pending(pending, inbox)
        previous = read_json(state / "seen.json", {})
        if not (state / "seen.json").exists():
            previous = read_json(inbox / LEGACY_STATE_DIR / "seen.json", {})
        seen = {}
        for path in sorted(inbox.iterdir()):
            try:
                result = import_file(server, project, path, pending, previous.get(path.name), reclaim_enabled, lsof, settle)
                if path.exists() and result is not None:
                    seen[path.name] = result
                elif path.name in previous and path.exists() and fingerprint(path.lstat()) == previous[path.name]:
                    seen[path.name] = previous[path.name]
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                print(f"{project}: {path.name}: {error}", file=sys.stderr, flush=True)
                failures += 1
        if seen != previous:
            atomic_json(state / "seen.json", seen)
    return failures


def report(inboxes):
    for project, settings in inboxes.items():
        path = Path(settings["path"]).expanduser()
        state = path / STATE_DIR
        pending = state / "pending"
        if not pending.exists():
            pending = path / LEGACY_STATE_DIR / "pending"
        try:
            local = [p.name for p in path.iterdir() if not p.name.startswith(".")]
            recovery = [p.name for p in pending.iterdir()] if pending.exists() else []
            print(f"{project}: {path} (reclaim={settings.get('reclaim', False)})")
            if local:
                print("  Local files: " + ", ".join(sorted(local)))
            if recovery:
                print("  Recovery journals: " + ", ".join(sorted(recovery)))
        except FileNotFoundError:
            print(f"{project}: inbox missing: {path}")


def pending_count(settings):
    inbox = Path(settings["path"]).expanduser()
    if not inbox.exists():
        return 0
    previous = read_json(inbox / STATE_DIR / "seen.json", {})
    if not (inbox / STATE_DIR / "seen.json").exists():
        previous = read_json(inbox / LEGACY_STATE_DIR / "seen.json", {})
    pending = 0
    for path in real_directory(inbox).iterdir():
        try:
            inbox_name(path.name)
            info = path.lstat()
        except (ValueError, FileNotFoundError):
            continue
        if stat.S_ISREG(info.st_mode) and fingerprint(info) != previous.get(path.name):
            pending += 1
    return pending


def run_pass(config, selected):
    failures = 0
    for project, settings in selected.items():
        try:
            failures += import_inbox(config["server"], project, settings)
        except (OSError, ValueError, KeyError) as error:
            print(f"{project}: {error}", file=sys.stderr, flush=True)
            failures += 1
    return failures


def main():
    parser = argparse.ArgumentParser(description="Import from enrolled local inboxes to the LAN host.")
    parser.add_argument("action", choices=("run", "watch", "status", "pending"))
    parser.add_argument("project", nargs="?")
    parser.add_argument("--config", type=Path, default=CONFIG)
    args = parser.parse_args()
    with args.config.open("rb") as file:
        config = tomllib.load(file)
    inboxes = config.get("inboxes", {})
    if args.project and args.project not in inboxes:
        parser.error(f"no enrolled inbox for {args.project}")
    selected = {args.project: inboxes[args.project]} if args.project else inboxes
    if args.action == "status":
        report(selected)
    elif args.action == "pending":
        print(sum(pending_count(settings) for settings in selected.values()))
    elif args.action == "run":
        sys.exit(int(run_pass(config, selected) > 0))
    else:
        while True:
            run_pass(config, selected)
            time.sleep(20)


if __name__ == "__main__":
    main()
