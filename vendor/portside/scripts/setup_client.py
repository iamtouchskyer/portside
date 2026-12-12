import argparse
import json
import subprocess
import sys
import tomllib
from pathlib import Path

from client_install import (
    CONFIG,
    LEGACY_CONFIG,
    build_plan,
    install,
    read_config,
    verify_install,
)
from portside_files import project_id


def _default_inbox(project):
    return Path.home() / "Portside" / ".inbox" / project


def _current_server(config):
    source = config
    if not config.exists() and config == CONFIG and LEGACY_CONFIG.exists():
        source = LEGACY_CONFIG
    server = read_config(source).get("server", {})
    ssh = server.get("ssh")
    registry = server.get("registry")
    if not ssh or not registry:
        raise ValueError(f"{config} has no server configuration; use --ssh and --registry.")
    return ssh, registry


def _current_inbox(config, project):
    source = config
    if not config.exists() and config == CONFIG and LEGACY_CONFIG.exists():
        source = LEGACY_CONFIG
    return read_config(source).get("inboxes", {}).get(project, {})


def _write_result(plan, problems):
    if problems:
        print("Install is incomplete:", file=sys.stderr)
        for problem in problems:
            print(f"- {problem}", file=sys.stderr)
        return 1
    print(f"Inbox: {plan.inbox}")
    print(f"Client: {plan.runtime / 'portside_import.py'}")
    print(f"LaunchAgent: {plan.agent_path}")
    print("Verification: OK")
    return 0


def main():
    parser = argparse.ArgumentParser(description="Install, repair, or verify a Portside local inbox client.")
    parser.add_argument("command", nargs="?", choices=("install", "repair", "doctor"))
    parser.add_argument("--ssh", help="Known SSH user@host or SSH alias")
    parser.add_argument("--registry", help="Absolute server registry path")
    parser.add_argument("--project", required=True, type=project_id)
    parser.add_argument("--inbox", type=Path)
    parser.add_argument("--config", type=Path, default=CONFIG)
    parser.add_argument("--reclaim", action="store_true", default=None,
                        help="Remove verified originals from this inbox")
    parser.add_argument("--launch-agent", action="store_true", help="Schedule imports at login on macOS")
    parser.add_argument("--json", action="store_true", help="Print the verifier result as JSON")
    args = parser.parse_args()

    config = args.config.expanduser().absolute()
    existing = _current_inbox(config, args.project)
    inbox = Path(args.inbox or existing.get("path") or _default_inbox(args.project)).expanduser().absolute()
    reclaim = args.reclaim if args.reclaim is not None else bool(existing.get("reclaim", False))
    ssh, registry = args.ssh, args.registry
    try:
        if args.command in (None, "install", "repair") and (not ssh or not registry):
            ssh, registry = _current_server(config)
        if registry and not Path(registry).is_absolute():
            raise ValueError("--registry must be an absolute path.")
        plan = build_plan(args.project, inbox, config, Path(__file__).parent)
        launch_agent = bool(args.launch_agent)
        if args.command == "repair" and sys.platform == "darwin":
            launch_agent = True
        if args.command == "doctor":
            problems = verify_install(plan, require_agent=sys.platform == "darwin")
            if args.json:
                print(json.dumps({"ok": not problems, "problems": problems}, ensure_ascii=False))
            return _write_result(plan, problems)
        install(plan, ssh=ssh, registry=registry, reclaim=reclaim, launch_agent=launch_agent)
        problems = verify_install(plan, require_agent=launch_agent)
        if args.json:
            print(json.dumps({"ok": not problems, "problems": problems}, ensure_ascii=False))
        return _write_result(plan, problems)
    except (OSError, subprocess.SubprocessError, RuntimeError, ValueError, tomllib.TOMLDecodeError) as error:
        if args.json:
            print(json.dumps({"ok": False, "problems": [str(error)]}, ensure_ascii=False))
        else:
            print(f"Portside client setup failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
