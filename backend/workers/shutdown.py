"""Let a polling worker finish the job in hand before it exits."""

from __future__ import annotations

import signal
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
