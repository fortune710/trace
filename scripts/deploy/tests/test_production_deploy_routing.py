"""Run the deploy-routing script from production-deploy.yml against real commits."""

import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
WORKFLOW = ROOT / ".github/workflows/production-deploy.yml"


# Stands in for `gh api`, returning what the step's --jq filters would print.
FAKE_GH = """#!/usr/bin/env bash
case "$2" in
  */workflows/production-deploy.yml/runs\\?*) cat "$FAKE_API/runs" ;;
  */runs/*/jobs\\?*)
    run_id="${2#*/runs/}"
    cat "$FAKE_API/jobs-${run_id%%/*}" 2>/dev/null || true
    ;;
  *) exit 1 ;;
esac
"""


def routing_script() -> str:
    step = WORKFLOW.read_text().split("        id: route\n", 1)[1]
    block = step.split("        run: |\n", 1)[1].split("\n  deploy:\n", 1)[0]
    return textwrap.dedent(block)


class DeployRoutingTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.repo = Path(directory.name) / "repo"
        self.output = Path(directory.name) / "output"
        self.repo.mkdir()
        self.api = Path(directory.name) / "api"
        self.api.mkdir()
        gh = self.api / "gh"
        gh.write_text(FAKE_GH)
        gh.chmod(0o755)
        self.git("init", "--quiet")
        self.before = self.commit({"backend/service.py": "service = 1\n"})
        self.runs({1: (self.before, True)})

    def git(self, *args: str) -> str:
        identity = ["-c", "user.name=test", "-c", "user.email=test@example.invalid"]
        result = subprocess.run(
            ["git", *identity, "-c", "commit.gpgsign=false", *args],
            cwd=self.repo,
            check=True,
            capture_output=True,
            text=True,
        )
        return result.stdout.strip()

    def commit(self, files: dict[str, str]) -> str:
        for name, content in files.items():
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        self.git("add", "--all")
        self.git("commit", "--quiet", "--message", "change")
        return self.git("rev-parse", "HEAD")

    def runs(self, runs: dict[int, tuple[str, bool]]) -> None:
        """Successful workflow runs, newest first: id -> (commit, deploy job ran)."""
        listing = "".join(f"{run_id} {sha}\n" for run_id, (sha, _) in runs.items())
        (self.api / "runs").write_text(listing)
        for run_id, (_, deployed) in runs.items():
            (self.api / f"jobs-{run_id}").write_text("100\n" if deployed else "")

    def route(self, attempt: int = 1) -> str:
        self.output.unlink(missing_ok=True)
        subprocess.run(
            ["bash", "-c", routing_script()],
            cwd=self.repo,
            check=True,
            env={
                **os.environ,
                "PATH": f"{self.api}{os.pathsep}{os.environ['PATH']}",
                "FAKE_API": str(self.api),
                "GITHUB_REPOSITORY": "example/repo",
                "GITHUB_RUN_ATTEMPT": str(attempt),
                "GITHUB_EVENT_NAME": "push",
                "BEFORE_SHA": self.before,
                "GITHUB_SHA": self.git("rev-parse", "HEAD"),
                "GITHUB_OUTPUT": str(self.output),
            },
        )
        return self.output.read_text().strip()

    def test_frontend_only_push_does_not_deploy(self):
        self.commit({"frontend/src/app.ts": "app\n", "frontend/package.json": "{}\n"})

        self.assertEqual(self.route(), "deploy=false")

    def test_frontend_push_retries_a_failed_backend_deploy(self):
        self.before = self.commit({"backend/service.py": "service = 2\n"})
        deployed = self.git("rev-parse", "HEAD~1")
        self.commit({"frontend/src/app.ts": "app\n"})
        self.runs({1: (deployed, True)})

        self.assertEqual(self.route(), "deploy=true")

    def test_runs_that_skipped_deploy_do_not_count_as_deployed(self):
        self.before = self.commit({"backend/service.py": "service = 2\n"})
        deployed = self.git("rev-parse", "HEAD~1")
        self.commit({"frontend/src/app.ts": "app\n"})
        self.runs({2: (self.before, False), 1: (deployed, True)})

        self.assertEqual(self.route(), "deploy=true")

    def test_frontend_push_deploys_when_no_earlier_deploy_is_found(self):
        self.commit({"frontend/src/app.ts": "app\n"})
        self.runs({})

        self.assertEqual(self.route(), "deploy=true")

    def test_rerunning_a_frontend_only_push_deploys(self):
        self.commit({"frontend/src/app.ts": "app\n"})

        self.assertEqual(self.route(attempt=2), "deploy=true")

    def test_backend_push_deploys(self):
        self.commit({"backend/service.py": "service = 2\n"})

        self.assertEqual(self.route(), "deploy=true")

    def test_push_touching_both_deploys(self):
        self.commit({"frontend/src/app.ts": "app\n", "compose.production.yaml": "{}\n"})

        self.assertEqual(self.route(), "deploy=true")

    def test_migration_push_waits_for_the_migration_workflow(self):
        self.commit({"backend/alembic/versions/0001.py": "revision = 1\n"})

        self.assertEqual(self.route(), "deploy=false")

    def test_moving_a_backend_file_into_the_frontend_deploys(self):
        (self.repo / "frontend").mkdir()
        self.git("mv", "backend/service.py", "frontend/service.py")
        self.git("commit", "--quiet", "--message", "move")

        self.assertEqual(self.route(), "deploy=true")


if __name__ == "__main__":
    unittest.main()
