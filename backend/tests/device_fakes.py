"""A stand-in for the desktop app, answering from files held in the test."""

from __future__ import annotations

from typing import Any
from uuid import uuid4

from agents.execution.source import CachedSourceReader
from agents.execution.tools import ToolExecutionContext
from device_bridge.source import DeviceSourceReader
from external_repositories.service import ReviewSourceFileError


class FakeChannel:
    def __init__(self, files: dict[str, str] | None = None) -> None:
        self.files = dict(files or {})
        self.calls: list[tuple[str, dict[str, object]]] = []
        self.failure: Exception | None = None
        self.refused: dict[str, str] = {}
        self.closed = False

    def call(self, action: str, parameters: dict[str, object]) -> dict[str, Any]:
        self.calls.append((action, parameters))
        if self.failure is not None:
            raise self.failure
        if action == "read_file":
            path = str(parameters["path"])
            if path in self.refused:
                raise ReviewSourceFileError(self.refused[path])
            if path not in self.files:
                raise ReviewSourceFileError("path_not_found")
            return {"content": self.files[path]}
        if action == "list_paths":
            return {"paths": sorted(self.files), "truncated": False, "skipped": 2}
        if action == "search_code":
            return {
                "matches": [{"path": "a.ts", "line_number": 1, "line": "token"}],
                "truncated": False,
                "files_truncated": False,
                "skipped_paths": 2,
                "skipped_files": 0,
            }
        return {
            "entries": [{"kind": "route", "path": "a.ts", "line": 1, "name": None}],
            "truncated": False,
        }

    def close_review(self) -> None:
        self.closed = True


def device_context(channel: FakeChannel) -> ToolExecutionContext:
    device = DeviceSourceReader(channel)  # type: ignore[arg-type]
    return ToolExecutionContext(
        owner_id=uuid4(),
        source_kind="local",
        source_identifier="local-source",
        source_revision="a" * 64,
        repository_access=CachedSourceReader(device),
        device=device,
        review_id=uuid4(),
    )
