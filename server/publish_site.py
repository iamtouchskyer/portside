#!/usr/bin/env python3
"""Sync a project's Studio dev worktree, generate its nginx route, and backfill empty registry links.

Safe to invoke from:
  1. A bare repo's `post-receive` hook (automatic on every `git push`).
  2. Portside's `updateStudio` action or manual CLI run:
     python3 publish_site.py <project-id> [--registry registry.toml] [--no-pull]
"""

import fcntl
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Dict, Optional

BASE_URL_FALLBACK = "http://jingxiamacstudio.local:8765"
NGINX_BIN = "/opt/homebrew/opt/nginx/bin/nginx"


def parse_registry_project(raw: str, slug: str) -> Optional[Dict[str, str]]:
    """Minimal Python 3.9+ parser for [projects.<slug>] string keys in registry.toml."""
    header = f"[projects.{slug}]"
    lines = raw.splitlines()
    in_section = False
    found = False
    fields: Dict[str, str] = {}
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("["):
            if in_section:
                break
            if stripped == header:
                in_section = True
                found = True
            continue
        if not in_section or not stripped or stripped.startswith("#"):
            continue
        m = re.match(r'^([a-z_]+)\s*=\s*"((?:\\.|[^"\\])*)"\s*$', stripped)
        if m:
            fields[m.group(1)] = json.loads(f'"{m.group(2)}"')
    return fields if found else None


def git(*arguments):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    return subprocess.check_output(
        ["/usr/bin/git", *map(str, arguments)],
        text=True,
        stderr=subprocess.PIPE,
        env=env,
    ).strip()


def detect_base_url(root: Path) -> str:
    env_url = os.environ.get("PORTSIDE_BASE_URL", "").strip().rstrip("/")
    if env_url:
        return env_url
    nginx_conf = root / "nginx.conf"
    if nginx_conf.is_file():
        text = nginx_conf.read_text(encoding="utf-8", errors="ignore")
        port_match = re.search(r"listen\s+[\d.]+:(\d+)", text)
        host_match = re.search(r"server_name\s+([^\s;]+)", text)
        if host_match and port_match:
            host = host_match.group(1).lower()
            return f"http://{host}:{port_match.group(1)}"
    return BASE_URL_FALLBACK


def sync_worktree(workspace: Path, repo: Path, branch: str) -> bool:
    """Fast-forward a clean worktree on the default branch. Returns True if synced/up-to-date."""
    if not (workspace / ".git").exists():
        return False
    current = git("-C", workspace, "branch", "--show-current")
    if current != branch:
        return False
    dirty = git("-C", workspace, "status", "--porcelain")
    if dirty:
        return False
    git("-C", workspace, "pull", "--ff-only", "--", str(repo), branch)
    return True


def discover_site(workspace: Path, slug: str, base_url: str, media_dir: str = "") -> Optional[Dict[str, str]]:
    """Detect static site entry points from portside.json or standard project-map/ convention."""
    manifest_file = workspace / "portside.json"
    if manifest_file.is_file():
        try:
            data = json.loads(manifest_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            data = {}
        if isinstance(data, dict) and data.get("root"):
            site_root = str(data["root"]).strip("/")
            if site_root and (workspace / site_root).is_dir():
                dev_entry = str(data.get("entry") or f"{site_root}/index.html").lstrip("/")
                study_sub = str(data.get("secondary_path") or "").strip("/")
                study_label = str(data.get("secondary_label") or "").strip()
                media_value = data.get("media")
                if media_value is True or media_value == "registry":
                    media_root = media_dir
                elif isinstance(media_value, str) and media_value.strip():
                    candidate = Path(media_value.strip())
                    media_root = str((candidate if candidate.is_absolute() else workspace / candidate).resolve())
                else:
                    media_root = ""
                return {
                    "site_root": site_root,
                    "dev_entry": dev_entry,
                    "dev_url": f"{base_url}/{slug}/{site_root}/",
                    "deploy_url": f"{base_url}/{slug}/{study_sub}/" if study_sub else "",
                    "deploy_label": study_label,
                    "media_root": media_root,
                }

    pm = workspace / "project-map"
    if (pm / "index.html").is_file():
        has_study = (pm / "study" / "index.html").is_file()
        return {
            "site_root": "project-map",
            "dev_entry": "project-map/index.html",
            "dev_url": f"{base_url}/{slug}/project-map/",
            "deploy_url": f"{base_url}/{slug}/project-map/study/" if has_study else "",
            "deploy_label": "学习室" if has_study else "",
            "media_root": "",
        }
    return None


def write_nginx_route(root: Path, slug: str, workspace: Path, site_root: str, media_root: str = "") -> bool:
    """Write routes/<slug>.conf if missing or previously auto-generated by Portside.

    A manifest with an explicit ``media`` root opts into Portside-managed routing even
    when an older hand-written route exists: the whole site tree and the whole media
    tree are served by directory alias, so future pages and uploads need no route edits.
    """
    routes_dir = root / "routes"
    if not routes_dir.is_dir():
        return False
    route_file = routes_dir / f"{slug}.conf"
    marker = "# Auto-generated by Portside publish_site.py"
    owned = bool(media_root)
    if route_file.exists() and not owned:
        existing = route_file.read_text(encoding="utf-8", errors="ignore")
        if not existing.startswith(marker):
            # Respect hand-crafted routes that have not adopted a Portside manifest.
            return False

    target_dir = (workspace / site_root).resolve()
    lines = [
        marker,
        f"location = /{slug} {{ return 302 /{slug}/{site_root}/; }}",
        f"location = /{slug}/ {{ return 302 /{slug}/{site_root}/; }}",
        f"location = /{slug}/{site_root} {{ return 302 /{slug}/{site_root}/; }}",
    ]
    if media_root:
        media_dir = Path(media_root).resolve()
        # Site files are served from the worktree; anything missing falls back to the
        # same relative path under the shared media tree (transcripts, recordings, PDFs).
        lines.append(
            f'location ^~ "/{slug}/{site_root}/" {{ alias "{target_dir}/"; index index.html; '
            f"error_page 404 = @{slug.replace('-', '_')}_media; }}"
        )
        lines.append(
            f"location @{slug.replace('-', '_')}_media {{ root \"{media_dir}\"; "
            f"rewrite ^{re.escape('/' + slug)}/(.*)$ /$1 break; }}"
        )
        lines.append(f'location ^~ "/{slug}/" {{ alias "{media_dir}/"; }}')
    else:
        lines.append(f'location ^~ "/{slug}/{site_root}/" {{ alias "{target_dir}/"; index index.html; }}')
    lines.append("")
    content = "\n".join(lines)
    if route_file.exists() and route_file.read_text(encoding="utf-8", errors="ignore") == content:
        return False
    fd, tmp = tempfile.mkstemp(prefix=f".route-{slug}-", dir=routes_dir)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, 0o644)
        os.replace(tmp, route_file)
    finally:
        Path(tmp).unlink(missing_ok=True)
    return True


def reload_nginx(root: Path) -> bool:
    nginx_conf = root / "nginx.conf"
    if not nginx_conf.is_file() or not Path(NGINX_BIN).exists():
        return False
    # Validate syntax before reload so a bad config can never break Studio nginx.
    check = subprocess.run(
        [NGINX_BIN, "-t", "-p", f"{root}/", "-c", str(nginx_conf)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if check.returncode != 0:
        return False
    reloaded = subprocess.run(
        [NGINX_BIN, "-s", "reload", "-p", f"{root}/", "-c", str(nginx_conf)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    return reloaded.returncode == 0


def _update_section_fields(raw: str, slug: str, updates: Dict[str, str]) -> Optional[str]:
    """Update empty link fields inside [projects.<slug>] while preserving formatting."""
    header = f"[projects.{slug}]"
    lines = raw.splitlines(keepends=True)
    start = None
    for idx, line in enumerate(lines):
        if line.strip() == header:
            start = idx
            break
    if start is None:
        return None
    end = len(lines)
    for idx in range(start + 1, len(lines)):
        if re.match(r"^\s*\[", lines[idx]):
            end = idx
            break

    section = lines[start + 1 : end]
    changed = False
    found_keys = set()
    for i, line in enumerate(section):
        m = re.match(r'^(\s*)([a-z_]+)\s*=\s*"([^"]*)"(\s*)$', line)
        if not m:
            continue
        indent, key, current_val, trailing = m.groups()
        if key in updates:
            found_keys.add(key)
            if not current_val and updates[key]:
                section[i] = f"{indent}{key} = {json.dumps(updates[key], ensure_ascii=False)}\n"
                changed = True
    for key, val in updates.items():
        if key not in found_keys and val:
            section.append(f"{key} = {json.dumps(val, ensure_ascii=False)}\n")
            changed = True
    if not changed:
        return None
    return "".join(lines[: start + 1] + section + lines[end:])


def backfill_registry_links(root: Path, registry: Path, slug: str, site: dict) -> bool:
    if not registry.is_file():
        return False
    updates = {
        "dev_url": site["dev_url"],
        "dev_entry": site["dev_entry"],
        "deploy_url": site["deploy_url"],
        "deploy_label": site["deploy_label"],
    }
    with (root / ".registry.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        raw = registry.read_text(encoding="utf-8")
        updated = _update_section_fields(raw, slug, updates)
        if updated is None:
            return False
        fd, tmp = tempfile.mkstemp(prefix=".registry-", dir=root)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(updated)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, registry)
        finally:
            Path(tmp).unlink(missing_ok=True)
    return True


def install_post_receive_hook(repo: Path, root: Path, slug: str, registry_name: str = "registry.toml") -> Path:
    hooks_dir = repo / "hooks"
    hooks_dir.mkdir(exist_ok=True)
    hook = hooks_dir / "post-receive"
    publish_script = root / "scripts" / "publish_site.py"
    script_body = (
        "#!/bin/sh\n"
        "# Auto-installed by Portside: sync clean Studio worktree and publish static site.\n"
        "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\n"
        f'/usr/bin/python3 -B "{publish_script}" "{slug}" --registry "{registry_name}" >/dev/null 2>&1 || true\n'
    )
    hook.write_text(script_body, encoding="utf-8")
    os.chmod(hook, 0o700)
    return hook


def publish(root: Path, slug: str, registry_name: str = "registry.toml", do_pull: bool = True) -> dict:
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug):
        raise ValueError("Invalid project ID.")
    registry = root / registry_name
    if not registry.is_file():
        raise ValueError(f"Registry not found: {registry}")
    project = parse_registry_project(registry.read_text(encoding="utf-8"), slug)
    if not isinstance(project, dict):
        return {"status": "skipped", "reason": "not-registered"}

    workspace = Path(project["workspace"])
    branch = project.get("default_branch", "main")
    repo = root / "repos" / f"{slug}.git"

    synced = False
    if do_pull and repo.is_dir():
        try:
            synced = sync_worktree(workspace, repo, branch)
        except subprocess.CalledProcessError:
            synced = False

    base_url = detect_base_url(root)
    site = discover_site(workspace, slug, base_url, str(project.get("media_root") or ""))
    route_updated = False
    nginx_reloaded = False
    links_updated = False
    if site:
        route_updated = write_nginx_route(root, slug, workspace, site["site_root"], site.get("media_root", ""))
        if route_updated:
            nginx_reloaded = reload_nginx(root)
        links_updated = backfill_registry_links(root, registry, slug, site)

    return {
        "status": "ok",
        "id": slug,
        "synced": synced,
        "site": site,
        "route_updated": route_updated,
        "nginx_reloaded": nginx_reloaded,
        "links_updated": links_updated,
    }


def main():
    if len(sys.argv) < 2:
        sys.exit("Usage: publish_site.py <project-id> [--registry registry.toml] [--no-pull]")
    slug = sys.argv[1]
    registry_name = "registry.toml"
    do_pull = True
    args = sys.argv[2:]
    i = 0
    while i < len(args):
        if args[i] == "--registry" and i + 1 < len(args):
            registry_name = args[i + 1]
            i += 2
        elif args[i] == "--no-pull":
            do_pull = False
            i += 1
        else:
            i += 1
    root = Path(__file__).resolve().parents[1]
    result = publish(root, slug, registry_name=registry_name, do_pull=do_pull)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError) as error:
        sys.exit(str(error))
