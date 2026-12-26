from __future__ import annotations

import threading
import time
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient

from audit import emit
from auth.errors import AuthError, install_auth_error_handlers


class _StuckRecorder:
    def __init__(self) -> None:
        self.release = threading.Event()
        self.written = threading.Event()
        self.thread = ""

    def create_event(self, **event: Any) -> None:
        self.thread = threading.current_thread().name
        self.release.wait(5)
        self.written.set()


def test_a_stuck_audit_write_does_not_hold_the_response(monkeypatch) -> None:
    monkeypatch.setattr(emit, "AUDIT_WAIT_SECONDS", 0.05)
    recorder = _StuckRecorder()
    app = FastAPI()
    install_auth_error_handlers(app, audit_recorder=recorder)

    @app.get("/busy")
    async def busy() -> None:
        raise AuthError(
            code="search_db_pool_exhausted",
            message="Search is busy.",
            status_code=503,
            event="search",
            reason="pool",
        )

    started = time.monotonic()
    response = TestClient(app).get("/busy")
    elapsed = time.monotonic() - started
    still_writing = not recorder.written.is_set()
    recorder.release.set()

    assert response.status_code == 503
    assert response.json()["error"]["code"] == "search_db_pool_exhausted"
    assert still_writing
    assert elapsed < 2
    assert recorder.thread.startswith("audit-enqueue")
    # The record is late, not lost.
    assert recorder.written.wait(2)
