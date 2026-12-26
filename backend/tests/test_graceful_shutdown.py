"""A restart lets open requests and jobs finish instead of killing them."""

from __future__ import annotations

import asyncio
import os
import signal
import threading
import time
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI

from audit.worker import AuditDeliveryWorker
from auth.config import AuthSettings
from auth.principal import get_current_principal
from notifications.routes import RECONNECT_AFTER_MS, build_router
from notifications.stream import NotificationBroker, broker
from remediations.dispatch import RemediationPullRequestOutboxWorker
from remediations.pull_request_worker import RemediationPullRequestWorker
from reviews.dispatch import ReviewDispatchWorker
from serve import build_server
from workers.shutdown import catch_stop_signals


def test_restart_finishes_the_open_request_and_ends_streams() -> None:
    application = FastAPI()
    application.include_router(build_router(AuthSettings()))
    application.dependency_overrides[get_current_principal] = lambda: SimpleNamespace(
        user_id=uuid4()
    )
    request_started = threading.Event()
    stream_open = threading.Event()
    served: list[int] = []
    lines: list[str] = []

    @application.get("/slow")
    async def slow() -> str:
        request_started.set()
        await asyncio.sleep(1)
        return "served"

    server = build_server(application, host="127.0.0.1", port=0)
    running = threading.Thread(target=server.run, daemon=True)
    running.start()
    deadline = time.monotonic() + 10
    while not server.started and time.monotonic() < deadline:
        time.sleep(0.01)
    port = server.servers[0].sockets[0].getsockname()[1]
    base = f"http://127.0.0.1:{port}"

    def request() -> None:
        served.append(httpx.get(f"{base}/slow", timeout=30).status_code)

    def stream() -> None:
        with httpx.stream("GET", f"{base}/notifications/stream", timeout=30) as reply:
            stream_open.set()
            lines.extend(line for line in reply.iter_lines() if line)

    clients = [
        threading.Thread(target=target, daemon=True) for target in (request, stream)
    ]
    try:
        for client in clients:
            client.start()
        assert request_started.wait(10)
        assert stream_open.wait(10)

        server.should_exit = True  # what SIGTERM sets
        running.join(timeout=10)

        assert not running.is_alive(), "the open stream held the server up"
        for client in clients:
            client.join(timeout=5)
        assert served == [200]
        assert lines == [f"retry: {RECONNECT_AFTER_MS}"]
    finally:
        server.force_exit = True
        broker.start_accepting_streams()


def test_closing_reaches_full_and_late_streams() -> None:
    streams = NotificationBroker()
    owner = uuid4()
    full = streams.subscribe(owner)
    for _ in range(full.maxsize):
        streams.publish(owner, uuid4())

    streams.close_streams()
    late = streams.subscribe(owner)

    assert late.get_nowait() is None
    assert [full.get_nowait() for _ in range(full.maxsize)][-1] is None


@pytest.mark.parametrize(
    "worker_class",
    [
        AuditDeliveryWorker,
        ReviewDispatchWorker,
        RemediationPullRequestWorker,
        RemediationPullRequestOutboxWorker,
    ],
)
def test_polling_worker_finishes_its_job_before_stopping(worker_class: type) -> None:
    previous = {
        number: signal.getsignal(number) for number in (signal.SIGTERM, signal.SIGINT)
    }
    finished: list[str] = []
    worker = worker_class.__new__(worker_class)

    def run_once() -> bool:
        os.kill(os.getpid(), signal.SIGTERM)  # arrives in the middle of a job
        time.sleep(0.05)
        finished.append("job")
        return True

    worker.run_once = run_once
    worker.compact = lambda: None
    try:
        worker.run_forever(poll_seconds=0, should_stop=catch_stop_signals())
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)

    assert finished == ["job"]


@pytest.mark.parametrize(
    "worker_class", [ReviewDispatchWorker, RemediationPullRequestOutboxWorker]
)
def test_idle_worker_does_not_wait_out_a_long_poll_to_stop(worker_class: type) -> None:
    previous = {
        number: signal.getsignal(number) for number in (signal.SIGTERM, signal.SIGINT)
    }
    worker = worker_class.__new__(worker_class)
    worker.run_once = lambda: False
    stop = threading.Timer(0.2, os.kill, (os.getpid(), signal.SIGTERM))
    try:
        should_stop = catch_stop_signals()
        stop.start()
        started = time.monotonic()
        worker.run_forever(poll_seconds=5, should_stop=should_stop)
    finally:
        stop.cancel()
        for number, handler in previous.items():
            signal.signal(number, handler)

    assert time.monotonic() - started < 2
