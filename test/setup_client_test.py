import contextlib
import importlib
import io
import json
import os
import plistlib
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest import mock


SCRIPTS = Path(__file__).resolve().parents[1] / "vendor/portside/scripts"
sys.path.insert(0, str(SCRIPTS))


class FakeServices:
    def __init__(self):
        self.loaded = {}
        self.bootstrap_fail = False
        self.fail_next_bootstrap = False
        self.launchctl_log = []

    def launchctl(self, args, **kwargs):
        self.launchctl_log.append(args)
        command = args[1]
        if command == "-lint":
            plistlib.loads(Path(args[2]).read_bytes())
            return subprocess_result()
        if command == "bootstrap":
            target_label = plistlib.loads(Path(args[3]).read_bytes())["Label"]
            if (self.bootstrap_fail and target_label != "local.lan-project-import") or self.fail_next_bootstrap:
                self.fail_next_bootstrap = False
                result = subprocess_result(returncode=1, stderr="bootstrap failed")
            else:
                plist = plistlib.loads(Path(args[3]).read_bytes())
                self.loaded[plist["Label"]] = {"last_exit": 0}
                result = subprocess_result()
        elif command == "bootout":
            self.loaded.pop(args[2].rsplit("/", 1)[-1], None)
            result = subprocess_result()
        elif command == "print":
            label = args[2].rsplit("/", 1)[-1]
            if label not in self.loaded:
                result = subprocess_result(returncode=113, stderr="not found")
            else:
                result = subprocess_result(stdout=f"state = not running\nlast exit code = {self.loaded[label]['last_exit']}\n")
        else:
            raise AssertionError(args)
        if kwargs.get("check") and result.returncode:
            raise __import__("subprocess").CalledProcessError(result.returncode, args, result.stdout, result.stderr)
        return result


def subprocess_result(returncode=0, stdout="", stderr=""):
    return __import__("subprocess").CompletedProcess([], returncode, stdout, stderr)


class SetupClientTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.home = Path(self.temporary.name)
        self.environment = mock.patch.dict(os.environ, {"HOME": str(self.home)})
        self.environment.start()
        self.services = FakeServices()
        self.subprocess = mock.patch("client_install.subprocess.run", side_effect=self.services.launchctl)
        self.subprocess.start()
        self.lsof = mock.patch("client_install.shutil.which", return_value="/usr/bin/lsof")
        self.lsof.start()
        self.home_patch = mock.patch("pathlib.Path.home", return_value=self.home)
        self.home_patch.start()
        self.module = importlib.reload(importlib.import_module("client_install"))

    def tearDown(self):
        self.home_patch.stop()
        self.lsof.stop()
        self.subprocess.stop()
        self.environment.stop()
        self.temporary.cleanup()

    def run_setup(self, *arguments):
        import setup_client
        setup_client = importlib.reload(setup_client)
        output = io.StringIO()
        errors = io.StringIO()
        argv = ["setup_client.py", "--project", "demo", "--config", str(self.home / ".config/portside/config.toml")]
        argv.extend(arguments)
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            code = setup_client.main()
        return code, output.getvalue(), errors.getvalue()

    def config(self, body):
        path = self.home / ".config/portside/config.toml"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(textwrap.dedent(body))

    def plan(self):
        state = self.home / ".local/share/portside/install-state.json"
        python = Path(sys.executable)
        if state.is_file():
            python = Path(json.loads(state.read_text())["python"])
        return self.module.build_plan(
            "demo",
            self.home / "Portside/.inbox/demo",
            self.home / ".config/portside/config.toml",
            SCRIPTS,
            python=python,
        )

    def test_fresh_install_verifies_runtime_and_agent(self):
        code, output, errors = self.run_setup(
            "install", "--ssh", "user@example", "--registry", "/srv/registry.toml", "--launch-agent",
        )
        self.assertEqual(code, 0, errors)
        self.assertIn("Verification: OK", output)
        plan = self.plan()
        self.assertTrue((plan.runtime / "portside_import.py").is_file())
        self.assertTrue((plan.runtime / "client_install.py").is_file())
        self.assertTrue(plan.agent_path.is_file())
        self.assertIn(plan.label, self.services.loaded)

    def test_never_exited_agent_is_not_a_failure(self):
        code, _, errors = self.run_setup(
            "install", "--ssh", "user@example", "--registry", "/srv/registry.toml", "--launch-agent",
        )
        self.assertEqual(code, 0, errors)
        self.services.loaded[self.plan().label]["last_exit"] = "(never exited)"
        self.assertFalse(self.module.verify_install(self.plan()))

    def test_repair_adds_missing_agent_and_runtime(self):
        self.config("""
            [server]
            ssh = "user@example"
            registry = "/srv/registry.toml"

            [inboxes.demo]
            path = "HOME/Portside/.inbox/demo"
            reclaim = true
        """.replace("HOME", str(self.home)))
        (self.home / "Portside/.inbox/demo").mkdir(parents=True)
        plan = self.plan()
        self.assertTrue(self.module.verify_install(plan))
        code, _, errors = self.run_setup("repair")
        self.assertEqual(code, 0, errors)
        self.assertFalse(self.module.verify_install(plan))
        state = json.loads((plan.runtime / self.module.STATE_FILE).read_text())
        self.assertEqual(state["label"], plan.label)

    def test_legacy_agent_and_state_are_migrated(self):
        self.config("""
            [server]
            ssh = "user@example"
            registry = "/srv/registry.toml"

            [inboxes.demo]
            path = "HOME/Portside/.inbox/demo"
            reclaim = true
        """.replace("HOME", str(self.home)))
        inbox = self.home / "Portside/.inbox/demo"
        (inbox / ".lan-project").mkdir(parents=True)
        legacy_config = self.home / ".config/lan-project/config.toml"
        legacy_config.parent.mkdir(parents=True)
        legacy_config.write_text("legacy")
        legacy_runtime = self.home / ".local/share/lan-project"
        legacy_runtime.mkdir(parents=True)
        legacy_agent = self.home / "Library/LaunchAgents/local.lan-project-import.plist"
        legacy_agent.parent.mkdir(parents=True)
        legacy_agent.write_bytes(plistlib.dumps({"Label": "local.lan-project-import"}))
        self.services.loaded["local.lan-project-import"] = {"last_exit": 1}
        code, _, errors = self.run_setup("repair")
        self.assertEqual(code, 0, errors)
        self.assertNotIn("local.lan-project-import", self.services.loaded)
        self.assertFalse(legacy_agent.exists())
        self.assertFalse(legacy_config.exists())
        self.assertFalse(legacy_runtime.exists())
        self.assertFalse((inbox / ".lan-project").exists())
        self.assertFalse((self.home / "Library/LaunchAgents/local.lan-project-import.plist.portside-backup").exists())


    def test_legacy_config_is_migrated_without_explicit_server_flags(self):
        old = self.home / ".config/lan-project/config.toml"
        old.parent.mkdir(parents=True)
        old.write_text(textwrap.dedent(f"""
            [server]
            ssh = "user@example"
            registry = "/srv/registry.toml"

            [inboxes.demo]
            path = "{self.home}/Portside/.inbox/demo"
            reclaim = true
        """))
        code, _, errors = self.run_setup("repair")
        self.assertEqual(code, 0, errors)
        config = self.plan().config.read_text()
        self.assertIn('ssh = "user@example"', config)
        self.assertIn("[inboxes.demo]", config)
        self.assertFalse(old.exists())

    def test_runtime_drift_is_reported_and_repaired(self):
        code, _, errors = self.run_setup(
            "install", "--ssh", "user@example", "--registry", "/srv/registry.toml", "--launch-agent",
        )
        self.assertEqual(code, 0, errors)
        plan = self.plan()
        (plan.runtime / "portside_import.py").write_text("tampered\n")
        problems = self.module.verify_install(plan)
        self.assertTrue(any("differs from source" in problem for problem in problems))
        code, _, errors = self.run_setup("repair")
        self.assertEqual(code, 0, errors)
        self.assertFalse(self.module.verify_install(plan))

    def test_failed_reinstall_restores_previous_agent(self):
        code, _, errors = self.run_setup(
            "install", "--ssh", "user@example", "--registry", "/srv/registry.toml", "--launch-agent",
        )
        self.assertEqual(code, 0, errors)
        plan = self.plan()
        previous = plan.agent_path.read_bytes()
        self.services.fail_next_bootstrap = True
        code, _, errors = self.run_setup("repair")
        self.assertNotEqual(code, 0)
        self.assertIn("bootstrap failed", errors)
        self.assertEqual(plan.agent_path.read_bytes(), previous)
        self.assertIn(plan.label, self.services.loaded)

    def test_doctor_reports_drift_as_json(self):
        code, _, errors = self.run_setup(
            "install", "--ssh", "user@example", "--registry", "/srv/registry.toml", "--launch-agent",
        )
        self.assertEqual(code, 0, errors)
        self.services.loaded[self.plan().label]["last_exit"] = 1
        code, output, errors = self.run_setup("doctor", "--json")
        self.assertNotEqual(code, 0)
        result = json.loads(output)
        self.assertFalse(result["ok"])
        self.assertTrue(any("last exit code" in problem for problem in result["problems"]))

    def test_unrelated_agent_label_is_rejected_without_replacement(self):
        plan = self.plan()
        plan.inbox.parent.mkdir(parents=True, exist_ok=True)
        plan.agent_path.parent.mkdir(parents=True)
        unrelated = plistlib.dumps({"Label": "unrelated"})
        plan.agent_path.write_bytes(unrelated)
        code, _, errors = self.run_setup(
            "install", "--ssh", "user@example", "--registry", "/srv/registry.toml", "--launch-agent",
        )
        self.assertNotEqual(code, 0)
        self.assertIn("unrelated", errors)
        self.assertEqual(plan.agent_path.read_bytes(), unrelated)

    def test_legacy_subcommand_compatibility_installs_same_configuration(self):
        code, _, errors = self.run_setup(
            "--ssh", "user@example", "--registry", "/srv/registry.toml", "--launch-agent",
        )
        self.assertEqual(code, 0, errors)
        plan = self.plan()
        self.assertIn("[inboxes.demo]", plan.config.read_text())
        self.assertIn(plan.label, self.services.loaded)

    def test_failed_bootstrap_keeps_legacy_agent(self):
        self.config("""
            [server]
            ssh = "user@example"
            registry = "/srv/registry.toml"

            [inboxes.demo]
            path = "HOME/Portside/.inbox/demo"
            reclaim = true
        """.replace("HOME", str(self.home)))
        (self.home / "Portside/.inbox/demo/.lan-project").mkdir(parents=True)
        legacy_agent = self.home / "Library/LaunchAgents/local.lan-project-import.plist"
        legacy_agent.parent.mkdir(parents=True)
        legacy_agent.write_bytes(plistlib.dumps({"Label": "local.lan-project-import"}))
        self.services.loaded["local.lan-project-import"] = {"last_exit": 1}
        self.services.bootstrap_fail = True
        code, _, errors = self.run_setup("repair")
        self.assertNotEqual(code, 0)
        self.assertIn("bootstrap failed", errors)
        self.assertTrue(legacy_agent.exists())
        self.assertIn("local.lan-project-import", self.services.loaded)
        self.assertTrue((self.home / "Portside/.inbox/demo/.lan-project").exists())


if __name__ == "__main__":
    unittest.main()
