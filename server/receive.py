import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

try:
    from portside_files import (
        BLOCK_SIZE, atomic_json, fingerprint, inbox_name, open_regular,
        project_id, real_directory, sha256, sync_directory,
    )
except ModuleNotFoundError:
    from lan_files import (
        BLOCK_SIZE, atomic_json, fingerprint, inbox_name, open_regular,
        project_id, real_directory, sha256, sync_directory,
    )


class Conflict(Exception):
    pass


def target_paths(root, project, name):
    home = real_directory(root / project_id(project))
    media = real_directory(home / "media")
    destination = real_directory(media / "inbox", create=True) / inbox_name(name)
    receipts = real_directory(home / "imports")
    incoming = real_directory(home / ".incoming-media", create=True)
    return destination, receipts, incoming


def verify_existing(destination, size, digest):
    try:
        with open_regular(destination) as file:
            info = os.fstat(file.fileno())
            if info.st_size != size or sha256(file) != digest:
                raise Conflict("The LAN filename already contains different bytes.")
            if fingerprint(os.fstat(file.fileno())) != fingerprint(info):
                raise Conflict("The LAN file changed during verification.")
            os.fsync(file.fileno())
        sync_directory(destination.parent)
        return True
    except FileNotFoundError:
        return False


def receive_bytes(incoming, destination, size, digest):
    descriptor, temporary = tempfile.mkstemp(prefix="upload-", dir=incoming)
    try:
        computed = hashlib.sha256()
        total = 0
        with os.fdopen(descriptor, "wb") as file:
            for block in iter(lambda: sys.stdin.buffer.read(BLOCK_SIZE), b""):
                total += len(block)
                if total > size:
                    raise ValueError("The upload exceeded its declared size.")
                computed.update(block)
                file.write(block)
            if total != size or computed.hexdigest() != digest:
                raise ValueError("Upload ended before its size and checksum could be verified.")
            file.flush()
            os.fsync(file.fileno())
        try:
            os.link(temporary, destination, follow_symlinks=False)
        except FileExistsError:
            pass
        if not verify_existing(destination, size, digest):
            raise ValueError("The final LAN file disappeared before verification.")
    finally:
        Path(temporary).unlink(missing_ok=True)


def receipt(directory, project, name, size, digest):
    relpath = "inbox/" + name
    identifier = hashlib.sha256((relpath + "\0" + digest).encode()).hexdigest()
    result = {
        "status": "verified",
        "project": project,
        "path": relpath,
        "size": size,
        "sha256": digest,
        "received_at": datetime.now(timezone.utc).isoformat(),
    }
    atomic_json(directory / f"{identifier}.json", result)
    return result


def main():
    parser = argparse.ArgumentParser(description="Receive and verify an enrolled project's media.")
    parser.add_argument("action", choices=("probe", "receive"))
    parser.add_argument("project")
    parser.add_argument("name")
    parser.add_argument("size", type=int)
    parser.add_argument("sha256")
    args = parser.parse_args()
    if args.size < 0 or not re.fullmatch(r"[a-f0-9]{64}", args.sha256):
        parser.error("invalid size or SHA-256")
    try:
        root = Path(__file__).resolve().parents[1]
        destination, receipts, incoming = target_paths(root, args.project, args.name)
        exists = verify_existing(destination, args.size, args.sha256)
        if args.action == "receive":
            receive_bytes(incoming, destination, args.size, args.sha256)
        elif not exists:
            print(json.dumps({"status": "upload"}))
            return
        print(json.dumps(receipt(receipts, args.project, args.name, args.size, args.sha256)))
    except Conflict as error:
        print(json.dumps({"status": "conflict", "message": str(error)}))
    except (OSError, ValueError) as error:
        parser.exit(1, f"receive: {error}\n")


if __name__ == "__main__":
    main()
