from __future__ import annotations

from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from auth.http import install_auth_cors


def test_the_page_can_read_how_long_to_wait() -> None:
    origin = "https://app.trace.test"
    app = FastAPI()
    install_auth_cors(
        app,
        SimpleNamespace(allowed_origins=[origin], desktop_allowed_origins=[]),
    )

    response = TestClient(app).get("/missing", headers={"Origin": origin})

    exposed = response.headers["access-control-expose-headers"]
    assert "Retry-After" in exposed
    assert "X-Request-ID" in exposed
