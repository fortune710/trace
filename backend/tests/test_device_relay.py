"""The relay between a review worker and the API process holding a socket."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from uuid import uuid4

import pytest
from redis.exceptions import ConnectionError as RedisConnectionError

from device_bridge.relay import (
    DeviceChannel,
    DeviceConnection,
    DeviceSnapshotMissing,
    DeviceUnavailable,
)
from external_repositories.service import ReviewSourceFileError
from tests.fake_redis import FakeAsyncRedis, FakeRedis, FakeRedisStore

_DEVICE = "0199f2c4-7a10-7c3e-9b1e-0000000000d1"


class Bridge:
    """A connected device and the worker that wants to ask it something."""

    def __init__(self, *, timeout: float = 2.0) -> None:
        self.store = FakeRedisStore()
        self.owner_id = uuid4()
        self.review_id = uuid4()
        self.channel = DeviceChannel(
            FakeRedis(self.store),
            owner_id=self.owner_id,
            device_id=_DEVICE,
            review_id=self.review_id,
            timeout_seconds=timeout,
        )
        self.pool = ThreadPoolExecutor(max_workers=4)

    def connect(self, **overrides: object) -> DeviceConnection:
        values = {"owner_id": self.owner_id, "device_id": _DEVICE, **overrides}
        connection = DeviceConnection(FakeAsyncRedis(self.store), **values)
        asyncio.run(connection.register())
        return connection

    def ask(self, action: str, parameters: dict) -> Future:
        return self.pool.submit(self.channel.call, action, parameters)


def _received(connection: DeviceConnection) -> dict:
    request = asyncio.run(connection.next_request(timeout=2))
    assert request is not None
    return json.loads(request)


def _answer(connection: DeviceConnection, request: dict, result: dict) -> None:
    asyncio.run(
        connection.deliver(
            json.dumps(
                {
                    "type": "tool_result",
                    "id": request["id"],
                    "ok": True,
                    "result": result,
                }
            )
        )
    )


def _fail(connection: DeviceConnection, request: dict, code: str) -> None:
    asyncio.run(
        connection.deliver(
            json.dumps(
                {
                    "type": "tool_result",
                    "id": request["id"],
                    "ok": False,
                    "error": {"code": code},
                }
            )
        )
    )


def test_a_call_reaches_the_device_and_its_answer_comes_back() -> None:
    bridge = Bridge()
    connection = bridge.connect()

    pending = bridge.ask("read_file", {"path": "src/app.ts"})
    request = _received(connection)
    _answer(connection, request, {"content": "hello"})

    assert pending.result(timeout=3) == {"content": "hello"}
    assert request == {
        "type": "tool_call",
        "id": request["id"],
        "review_id": str(bridge.review_id),
        "action": "read_file",
        "parameters": {"path": "src/app.ts"},
    }


def test_no_connection_fails_at_once() -> None:
    bridge = Bridge(timeout=30)
    started = time.monotonic()

    with pytest.raises(DeviceUnavailable, match="device_not_connected"):
        bridge.channel.call("read_file", {"path": "a"})

    assert time.monotonic() - started < 1


def test_a_silent_device_times_out_and_a_late_answer_is_ignored() -> None:
    bridge = Bridge(timeout=0.2)
    connection = bridge.connect()

    pending = bridge.ask("read_file", {"path": "a"})
    request = _received(connection)
    with pytest.raises(DeviceUnavailable, match="device_timeout"):
        pending.result(timeout=3)
    _answer(connection, request, {"content": "too late"})

    second = bridge.ask("read_file", {"path": "b"})
    _answer(connection, _received(connection), {"content": "b"})
    assert second.result(timeout=3) == {"content": "b"}


def test_parallel_calls_get_their_own_answers() -> None:
    bridge = Bridge()
    connection = bridge.connect()

    first = bridge.ask("read_file", {"path": "first"})
    second = bridge.ask("read_file", {"path": "second"})
    requests = [_received(connection), _received(connection)]
    for request in reversed(requests):
        _answer(connection, request, {"content": request["parameters"]["path"]})

    assert first.result(timeout=3) == {"content": "first"}
    assert second.result(timeout=3) == {"content": "second"}


def test_an_answer_to_a_call_this_connection_was_not_given_is_dropped() -> None:
    bridge = Bridge()
    connection = bridge.connect()
    before = bridge.store.keys()

    _answer(connection, {"id": "someone-elses-call"}, {"content": "planted"})

    assert bridge.store.keys() == before


def test_the_connection_record_expires_without_a_heartbeat() -> None:
    bridge = Bridge(timeout=0.2)
    connection = bridge.connect()

    bridge.store.advance(40)
    assert asyncio.run(connection.heartbeat()) is True
    bridge.store.advance(40)
    pending = bridge.ask("read_file", {"path": "a"})
    assert _received(connection)["action"] == "read_file"
    with pytest.raises(DeviceUnavailable):
        pending.result(timeout=3)

    bridge.store.advance(61)
    with pytest.raises(DeviceUnavailable, match="device_not_connected"):
        bridge.channel.call("read_file", {"path": "a"})


def test_a_second_connection_replaces_the_first() -> None:
    bridge = Bridge()
    old = bridge.connect()
    new = bridge.connect()

    assert asyncio.run(old.heartbeat()) is False
    assert asyncio.run(old.is_current()) is False
    pending = bridge.ask("read_file", {"path": "a"})
    _answer(new, _received(new), {"content": "from the new one"})
    assert pending.result(timeout=3) == {"content": "from the new one"}

    # Closing the replaced connection must not remove the new one.
    asyncio.run(old.unregister())
    assert asyncio.run(new.is_current()) is True


def test_a_connection_is_idle_after_ten_minutes_without_a_call() -> None:
    bridge = Bridge(timeout=0.2)
    connection = bridge.connect()
    assert asyncio.run(connection.is_idle()) is False

    bridge.store.advance(599)
    assert asyncio.run(connection.is_idle()) is False
    bridge.store.advance(2)
    assert asyncio.run(connection.is_idle()) is True

    asyncio.run(connection.touch())
    assert asyncio.run(connection.is_idle()) is False


def test_disconnecting_fails_the_calls_in_flight_at_once() -> None:
    bridge = Bridge(timeout=30)
    connection = bridge.connect()

    pending = bridge.ask("read_file", {"path": "a"})
    _received(connection)
    asyncio.run(connection.unregister())

    with pytest.raises(DeviceUnavailable, match="device_disconnected"):
        pending.result(timeout=3)
    with pytest.raises(DeviceUnavailable, match="device_not_connected"):
        bridge.channel.call("read_file", {"path": "a"})


@pytest.mark.parametrize(
    "code", ["path_not_found", "path_excluded", "file_too_large", "file_not_utf8"]
)
def test_a_file_error_keeps_its_code(code: str) -> None:
    bridge = Bridge()
    connection = bridge.connect()

    pending = bridge.ask("read_file", {"path": "a"})
    _fail(connection, _received(connection), code)

    with pytest.raises(ReviewSourceFileError) as error:
        pending.result(timeout=3)
    assert error.value.code == code


def test_a_missing_private_copy_is_its_own_error() -> None:
    bridge = Bridge()
    connection = bridge.connect()

    pending = bridge.ask("read_file", {"path": "a"})
    _fail(connection, _received(connection), "snapshot_missing")

    with pytest.raises(DeviceSnapshotMissing):
        pending.result(timeout=3)


def test_an_answer_outside_the_contract_is_an_error_not_data() -> None:
    bridge = Bridge()
    connection = bridge.connect()

    pending = bridge.ask("read_file", {"path": "a"})
    _answer(connection, _received(connection), {"content": "x", "extra": "y"})

    with pytest.raises(ReviewSourceFileError, match="invalid_result"):
        pending.result(timeout=3)


def test_a_request_outside_the_contract_is_never_sent() -> None:
    bridge = Bridge()
    connection = bridge.connect()

    with pytest.raises(ReviewSourceFileError, match="invalid_request"):
        bridge.channel.call("read_file", {"path": "x" * 2000})

    assert asyncio.run(connection.next_request(timeout=0.05)) is None


def test_another_users_worker_cannot_reach_the_device() -> None:
    bridge = Bridge()
    bridge.connect()
    stranger = DeviceChannel(
        FakeRedis(bridge.store),
        owner_id=uuid4(),
        device_id=_DEVICE,
        review_id=uuid4(),
    )

    with pytest.raises(DeviceUnavailable):
        stranger.call("read_file", {"path": "a"})


def test_closing_a_review_tells_the_device_and_does_not_wait() -> None:
    bridge = Bridge(timeout=30)
    connection = bridge.connect()

    bridge.channel.close_review()

    assert _received(connection) == {
        "type": "review_closed",
        "review_id": str(bridge.review_id),
    }


def test_closing_a_review_with_no_device_is_not_an_error() -> None:
    Bridge().channel.close_review()


def test_a_redis_outage_is_reported_as_an_unavailable_device() -> None:
    class Broken:
        def get(self, key: str) -> None:
            raise RedisConnectionError("boom")

    channel = DeviceChannel(
        Broken(), owner_id=uuid4(), device_id=_DEVICE, review_id=uuid4()
    )

    with pytest.raises(DeviceUnavailable, match="relay_unavailable"):
        channel.call("read_file", {"path": "a"})


def test_each_call_is_logged_without_file_text_or_the_search_words(
    caplog: pytest.LogCaptureFixture,
) -> None:
    bridge = Bridge()
    connection = bridge.connect()
    caplog.set_level(logging.INFO, logger="trace.device_bridge")

    pending = bridge.ask("search_code", {"query": "SECRET-WORDS", "path_prefix": None})
    _answer(
        connection,
        _received(connection),
        {
            "matches": [{"path": "a", "line_number": 1, "line": "SECRET-LINE"}],
            "truncated": False,
            "files_truncated": False,
            "skipped_paths": 0,
            "skipped_files": 0,
        },
    )
    pending.result(timeout=3)

    lines = [json.loads(record.message) for record in caplog.records]
    completed = [line for line in lines if line["event"] == "device_call_completed"]
    assert len(completed) == 1
    assert completed[0]["action"] == "search_code"
    assert completed[0]["outcome"] == "ok"
    assert completed[0]["query_characters"] == len("SECRET-WORDS")
    assert completed[0]["result_bytes"] > 0
    assert completed[0]["duration_ms"] >= 0
    assert "SECRET" not in caplog.text


def test_calls_can_be_made_from_several_threads_at_once() -> None:
    bridge = Bridge(timeout=3)
    connection = bridge.connect()
    stop = threading.Event()

    def device() -> None:
        while not stop.is_set():
            request = asyncio.run(connection.next_request(timeout=0.05))
            if request is not None:
                parsed = json.loads(request)
                _answer(connection, parsed, {"content": parsed["parameters"]["path"]})

    worker = threading.Thread(target=device)
    worker.start()
    try:
        pending = [bridge.ask("read_file", {"path": str(n)}) for n in range(20)]
        assert [item.result(timeout=5)["content"] for item in pending] == [
            str(n) for n in range(20)
        ]
    finally:
        stop.set()
        worker.join()
