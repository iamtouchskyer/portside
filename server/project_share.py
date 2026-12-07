import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def git(*arguments):
    return subprocess.check_output(
        ["/usr/bin/git", *map(str, arguments)], text=True, stderr=subprocess.PIPE,
    ).strip()


def require(value, pattern, message):
    if not isinstance(value, str) or not re.fullmatch(pattern, value):
        raise ValueError(message)
    return value


def project_paths(root, name):
    return root / "repos" / f"{name}.git", root / name


def vacant(root, name):
    if any(os.path.lexists(path) for path in project_paths(root, name)):
        raise ValueError("This project already exists on Studio.")


def link_fields(data):
    if not isinstance(data, dict):
        raise ValueError("Invalid project link fields.")
    fields = {}
    for key in ("dev_url", "deploy_url", "deploy_label", "dev_entry"):
        value = data.get(key, "")
        if not isinstance(value, str):
            raise ValueError("Project link fields must be strings.")
        fields[key] = value
    return fields


def prepare(root, folder, data):
    slug = require(data["id"], r"[a-z0-9]+(?:-[a-z0-9]+)*", "Invalid project ID.")
    branch = git("check-ref-format", "--branch", data["branch"])
    title = data["title"]
    if not isinstance(title, str) or not title.strip() or len(title) > 80:
        raise ValueError("Enter a project name up to 80 characters.")
    ssh = require(data["ssh"], r"[\w.][\w.@-]*", "Invalid SSH address.")
    vacant(root, slug)
    record = {"id": slug, "branch": branch, "title": title.strip(), "ssh": ssh,
              "links": link_fields(data.get("links", {}))}
    folder.mkdir(mode=0o700)
    try:
        git("init", "--bare", "--initial-branch=" + branch, folder / "repo.git")
        (folder / "request.json").write_text(json.dumps(record))
    except BaseException:
        shutil.rmtree(folder)
        raise
    return {"upload": str(folder / "repo.git"), "supports_links": True}


def checkout(folder, repo, branch):
    project = folder / "project"
    if project.exists():
        return project
    pending = folder / "project-staged"
    if pending.exists():
        shutil.rmtree(pending)
    (pending / "worktrees").mkdir(parents=True)
    (pending / "media").mkdir()
    (pending / "imports").mkdir()
    dev = pending / "worktrees" / "dev"
    git("clone", "--branch", branch, "--", folder / "repo.git", dev)
    git("-C", dev, "remote", "set-url", "origin", repo)
    pending.rename(project)
    return project


def entry(record, repo, project):
    from urllib.parse import quote

    return {
        "title": record["title"],
        "git_origin": f"ssh://{record['ssh']}{quote(str(repo))}",
        "default_branch": record["branch"],
        "workspace": str(project / "worktrees" / "dev"),
        "media_root": str(project / "media"),
        "import_receipts": str(project / "imports"),
        **record.get("links", {"dev_url": ""}),
    }


def install(registry, raw, repo, project, folder, source, record):
    suffix = f"\n[projects.{record['id']}]\n" + "".join(
        f"{key} = {json.dumps(value, ensure_ascii=False)}\n"
        for key, value in entry(record, repo, project).items()
    )
    descriptor, temporary = tempfile.mkstemp(prefix=".registry-", dir=registry.parent)
    moved_repo = moved_project = False
    try:
        with os.fdopen(descriptor, "wb") as file:
            file.write(raw.rstrip() + b"\n" + suffix.encode("utf-8"))
            file.flush()
            os.fsync(file.fileno())
        (folder / "repo.git").rename(repo)
        moved_repo = True
        source.rename(project)
        moved_project = True
        os.replace(temporary, registry)
    except BaseException:
        if moved_project:
            project.rename(source)
        if moved_repo:
            repo.rename(folder / "repo.git")
        raise
    finally:
        Path(temporary).unlink(missing_ok=True)


def finish(root, registry, folder, data):
    record = json.loads((folder / "request.json").read_text())
    repo, project = project_paths(root, record["id"])
    commit = git("--git-dir", folder / "repo.git", "rev-parse", "--verify", "HEAD^{commit}")
    source = checkout(folder, repo, record["branch"])
    with (root / ".registry.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        raw = registry.read_bytes()
        if hashlib.sha256(raw).hexdigest() != data["revision"]:
            return {"status": "retry"}
        vacant(root, record["id"])
        install(registry, raw, repo, project, folder, source, record)
    shutil.rmtree(folder, ignore_errors=True)
    # Install post-receive hook and auto-publish static site if present (best-effort).
    try:
        import publish_site
        publish_site.install_post_receive_hook(repo, root, record["id"], registry.name)
        publish_site.publish(root, record["id"], registry_name=registry.name, do_pull=False)
    except Exception:
        pass
    return {"status": "registered", "commit": commit}


def write_registry(registry, data):
    root = registry.parent
    with (root / ".registry.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if hashlib.sha256(registry.read_bytes()).hexdigest() != data["revision"]:
            return {"status": "retry"}
        descriptor, temporary = tempfile.mkstemp(prefix=".registry-", dir=root)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as file:
                file.write(data["contents"])
                file.flush()
                os.fsync(file.fileno())
            os.replace(temporary, registry)
        finally:
            Path(temporary).unlink(missing_ok=True)
    return {"status": "saved"}


def main():
    os.umask(0o077)
    root = Path(__file__).resolve().parents[1]
    actions = ("prepare", "finish", "abort", "write-registry")
    action, ticket, request = sys.argv[1:]
    if action not in actions:
        raise ValueError("Unknown share operation.")
    require(ticket, r"[a-f0-9]{32}", "Invalid upload ticket.")
    data = json.loads(request)
    name = require(data.get("name", "registry.toml"), r"[\w.-]+\.toml", "Invalid registry file name.")
    registry = root / name
    if action == "write-registry":
        print(json.dumps(write_registry(registry, data)))
        return
    stage = root / ".project-shares"
    stage.mkdir(exist_ok=True)
    folder = stage / ticket
    if action == "prepare":
        result = prepare(root, folder, data)
    elif action == "finish":
        result = finish(root, registry, folder, data)
    else:
        if folder.is_dir():
            shutil.rmtree(folder)
        result = {"status": "aborted"}
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError) as error:
        sys.exit(str(error))
    except subprocess.CalledProcessError as error:
        sys.exit(error.stderr.strip() or "Git operation failed.")
