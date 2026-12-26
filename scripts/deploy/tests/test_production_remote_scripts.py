"""Run the scripts the production workflows send to the VPS, over a stdin pipe.

``ssh host bash -se`` reads the script from stdin, and ``docker compose run`` and
``exec`` read stdin too.  A script that lets them is cut off at that command and
still exits 0, so the run passes without deploying anything.
"""

import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
WORKFLOWS = ROOT / ".github/workflows"

# Records each call.  ``compose run`` and ``compose exec`` also drain stdin.
FAKE_COMMAND = """#!/usr/bin/env bash
printf '%s %s\\n' "${0##*/}" "$*" >> "$CALLS"
case "${0##*/} $*" in
  "docker "*" run "* | "docker "*" exec "*) cat > /dev/null ;;
  "git branch "*) echo main ;;
esac
"""
FAKE_COMMANDS = ("curl", "docker", "git", "haproxy", "install", "python3", "systemctl")


def remote_script(workflow: str) -> str:
    text = (WORKFLOWS / workflow).read_text()
    body = text.split("<<'REMOTE'\n", 1)[1].split("\n          REMOTE\n", 1)[0]
    return textwrap.dedent(body) + "\n"


class ProductionRemoteScriptTests(unittest.TestCase):
    def run_remote(self, workflow: str) -> list[str]:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        base = Path(directory.name)
        checkout = base / "trace"
        (checkout / "production-secrets").mkdir(parents=True)
        (checkout / "production-secrets/trace-backend-token").write_text("token\n")
        (checkout / ".env.production.next").write_text("NAME=value\n")
        (checkout / "compose.production.yaml").write_text("services: {}\n")
        commands = base / "bin"
        commands.mkdir()
        for name in FAKE_COMMANDS:
            command = commands / name
            command.write_text(FAKE_COMMAND)
            command.chmod(0o755)
        calls = base / "calls"
        script = (
            remote_script(workflow)
            .replace("/root/trace", str(checkout))
            .replace("/var/lib/trace", str(base / "state"))
        )

        result = subprocess.run(
            ["bash", "-se"],
            input=script,
            env={
                **os.environ,
                "PATH": f"{commands}{os.pathsep}{os.environ['PATH']}",
                "CALLS": str(calls),
            },
            capture_output=True,
            text=True,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        return calls.read_text().splitlines()

    def test_deploy_runs_every_step(self):
        calls = self.run_remote("production-deploy.yml")

        for step in (
            "current --check-heads",
            "scripts/deploy/recreate-changed-services.py",
            "exec -T nginx nginx -s reload",
            "/health",
            "systemctl reload haproxy",
        ):
            self.assertTrue(
                any(step in call for call in calls),
                f"{step!r} never ran; the script stopped after: {calls[-1]}",
            )
        self.assertEqual(calls[-1], "systemctl is-active --quiet haproxy")

    def test_migrations_are_verified_after_they_run(self):
        calls = self.run_remote("production-migrations.yml")

        self.assertIn("run --rm --build migrate", calls[-2])
        self.assertIn("current --check-heads", calls[-1])


if __name__ == "__main__":
    unittest.main()
