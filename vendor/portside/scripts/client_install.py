import hashlib
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import time
import tomllib
from dataclasses import dataclass
from pathlib import Path

from portside_files import atomic_json, project_id, real_directory


LABEL = "local.portside-import"
LEGACY_LABEL = "local.lan-project-import"
CONFIG = Path.home() / ".config/portside/config.toml"
LEGACY_CONFIG = Path.home() / ".config/lan-project/config.toml"
RUNTIME = Path.home() / ".local/share/portside"
LEGACY_RUNTIME = Path.home() / ".local/share/lan-project"
STATE_FILE = "install-state.json"
RUNTIME_FILES = ("portside_files.py", "portside_import.py")
INSTALLER_FILE = "client_install.py"


@dataclass(frozen=True)
class InstallPlan:
    project: str
    inbox: Path
    config: Path
    runtime: Path
    source: Path
    python: Path
    label: str
    agent_path: Path


def build_plan(project, inbox, config, source, python=None):
    config = Path(config).expanduser().absolute()
    suffix = hashlib.sha256(os.fsencode(config)).hexdigest()[:12]
    label = LABEL if config == CONFIG else f"{LABEL}.{suffix}"
    return InstallPlan(
        project=project_id(project),
        inbox=Path(inbox).expanduser().absolute(),
        config=config,
        runtime=Path(RUNTIME),
        source=Path(source),
        python=Path(python or sys.executable),
        label=label,
        agent_path=Path.home() / "Library/LaunchAgents" / f"{label}.plist",
    )


def read_config(path):
    try:
        return tomllib.loads(path.read_text())
    except FileNotFoundError:
        return {}


def _atomic_write(path, body, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(body)
            file.flush()
            os.fsync(file.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def restore_file(path, previous, mode):
    if previous is None:
        path.unlink(missing_ok=True)
    else:
        _atomic_write(path, previous, mode)


def configure_server_and_inbox(plan, ssh, registry, reclaim):
    config = plan.config
    file_previous = config.read_bytes() if config.exists() else None
    source = file_previous
    if source is None and config == CONFIG and LEGACY_CONFIG.exists():
        source = LEGACY_CONFIG.read_bytes()
    original = source.decode("utf-8") if source is not None else ""
    current = tomllib.loads(original) if original else {}
    server = {"ssh": ssh, "registry": registry}
    if current.get("server") and any(current["server"].get(key) != value for key, value in server.items()):
        raise ValueError(f"{config} already points to a different LAN host.")
    desired = {"path": str(plan.inbox), "reclaim": bool(reclaim)}
    existing = current.get("inboxes", {}).get(plan.project)
    if existing is not None:
        if existing.get("path") != desired["path"] or bool(existing.get("reclaim", False)) != desired["reclaim"]:
            raise ValueError(f"{plan.project} already has a different inbox or cleanup policy in {config}.")
        if file_previous is None:
            _atomic_write(config, source, 0o600)
        return file_previous
    body = original.rstrip() + "\n"
    if not current.get("server"):
        body += "[server]\n" + "".join(f"{key} = {json.dumps(value)}\n" for key, value in server.items())
    body += f"\n[inboxes.{plan.project}]\npath = {json.dumps(desired['path'], ensure_ascii=False)}\n"
    body += f"reclaim = {'true' if reclaim else 'false'}\n"
    _atomic_write(config, body.encode("utf-8"), 0o600)
    return file_previous


def _atomic_copy(source, destination):
    destination.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=destination.parent, prefix=f".{destination.name}.")
    os.close(fd)
    try:
        shutil.copyfile(source, temporary)
        os.chmod(temporary, 0o644)
        os.replace(temporary, destination)
    finally:
        Path(temporary).unlink(missing_ok=True)


def write_runtime(plan):
    plan.runtime.mkdir(parents=True, mode=0o700, exist_ok=True)
    for name in RUNTIME_FILES:
        _atomic_copy(plan.source / name, plan.runtime / name)
    installer = plan.source / "client_install.py"
    if installer.is_file():
        _atomic_copy(installer, plan.runtime / installer.name)


def source_hashes(plan):
    result = {}
    for name in RUNTIME_FILES:
        result[name] = hashlib.sha256((plan.source / name).read_bytes()).hexdigest()
    if (plan.source / INSTALLER_FILE).is_file():
        result[INSTALLER_FILE] = hashlib.sha256((plan.source / INSTALLER_FILE).read_bytes()).hexdigest()
    return result


def write_state(plan):
    atomic_json(plan.runtime / STATE_FILE, {
        "format": 1,
        "installed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "label": plan.label,
        "project": plan.project,
        "python": str(plan.python),
        "runtime": str(plan.runtime),
        "source_sha256": source_hashes(plan),
    })


def _agent_definition(plan, config_path):
    return {
        "Label": plan.label,
        "ProgramArguments": [
            str(plan.python), "-B", str(plan.runtime / "portside_import.py"),
            "run", "--config", str(config_path),
        ],
        "RunAtLoad": True,
        "StartInterval": 20,
        "EnvironmentVariables": {"PATH": "/usr/sbin:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"},
        "StandardOutPath": str(plan.runtime / "import.log"),
        "StandardErrorPath": str(plan.runtime / "import-errors.log"),
    }


def install_launch_agent(plan):
    domain = f"gui/{os.getuid()}"
    plan.agent_path.parent.mkdir(parents=True, exist_ok=True)
    previous = plan.agent_path.read_bytes() if plan.agent_path.exists() else None
    if previous is not None:
        old = plistlib.loads(previous)
        if old.get("Label") != plan.label:
            raise ValueError(f"Existing launch agent is unrelated: {plan.agent_path}")
        subprocess.run(["launchctl", "bootout", f"{domain}/{plan.label}"], capture_output=True)
    _atomic_write(plan.agent_path, plistlib.dumps(_agent_definition(plan, plan.config)), 0o644)
    try:
        subprocess.run(["plutil", "-lint", str(plan.agent_path)], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        subprocess.run(["launchctl", "bootstrap", domain, str(plan.agent_path)], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    except Exception as error:
        restore_launch_agent(plan, previous)
        detail = getattr(error, "stderr", None)
        if isinstance(detail, bytes):
            detail = detail.decode("utf-8", "replace")
        raise RuntimeError(detail.strip() if detail else str(error)) from error
    return previous


def restore_launch_agent(plan, previous):
    domain = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", f"{domain}/{plan.label}"], capture_output=True)
    if previous is None:
        plan.agent_path.unlink(missing_ok=True)
        return
    _atomic_write(plan.agent_path, previous, 0o644)
    subprocess.run(["launchctl", "bootstrap", domain, str(plan.agent_path)], capture_output=True)


def stop_legacy_agent(plan):
    path = Path.home() / "Library/LaunchAgents" / f"{LEGACY_LABEL}.plist"
    if not path.exists():
        return None
    body = path.read_bytes()
    previous = plistlib.loads(body)
    if previous.get("Label") != LEGACY_LABEL:
        raise ValueError(f"Existing legacy launch agent is unrelated: {path}")
    domain = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", f"{domain}/{LEGACY_LABEL}"], capture_output=True)
    backup = path.with_name(f"{path.name}.portside-backup")
    if backup.exists():
        backup.unlink()
    path.rename(backup)
    return path, backup, body


def delete_legacy_backup(staged):
    if staged:
        staged[1].unlink(missing_ok=True)


def restore_legacy_agent(staged):
    if not staged:
        return
    path, backup, _ = staged
    path.unlink(missing_ok=True)
    if backup.exists():
        backup.rename(path)
        subprocess.run(["launchctl", "bootstrap", f"gui/{os.getuid()}", str(path)],
                       capture_output=True)


def backup_legacy_state(plan):
    candidates = [plan.inbox / ".lan-project"]
    if plan.config == CONFIG:
        candidates[:0] = [LEGACY_CONFIG, LEGACY_RUNTIME]
    moved = []
    for path in candidates:
        if not path.exists():
            continue
        destination = path.with_name(f"{path.name}.portside-migrated")
        if destination.exists():
            destination = path.with_name(f"{path.name}.portside-migrated-{int(time.time())}")
        path.rename(destination)
        moved.append((path, destination))
    return moved


def _runtime_hashes(plan):
    names = (*RUNTIME_FILES, INSTALLER_FILE)
    return {
        name: hashlib.sha256((plan.runtime / name).read_bytes()).hexdigest()
        for name in names
        if (plan.runtime / name).is_file()
    }


def verify_install(plan, *, require_agent=True):
    problems = []
    bundled = {name: hashlib.sha256((plan.source / name).read_bytes()).hexdigest() for name in RUNTIME_FILES}
    if (plan.source / INSTALLER_FILE).is_file():
        bundled[INSTALLER_FILE] = hashlib.sha256((plan.source / INSTALLER_FILE).read_bytes()).hexdigest()
    state_path = plan.runtime / STATE_FILE
    if not state_path.is_file():
        problems.append(f"missing install state {state_path}")
    else:
        try:
            state = json.loads(state_path.read_text())
        except (OSError, ValueError) as error:
            problems.append(f"invalid install state {state_path}: {error}")
        else:
            if state.get("source_sha256") != bundled:
                problems.append(f"installed runtime metadata differs from source: {state_path}")
            if state.get("label") != plan.label:
                problems.append(f"installed state label is {state.get('label')!r}, expected {plan.label!r}")
            if state.get("python") != str(plan.python):
                problems.append(f"installed Python is {state.get('python')!r}, expected {str(plan.python)!r}")
    config = read_config(plan.config)
    if not config.get("server"):
        problems.append(f"missing server configuration in {plan.config}")
    inbox = config.get("inboxes", {}).get(plan.project)
    if not inbox:
        problems.append(f"missing inbox configuration for {plan.project}")
    else:
        if inbox.get("path") != str(plan.inbox):
            problems.append(f"inbox path is {inbox.get('path')!r}, expected {str(plan.inbox)!r}")
    try:
        real_directory(plan.inbox)
    except ValueError as error:
        problems.append(str(error))
    expected = source_hashes(plan)
    actual = _runtime_hashes(plan)
    for name in expected:
        if name not in actual:
            problems.append(f"missing runtime file {plan.runtime / name}")
        elif actual[name] != expected[name]:
            problems.append(f"runtime file differs from source: {plan.runtime / name}")
    if not require_agent:
        return problems
    if not plan.agent_path.is_file():
        problems.append(f"missing launch agent {plan.agent_path}")
    else:
        try:
            agent = plistlib.loads(plan.agent_path.read_bytes())
        except Exception as error:
            problems.append(f"invalid launch agent {plan.agent_path}: {error}")
        else:
            arguments = agent.get("ProgramArguments", [])
            if agent.get("Label") != plan.label:
                problems.append(f"launch agent label is {agent.get('Label')!r}, expected {plan.label!r}")
            if str(plan.runtime / "portside_import.py") not in arguments:
                problems.append("launch agent does not point at the installed importer")
    domain = f"gui/{os.getuid()}"
    result = subprocess.run(["launchctl", "print", f"{domain}/{plan.label}"],
                            capture_output=True, text=True)
    if result.returncode:
        problems.append(f"launch agent is not loaded: {plan.label}")
    else:
        detail = result.stdout
        for line in detail.splitlines():
            if "last exit code =" in line and not line.strip().endswith("= 0") and "(never exited)" not in line:
                problems.append(line.strip())
    legacy = subprocess.run(["launchctl", "print", f"{domain}/{LEGACY_LABEL}"],
                            capture_output=True, text=True)
    if legacy.returncode == 0:
        problems.append(f"legacy launch agent is still loaded: {LEGACY_LABEL}")
    return problems


def install(plan, *, ssh, registry, reclaim, launch_agent=True):
    if launch_agent and sys.platform != "darwin":
        raise ValueError("--launch-agent requires macOS; use portside_import.py watch on Linux.")
    if reclaim and not shutil.which("lsof"):
        raise ValueError("lsof is required to check for active writers before reclaiming files.")
    plan.inbox.parent.mkdir(parents=True, exist_ok=True)
    real_directory(plan.inbox, create=True)
    previous_config = configure_server_and_inbox(plan, ssh, registry, reclaim)
    staged = stop_legacy_agent(plan) if launch_agent else None
    previous_agent = plan.agent_path.read_bytes() if plan.agent_path.exists() else None
    agent_installed = False
    try:
        write_runtime(plan)
        if launch_agent:
            install_launch_agent(plan)
            agent_installed = True
        write_state(plan)
        problems = verify_install(plan, require_agent=launch_agent)
        if problems:
            raise RuntimeError("; ".join(problems))
    except Exception:
        if agent_installed:
            restore_launch_agent(plan, previous_agent)
        restore_legacy_agent(staged)
        restore_file(plan.config, previous_config, 0o600)
        raise
    delete_legacy_backup(staged)
    backup_legacy_state(plan)
    return plan
