"""Let a polling worker finish the job in hand before it exits."""

from __future__ import annotations

import signal
import time
from collections.abc import Callable


def catch_stop_signals() -> Callable[[], bool]:
    """Catch SIGTERM and SIGINT, and report afterwards that one arrived.

    The handler only records the signal, so whatever is running carries on.  A
    polling loop asks between jobs and leaves when the answer is yes.
    """

    received: list[int] = []

    def record(number: int, _frame: object) -> None:
        received.append(number)

    signal.signal(signal.SIGTERM, record)
    signal.signal(signal.SIGINT, record)
    return lambda: bool(received)


def sleep_unless_stopped(seconds: float, should_stop: Callable[[], bool]) -> None:
    """Sleep between polls, but leave soon after a stop has been asked for.

    A signal does not cut ``time.sleep`` short, and a poll interval can be longer
    than the time the container is given to stop.
    """

    deadline = time.monotonic() + seconds
    while not should_stop():
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        time.sleep(min(remaining, 0.5))
