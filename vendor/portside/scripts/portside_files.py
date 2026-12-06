import hashlib
import json
import os
import re
import stat
import tempfile
from contextlib import contextmanager
from pathlib import Path


BLOCK_SIZE = 1024 * 1024
PARTIAL_SUFFIXES = (".part", ".partial", ".download", ".crdownload", ".tmp")


def project_id(value):
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", value):
        raise ValueError(f"Invalid project ID: {value!r}")
    return value


def inbox_name(value):
    if (
        not value
        or value.startswith(".")
        or value.lower().endswith(PARTIAL_SUFFIXES)
        or "/" in value
        or "\\" in value
        or any(ord(char) < 32 for char in value)
    ):
        raise ValueError(f"Not a completed inbox filename: {value!r}")
    return value


def real_directory(path, *, create=False):
    if create:
        path.mkdir(mode=0o700, exist_ok=True)
    if path.is_symlink() or not path.is_dir():
        raise ValueError(f"Expected a real directory: {path}")
    return path


@contextmanager
def open_regular(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            raise ValueError(f"Expected a regular file: {path}")
        yield file


def identity(info):
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]


def fingerprint(info):
    return [*identity(info), info.st_ctime_ns]


def sha256(file):
    digest = hashlib.sha256()
    for block in iter(lambda: file.read(BLOCK_SIZE), b""):
        digest.update(block)
    return digest.hexdigest()


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_json(path, value):
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=".json-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            json.dump(value, file, ensure_ascii=False, sort_keys=True)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
        sync_directory(path.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)
