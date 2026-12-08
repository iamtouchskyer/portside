import argparse
import hashlib
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

from portside_files import project_id, real_directory


LABEL = "local.portside-import"
CONFIG = Path.home() / ".config/portside/config.toml"
LEGACY_CONFIG = Path.home() / ".config/lan-project/config.toml"
RUNTIME = Path.home() / ".local/share/portside"


def configure(args, inbox):
    config = args.config
    server = {"ssh": args.ssh, "registry": args.registry}
    if config.exists():
        original = config.read_text()
        current = tomllib.loads(original)
        if any(current["server"].get(key) != value for key, value in server.items()):
            raise ValueError(f"{config} already points to a different LAN host.")
    else:
        original = "[server]\n" + "".join(f"{key} = {json.dumps(value)}\n" for key, value in server.items())
        current = {"server": server}
    new = {"path": str(inbox), "reclaim": args.reclaim}
    existing = current.get("inboxes", {}).get(args.project)
    if existing is not None:
        if any(existing.get(key) != value for key, value in new.items()):
            raise ValueError(f"{args.project} already has a different inbox or cleanup policy in {config}.")
        return
    addition = f"\n[inboxes.{args.project}]\npath = {json.dumps(new['path'], ensure_ascii=False)}\n"
    addition += f"reclaim = {'true' if new['reclaim'] else 'false'}\n"
    config.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    temporary = config.with_name(config.name + ".installing")
    with temporary.open("x") as file:
        file.write(original.rstrip() + "\n" + addition)
    try:
        temporary.chmod(0o600)
        os.replace(temporary, config)
    finally:
        temporary.unlink(missing_ok=True)


def install_launch_agent(config_path):
    suffix = hashlib.sha256(os.fsencode(config_path)).hexdigest()[:12]
    label = LABEL if config_path == CONFIG else f"{LABEL}.{suffix}"
    directory = Path.home() / "Library/LaunchAgents"
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{label}.plist"
    domain = f"gui/{os.getuid()}"
    if path.exists():
        previous = plistlib.loads(path.read_bytes())
        if previous.get("Label") != label:
            raise ValueError(f"Existing launch agent is unrelated: {path}")
        subprocess.run(["launchctl", "bootout", f"{domain}/{label}"], capture_output=True)
    config = {
        "Label": label,
        "ProgramArguments": [sys.executable, "-B", str(RUNTIME / "portside_import.py"), "run", "--config", str(config_path)],
        "RunAtLoad": True,
        "StartInterval": 20,
        "EnvironmentVariables": {"PATH": "/usr/sbin:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin"},
        "StandardOutPath": str(RUNTIME / "import.log"),
        "StandardErrorPath": str(RUNTIME / "import-errors.log"),
    }
    path.write_bytes(plistlib.dumps(config))
    subprocess.run(["plutil", "-lint", str(path)], check=True)
    subprocess.run(["launchctl", "bootstrap", domain, str(path)], check=True)


def main():
    parser = argparse.ArgumentParser(description="Enroll a local inbox for an existing LAN project.")
    parser.add_argument("--ssh", required=True, help="Known SSH user@host or SSH alias")
    parser.add_argument("--registry", required=True, help="Absolute server registry path")
    parser.add_argument("--project", required=True, type=project_id)
    parser.add_argument("--inbox", type=Path)
    parser.add_argument("--config", type=Path, default=CONFIG)
    parser.add_argument("--reclaim", action="store_true", help="Remove verified originals from this inbox")
    parser.add_argument("--launch-agent", action="store_true", help="Schedule imports at login on macOS")
    args = parser.parse_args()
    args.config = args.config.expanduser().absolute()
    if args.launch_agent and sys.platform != "darwin":
        parser.error("--launch-agent requires macOS; use portside_import.py watch on Linux.")
    if args.reclaim and not shutil.which("lsof"):
        parser.error("lsof is required for reclaim mode.")
    if not Path(args.registry).is_absolute():
        parser.error("--registry must be an absolute server path.")
    inbox = (args.inbox or Path.home() / "Portside" / ".inbox" / args.project).expanduser().absolute()
    RUNTIME.mkdir(parents=True, mode=0o700, exist_ok=True)
    inbox.parent.mkdir(parents=True, exist_ok=True)
    real_directory(inbox, create=True)
    if args.config == CONFIG and LEGACY_CONFIG.exists() and not CONFIG.exists():
        CONFIG.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
        shutil.copyfile(LEGACY_CONFIG, CONFIG)
        CONFIG.chmod(0o600)
    configure(args, inbox)
    for name in ("portside_files.py", "portside_import.py"):
        shutil.copyfile(Path(__file__).with_name(name), RUNTIME / name)
    if args.launch_agent:
        install_launch_agent(args.config)
    print(f"Inbox: {inbox}")
    print(f"Client: {RUNTIME / 'portside_import.py'}")


if __name__ == "__main__":
    main()
