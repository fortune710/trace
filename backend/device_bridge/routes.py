"""The websocket a desktop opens so reviews can ask it about a local folder."""

from __future__ import annotations

import logging
import sys
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass
from typing import Any
from uuid import UUID

import anyio
from fastapi import FastAPI, WebSocket
from redis.exceptions import RedisError
from starlette.websockets import WebSocketDisconnect

from auth.errors import AuthError
from auth.principal import (
    AuthenticatedPrincipal,
    SessionStatusReader,
    authenticate_access_token,
)
from device_bridge.protocol import Heartbeat, ProtocolError, parse_device_message
from device_bridge.relay import DeviceConnection, log_event, logger

DEVICE_PATH = "/api/v1/device/connect"
MAX_MESSAGE_CHARS = 2 * 1024 * 1024

# Close codes the desktop app acts on.
CLOSE_IDLE = 4001  # unused; do not reconnect until a review needs it
CLOSE_REPLACED = 4002  # another connection took over; do not reconnect
CLOSE_SILENT = 4008  # no heartbeat; reconnect
CLOSE_PROTOCOL = 4400  # a message outside the contract
CLOSE_UNAUTHORIZED = 4401  # sign in again, then reconnect
_CLOSE_REFUSED = 1008
_CLOSE_TOO_LARGE = 1009
_CLOSE_SERVER_ERROR = 1011

_HEARTBEAT = '{"type":"heartbeat"}'

PendingWork = Callable[[UUID, str], bool]


@dataclass(frozen=True)
class BridgeTimings:
    tick_seconds: float = 1.0
    silence_seconds: float = 60.0
    session_check_seconds: float = 60.0


def _configure_logging() -> None:
    """The API configures no logging, so INFO lines need a handler of their own."""
    if not any(getattr(item, "_trace_device", False) for item in logger.handlers):
        handler = logging.StreamHandler(sys.stdout)
        handler.setFormatter(logging.Formatter("%(message)s"))
        handler._trace_device = True  # type: ignore[attr-defined]
        logger.addHandler(handler)
    logger.setLevel(logging.INFO)


def _device_id(value: str | None) -> str | None:
    try:
        return str(UUID(value)) if value else None
    except ValueError:
        return None


def install_device_routes(
    app: FastAPI,
    *,
    redis_factory: Callable[[], Any],
    allowed_origins: set[str],
    has_pending_work: PendingWork,
    timings: BridgeTimings | None = None,
) -> None:
    _configure_logging()
    timings = timings or BridgeTimings()

    @app.websocket(DEVICE_PATH)
    async def connect(websocket: WebSocket) -> None:
        # A web page always sends its origin and cannot add headers, so both
        # checks keep a browser from using the signed-in user's cookie here.
        origin = websocket.headers.get("origin")
        device_id = _device_id(websocket.headers.get("x-trace-device-id"))
        if (
            (origin is not None and origin not in allowed_origins)
            or websocket.headers.get("x-trace-client") != "desktop"
            or device_id is None
        ):
            await websocket.close(_CLOSE_REFUSED)
            return

        await websocket.accept()
        context = websocket.app.state.principal_context
        sessions = context.session_status_reader_factory()
        try:
            principal = await authenticate_access_token(
                websocket.cookies.get(context.access_cookie_name),
                jwt_service=context.jwt_service_factory(),
                session_status_reader=sessions,
            )
        except AuthError:
            await websocket.close(CLOSE_UNAUTHORIZED)
            return

        connection = DeviceConnection(
            redis_factory(), owner_id=principal.user_id, device_id=device_id
        )
        fields = {
            "user_id": principal.user_id,
            "device_id": device_id,
            "connection_id": connection.connection_id,
        }
        try:
            await connection.register()
        except RedisError:
            await websocket.close(_CLOSE_SERVER_ERROR)
            return
        log_event("device_connected", **fields)

        code, reason = await _serve(
            websocket,
            connection,
            principal=principal,
            device_id=device_id,
            sessions=sessions,
            has_pending_work=has_pending_work,
            timings=timings,
        )
        log_event("device_disconnected", reason=reason, code=code, **fields)
        if code is not None:
            with suppress(RuntimeError, WebSocketDisconnect):
                await websocket.close(code)


async def _serve(
    websocket: WebSocket,
    connection: DeviceConnection,
    *,
    principal: AuthenticatedPrincipal,
    device_id: str,
    sessions: SessionStatusReader,
    has_pending_work: PendingWork,
    timings: BridgeTimings,
) -> tuple[int | None, str]:
    """Relay until something ends the connection; return why."""
    sending = anyio.Lock()

    async def send(text: str) -> None:
        async with sending:
            await websocket.send_text(text)

    async def read() -> tuple[int | None, str]:
        while True:
            message = None
            with anyio.move_on_after(timings.silence_seconds):
                message = await websocket.receive()
            if message is None:
                return CLOSE_SILENT, "silent"
            if message["type"] == "websocket.disconnect":
                return None, "client_closed"
            text = message.get("text")
            if text is None:
                return CLOSE_PROTOCOL, "not_text"
            if len(text) > MAX_MESSAGE_CHARS:
                return _CLOSE_TOO_LARGE, "too_large"
            try:
                parsed = parse_device_message(text)
            except ProtocolError:
                return CLOSE_PROTOCOL, "invalid_message"
            if isinstance(parsed, Heartbeat):
                if not await connection.heartbeat():
                    return CLOSE_REPLACED, "replaced"
                await send(_HEARTBEAT)
            else:
                await connection.deliver(text)

    async def write() -> tuple[int | None, str]:
        check_session_at = anyio.current_time() + timings.session_check_seconds
        while True:
            request = await connection.next_request(timeout=timings.tick_seconds)
            if request is not None:
                await send(request)
            if not await connection.is_current():
                return CLOSE_REPLACED, "replaced"
            if await connection.is_idle():
                if not await anyio.to_thread.run_sync(
                    has_pending_work, principal.user_id, device_id
                ):
                    return CLOSE_IDLE, "idle"
                await connection.touch()
            if anyio.current_time() >= check_session_at:
                check_session_at = anyio.current_time() + timings.session_check_seconds
                if not await sessions.is_active(
                    user_id=principal.user_id, session_id=principal.session_id
                ):
                    return CLOSE_UNAUTHORIZED, "session_ended"

    ended: tuple[int | None, str] = (None, "client_closed")
    try:
        async with anyio.create_task_group() as tasks:

            async def until_done(
                part: Callable[[], Awaitable[tuple[int | None, str]]],
            ) -> None:
                nonlocal ended
                try:
                    ended = await part()
                except (RuntimeError, WebSocketDisconnect):
                    # The socket went away between a check and a send.
                    pass
                except RedisError:
                    ended = (_CLOSE_SERVER_ERROR, "relay_unavailable")
                tasks.cancel_scope.cancel()

            tasks.start_soon(until_done, read)
            tasks.start_soon(until_done, write)
        return ended
    finally:
        # Runs even when the server is cancelling this connection, so calls in
        # flight fail at once instead of waiting out their timeout.
        with anyio.CancelScope(shield=True), suppress(RedisError):
            await connection.unregister()
