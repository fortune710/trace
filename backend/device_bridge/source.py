"""A review's source that stays on the user's computer.

It has the shape of the GitHub and uploaded-source readers, so patch generation
and validation work on it unchanged. File contents pass through this process and
are never written anywhere but memory-backed scratch space.
"""

from __future__ import annotations

import subprocess
import tempfile
from pathlib import Path
from typing import Any
from uuid import UUID

from agents.execution.source import patch_paths
from device_bridge.relay import DeviceChannel
from external_repositories.service import ReviewSourceFileError, _is_safe_patch


class DeviceSourceReader:
    def __init__(self, channel: DeviceChannel) -> None:
        self._channel = channel

    def serving(self, review_agent_id: UUID) -> None:
        """Name the agent whose calls follow, for the log."""
        self._channel.review_agent_id = review_agent_id

    def list_paths(
        self, *, path_prefix: str | None, max_results: int, log_context: object
    ) -> tuple[list[str], bool, int]:
        del log_context
        result = self._channel.call(
            "list_paths", {"path_prefix": path_prefix, "max_results": max_results}
        )
        return result["paths"], result["truncated"], result["skipped"]  # type: ignore[return-value]

    def read_file(self, *, path: str, log_context: object) -> str:
        del log_context
        return str(self._channel.call("read_file", {"path": path})["content"])

    def search(self, *, query: str, path_prefix: str | None) -> dict[str, Any]:
        return self._channel.call(
            "search_code", {"query": query, "path_prefix": path_prefix}
        )

    def query_code_map(
        self, *, kind: str | None, path_prefix: str | None
    ) -> dict[str, Any]:
        return self._channel.call(
            "query_code_map", {"kind": kind, "path_prefix": path_prefix}
        )

    def validate_diff(self, *, diff: str, log_context: object) -> bool:
        """Apply the patch to just the files it touches."""
        if not _is_safe_patch(diff):
            return False
        with tempfile.TemporaryDirectory(prefix="trace-local-diff-") as directory:
            root = Path(directory)
            for path in patch_paths(diff):
                try:
                    content = self.read_file(path=path, log_context=log_context)
                except ReviewSourceFileError as error:
                    if error.code == "path_not_found":
                        continue  # The patch creates it.
                    return False
                target = root / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content.encode("utf-8"))
            result = subprocess.run(
                ["git", "apply", "--check", "--whitespace=nowarn", "-"],
                cwd=root,
                input=diff.encode(),
                capture_output=True,
                timeout=10,
                check=False,
            )
        return result.returncode == 0

    def close(self) -> None:
        self._channel.close_review()
