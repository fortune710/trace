"""The relay against a real Redis, through a real websocket."""

from __future__ import annotations

import json
import os
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from redis import Redis
from redis.asyncio import Redis as AsyncRedis

from auth.principal import install_principal_context
from device_bridge.relay import DeviceChannel, DeviceUnavailable
from device_bridge.routes import BridgeTimings, install_device_routes

pytestmark = pytest.mark.integration


@dataclass(frozen=True)
class _Claims:
    user_id: UUID
    session_id: UUID


@pytest.fixture
def redis_url() -> str:
    url = os.environ.get("REDIS_URL")
    if not url:
        pytest.fail("REDIS_URL is required for the relay integration tests")
    return url


@pytest.fixture
def redis(redis_url: str):
    client = Redis.from_url(redis_url, decode_responses=True, socket_timeout=10)
    yield client
    client.close()


def _everything(redis: Redis) -> str:
    """Every relay key and value currently in Redis."""
    held = []
    for key in redis.scan_iter("trace:device:*"):
        kind = redis.type(key)
        value = redis.lrange(key, 0, -1) if kind == "list" else redis.get(key)
        held.append(f"{key}={value}")
    return "\n".join(held)


def test_a_call_round_trips_and_leaves_no_file_text_behind(
    redis_url: str, redis: Redis
) -> None:
    user_id, device_id, marker = uuid4(), str(uuid4()), f"MARKER-{uuid4().hex}"

    class Tokens:
        def verify(self, token: str) -> _Claims:
            return _Claims(user_id, uuid4())

    class Sessions:
        async def is_active(self, *, user_id: UUID, session_id: UUID) -> bool:
            return True

    app = FastAPI()
    install_principal_context(
        app,
        access_cookie_name="access",
        jwt_service_factory=Tokens,
        session_status_reader_factory=Sessions,
    )
    install_device_routes(
        app,
        redis_factory=lambda: AsyncRedis.from_url(redis_url, decode_responses=True),
        allowed_origins=set(),
        has_pending_work=lambda owner_id, device: False,
        timings=BridgeTimings(tick_seconds=0.05, silence_seconds=10),
    )
    channel = DeviceChannel(
        redis,
        owner_id=user_id,
        device_id=device_id,
        review_id=uuid4(),
        timeout_seconds=5,
    )
    headers = {
        "x-trace-client": "desktop",
        "x-trace-device-id": device_id,
        "cookie": "access=token",
    }

    with ThreadPoolExecutor() as pool:
        with TestClient(app).websocket_connect(
            "/api/v1/device/connect", headers=headers
        ) as socket:
            socket.send_text('{"type":"heartbeat"}')
            socket.receive_text()
            presence = f"trace:device:{user_id}:{device_id}:connection"
            assert 0 < redis.ttl(presence) <= 60
            assert 0 < redis.ttl(f"trace:device:{user_id}:{device_id}:active") <= 600

            pending = pool.submit(channel.call, "read_file", {"path": "a"})
            request = json.loads(socket.receive_text())
            socket.send_text(
                json.dumps(
                    {
                        "type": "tool_result",
                        "id": request["id"],
                        "ok": True,
                        "result": {"content": marker},
                    }
                )
            )
            assert pending.result(timeout=5) == {"content": marker}
            assert marker not in _everything(redis)

            in_flight = pool.submit(channel.call, "read_file", {"path": "b"})
            socket.receive_text()

        with pytest.raises(DeviceUnavailable, match="device_disconnected"):
            in_flight.result(timeout=5)

    assert redis.get(presence) is None
    with pytest.raises(DeviceUnavailable, match="device_not_connected"):
        channel.call("read_file", {"path": "a"})
