"""Carry tool calls between a review worker and the API holding a device socket.

An open websocket lives in one API process, so the worker cannot use it
directly. Redis records which connection a device has and carries each request
and its answer. Every key expires, and production Redis never writes to disk.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any
from uuid import UUID, uuid4

from redis.exceptions import RedisError

from device_bridge.protocol import (
    ProtocolError,
    ToolFailed,
    ToolSucceeded,
    parse_device_message,
    parse_result,
    parse_server_message,
)
from external_repositories.service import ReviewSourceFileError

logger = logging.getLogger("trace.device_bridge")

# How long a connection is believed to exist without a heartbeat.
PRESENCE_SECONDS = 60
# How long a connection may go without a tool call before it counts as unused.
IDLE_SECONDS = 600
CALL_TIMEOUT_SECONDS = 30.0
# How long an unread request or answer is kept.
QUEUE_SECONDS = 60


def log_event(event: str, **fields: object) -> None:
    """Emit one JSON object; callers must only supply approved metadata."""
    logger.info(json.dumps({"event": event, **fields}, default=str, sort_keys=True))


class DeviceUnavailable(RuntimeError):
    """The computer holding the folder cannot answer right now."""


class DeviceSnapshotMissing(RuntimeError):
    """The desktop no longer has its copy of the folder for this review."""


def presence_key(owner_id: UUID, device_id: str) -> str:
    return f"trace:device:{owner_id}:{device_id}:connection"


def _activity_key(owner_id: UUID, device_id: str) -> str:
    return f"trace:device:{owner_id}:{device_id}:active"


def _requests_key(connection_id: str) -> str:
    return f"trace:device:connection:{connection_id}:requests"


def _reply_key(call_id: str) -> str:
    return f"trace:device:reply:{call_id}"


class DeviceChannel:
    """The review worker's side: ask the desktop for one thing and wait."""

    def __init__(
        self,
        redis: Any,
        *,
        owner_id: UUID,
        device_id: str,
        review_id: UUID,
        review_agent_id: UUID | None = None,
        timeout_seconds: float = CALL_TIMEOUT_SECONDS,
    ) -> None:
        self._redis = redis
        self._owner_id = owner_id
        self._device_id = device_id
        self._review_id = review_id
        self.review_agent_id = review_agent_id
        self._timeout_seconds = timeout_seconds

    def call(self, action: str, parameters: dict[str, object]) -> dict[str, object]:
        call_id = uuid4().hex
        try:
            request = parse_server_message(
                {
                    "type": "tool_call",
                    "id": call_id,
                    "review_id": str(self._review_id),
                    "action": action,
                    "parameters": parameters,
                }
            )
        except ProtocolError:
            raise ReviewSourceFileError("invalid_request") from None
        started = time.monotonic()
        outcome = "ok"
        result_bytes = 0
        try:
            answer = self._exchange(call_id, request.model_dump_json())
            result_bytes = len(answer.encode())
            return self._read_answer(action, answer)
        except (DeviceUnavailable, DeviceSnapshotMissing) as error:
            outcome = str(error)
            raise
        except ReviewSourceFileError as error:
            outcome = error.code
            raise
        finally:
            query = parameters.get("query")
            log_event(
                "device_call_completed",
                review_id=self._review_id,
                review_agent_id=self.review_agent_id,
                action=action,
                outcome=outcome,
                duration_ms=round((time.monotonic() - started) * 1000),
                result_bytes=result_bytes,
                **({"query_characters": len(str(query))} if query else {}),
            )

    def close_review(self) -> None:
        """Tell the desktop it can delete its copy. Best effort, never waits."""
        try:
            connection_id = self._redis.get(
                presence_key(self._owner_id, self._device_id)
            )
            if connection_id is None:
                return
            message = parse_server_message(
                {"type": "review_closed", "review_id": str(self._review_id)}
            )
            key = _requests_key(connection_id)
            self._redis.rpush(key, message.model_dump_json())
            self._redis.expire(key, QUEUE_SECONDS)
        except RedisError:
            log_event("device_review_close_unsent", review_id=self._review_id)

    def _exchange(self, call_id: str, request: str) -> str:
        try:
            connection_id = self._redis.get(
                presence_key(self._owner_id, self._device_id)
            )
            if connection_id is None:
                raise DeviceUnavailable("device_not_connected")
            self._redis.set(
                _activity_key(self._owner_id, self._device_id), "1", ex=IDLE_SECONDS
            )
            key = _requests_key(connection_id)
            self._redis.rpush(key, request)
            self._redis.expire(key, QUEUE_SECONDS)
            answered = self._redis.blpop(
                [_reply_key(call_id)], timeout=self._timeout_seconds
            )
        except RedisError:
            raise DeviceUnavailable("relay_unavailable") from None
        if answered is None:
            raise DeviceUnavailable("device_timeout")
        return answered[1]

    def _read_answer(self, action: str, answer: str) -> dict[str, object]:
        try:
            message = parse_device_message(answer)
            if isinstance(message, ToolSucceeded):
                return parse_result(action, message.result)
        except ProtocolError:
            raise ReviewSourceFileError("invalid_result") from None
        if not isinstance(message, ToolFailed):
            raise ReviewSourceFileError("invalid_result")
        code = message.error.code
        if code == "device_disconnected":
            raise DeviceUnavailable(code)
        if code == "snapshot_missing":
            raise DeviceSnapshotMissing(code)
        raise ReviewSourceFileError(code)


class DeviceConnection:
    """The API's side of one open socket."""

    def __init__(self, redis: Any, *, owner_id: UUID, device_id: str) -> None:
        self._redis = redis
        self._owner_id = owner_id
        self._device_id = device_id
        self.connection_id = uuid4().hex
        self._unanswered: set[str] = set()

    async def register(self) -> None:
        """Become the device's connection, replacing any earlier one."""
        await self._redis.set(
            presence_key(self._owner_id, self._device_id),
            self.connection_id,
            ex=PRESENCE_SECONDS,
        )
        await self.touch()

    async def is_current(self) -> bool:
        holder = await self._redis.get(presence_key(self._owner_id, self._device_id))
        return holder is None or holder == self.connection_id

    async def heartbeat(self) -> bool:
        """Keep the record alive. False once another connection has replaced this."""
        if not await self.is_current():
            return False
        await self._redis.set(
            presence_key(self._owner_id, self._device_id),
            self.connection_id,
            ex=PRESENCE_SECONDS,
        )
        return True

    async def touch(self) -> None:
        await self._redis.set(
            _activity_key(self._owner_id, self._device_id), "1", ex=IDLE_SECONDS
        )

    async def is_idle(self) -> bool:
        return not await self._redis.exists(
            _activity_key(self._owner_id, self._device_id)
        )

    async def next_request(self, *, timeout: float) -> str | None:
        """The next message for the device, or None if there is none yet."""
        popped = await self._redis.blpop(
            [_requests_key(self.connection_id)], timeout=timeout
        )
        if popped is None:
            return None
        request = popped[1]
        call_id = json.loads(request).get("id")
        if call_id is not None:
            self._unanswered.add(call_id)
        return request

    async def deliver(self, text: str) -> None:
        """Pass an answer to the waiting worker.

        Only answers to calls this connection was given are passed on, so a
        device cannot write into another call.
        """
        message = parse_device_message(text)
        if not isinstance(message, ToolSucceeded | ToolFailed):
            return
        if message.id not in self._unanswered:
            return
        self._unanswered.discard(message.id)
        await self._reply(message.id, text)

    async def unregister(self) -> None:
        """Forget the connection and fail what it had not answered."""
        key = presence_key(self._owner_id, self._device_id)
        if await self._redis.get(key) == self.connection_id:
            await self._redis.delete(key)
        while await self.next_request(timeout=0.01) is not None:
            pass
        for call_id in self._unanswered:
            await self._reply(
                call_id,
                json.dumps(
                    {
                        "type": "tool_result",
                        "id": call_id,
                        "ok": False,
                        "error": {"code": "device_disconnected"},
                    }
                ),
            )
        self._unanswered.clear()

    async def _reply(self, call_id: str, text: str) -> None:
        await self._redis.rpush(_reply_key(call_id), text)
        await self._redis.expire(_reply_key(call_id), QUEUE_SECONDS)
