"""The websocket a desktop opens to answer for a local folder."""

from __future__ import annotations

import json
import logging
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from auth.principal import install_principal_context
from auth.tokens import InvalidAccessToken
from device_bridge.relay import DeviceChannel, DeviceUnavailable
from device_bridge.routes import BridgeTimings, install_device_routes
from tests.fake_redis import FakeAsyncRedis, FakeRedis, FakeRedisStore

_URL = "/api/v1/device/connect"
_DEVICE = "0199f2c4-7a10-7c3e-9b1e-0000000000d1"
_FAST = BridgeTimings(tick_seconds=0.02, silence_seconds=5, session_check_seconds=0.05)


@dataclass(frozen=True)
class _Claims:
    user_id: UUID
    session_id: UUID


@dataclass
class Server:
    timings: BridgeTimings = _FAST
    store: FakeRedisStore = field(default_factory=FakeRedisStore)
    user_id: UUID = field(default_factory=uuid4)
    session_id: UUID = field(default_factory=uuid4)
    session_active: bool = True
    pending_work: bool = False

    def __post_init__(self) -> None:
        server = self

        class Tokens:
            def verify(self, token: str) -> _Claims:
                if token != "good":
                    raise InvalidAccessToken("bad")
                return _Claims(server.user_id, server.session_id)

        class Sessions:
            async def is_active(self, *, user_id: UUID, session_id: UUID) -> bool:
                return server.session_active

        app = FastAPI()
        install_principal_context(
            app,
            access_cookie_name="access",
            jwt_service_factory=Tokens,
            session_status_reader_factory=Sessions,
        )
        install_device_routes(
            app,
            redis_factory=lambda: FakeAsyncRedis(server.store),
            allowed_origins={"tauri://localhost"},
            has_pending_work=lambda owner_id, device_id: server.pending_work,
            timings=server.timings,
        )
        self.client = TestClient(app)

    def connect(self, **overrides: str | None):
        headers = {
            "x-trace-client": "desktop",
            "x-trace-device-id": _DEVICE,
            "cookie": "access=good",
            **overrides,
        }
        return self.client.websocket_connect(
            _URL, headers={key: value for key, value in headers.items() if value}
        )

    def channel(self, *, timeout: float = 3) -> DeviceChannel:
        return DeviceChannel(
            FakeRedis(self.store),
            owner_id=self.user_id,
            device_id=_DEVICE,
            review_id=uuid4(),
            timeout_seconds=timeout,
        )


def _beat(socket) -> None:
    """Heartbeat and wait for the reply, so the connection is known to be up."""
    socket.send_text('{"type":"heartbeat"}')
    assert json.loads(socket.receive_text()) == {"type": "heartbeat"}


def _close_code(socket) -> int:
    with pytest.raises(WebSocketDisconnect) as closed:
        socket.receive_text()
    return closed.value.code


def test_a_call_is_passed_to_the_socket_and_its_answer_returned() -> None:
    server = Server()

    with server.connect() as socket, ThreadPoolExecutor() as pool:
        _beat(socket)
        pending = pool.submit(server.channel().call, "read_file", {"path": "a"})
        request = json.loads(socket.receive_text())
        socket.send_text(
            json.dumps(
                {
                    "type": "tool_result",
                    "id": request["id"],
                    "ok": True,
                    "result": {"content": "hello"},
                }
            )
        )

        assert pending.result(timeout=3) == {"content": "hello"}
    assert request["action"] == "read_file"


def test_the_desktop_apps_own_origin_is_allowed() -> None:
    with Server().connect(origin="tauri://localhost") as socket:
        _beat(socket)


@pytest.mark.parametrize(
    "overrides",
    [
        pytest.param({"x-trace-client": None}, id="no desktop header"),
        pytest.param({"x-trace-client": "web"}, id="wrong client"),
        pytest.param({"x-trace-device-id": None}, id="no device id"),
        pytest.param({"x-trace-device-id": "../../x"}, id="not a device id"),
        pytest.param({"origin": "https://evil.example"}, id="a web page"),
    ],
)
def test_a_connection_that_is_not_from_the_desktop_app_is_refused(
    overrides: dict,
) -> None:
    server = Server()

    with pytest.raises(WebSocketDisconnect) as refused, server.connect(**overrides):
        pass

    assert refused.value.code == 1008
    assert server.store.keys() == []


@pytest.mark.parametrize(
    "cookie", [None, "access=stolen"], ids=["no cookie", "bad token"]
)
def test_a_connection_without_a_sign_in_is_closed(cookie: str | None) -> None:
    server = Server()

    with server.connect(cookie=cookie) as socket:
        assert _close_code(socket) == 4401
    assert server.store.keys() == []


def test_a_connection_is_closed_when_its_session_ends() -> None:
    server = Server()

    with server.connect() as socket:
        _beat(socket)
        server.session_active = False

        assert _close_code(socket) == 4401


def test_an_ended_session_cannot_connect() -> None:
    server = Server(session_active=False)

    with server.connect() as socket:
        assert _close_code(socket) == 4401


def test_a_newer_connection_replaces_the_older_one() -> None:
    server = Server()

    with server.connect() as old:
        _beat(old)
        with server.connect() as new:
            _beat(new)
            assert _close_code(old) == 4002
            _beat(new)


def test_an_unused_connection_is_closed() -> None:
    server = Server()

    with server.connect() as socket:
        _beat(socket)
        server.store.advance(601)

        assert _close_code(socket) == 4001


def test_an_unused_connection_stays_while_a_review_needs_it() -> None:
    server = Server(pending_work=True)

    with server.connect() as socket:
        _beat(socket)
        server.store.advance(601)
        time.sleep(0.2)
        _beat(socket)


def test_a_silent_connection_is_closed() -> None:
    server = Server(
        timings=BridgeTimings(
            tick_seconds=0.02, silence_seconds=0.2, session_check_seconds=60
        )
    )

    with server.connect() as socket:
        assert _close_code(socket) == 4008


@pytest.mark.parametrize(
    ("text", "code"),
    [
        ("not json", 4400),
        ('{"type":"upload","files":[]}', 4400),
        ("x" * (2 * 1024 * 1024 + 1), 1009),
    ],
    ids=["not json", "unknown type", "too large"],
)
def test_a_message_outside_the_contract_closes_the_connection(
    text: str, code: int
) -> None:
    with Server().connect() as socket:
        _beat(socket)
        socket.send_text(text)

        assert _close_code(socket) == code


def test_closing_the_socket_fails_the_call_in_flight() -> None:
    server = Server()

    with ThreadPoolExecutor() as pool:
        with server.connect() as socket:
            _beat(socket)
            pending = pool.submit(
                server.channel(timeout=30).call, "read_file", {"path": "a"}
            )
            socket.receive_text()

        with pytest.raises(DeviceUnavailable, match="device_disconnected"):
            pending.result(timeout=3)


def test_connecting_and_disconnecting_are_logged(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO, logger="trace.device_bridge")
    server = Server()

    with server.connect() as socket:
        _beat(socket)
        server.session_active = False
        _close_code(socket)

    lines = [json.loads(record.message) for record in caplog.records]
    events = [(line["event"], line.get("reason")) for line in lines]
    assert events == [
        ("device_connected", None),
        ("device_disconnected", "session_ended"),
    ]
    assert lines[0]["user_id"] == str(server.user_id)
    assert lines[0]["device_id"] == _DEVICE
