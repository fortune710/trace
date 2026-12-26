"""Safe best-effort bridge from request logging to the durable outbox."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from uuid import UUID

from audit.outbox import AuditRecorder

logger = logging.getLogger("trace.audit")

# How long a response waits for its audit record before going out without it.
AUDIT_WAIT_SECONDS = 1.0
# Its own threads, so a slow database cannot use up the ones serving requests.
_executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="audit-enqueue")


def enqueue_audit(
    recorder: AuditRecorder | None,
    *,
    event_type: str,
    request_id: str,
    owner_id: UUID | None,
    fields: Mapping[str, str],
) -> None:
    if recorder is None:
        return
    try:
        recorder.create_event(
            event_type=event_type,
            request_id=request_id,
            owner_id=owner_id,
            fields=fields,
        )
    except Exception:  # noqa: BLE001 - audit failures are intentionally redacted
        # The event envelope is deliberately not included in the log.  The
        # outbox worker remains responsible for delivery once enqueue succeeds.
        logger.error("audit_enqueue_failed")


async def enqueue_audit_off_loop(
    recorder: AuditRecorder | None,
    *,
    event_type: str,
    request_id: str,
    owner_id: UUID | None,
    fields: Mapping[str, str],
) -> None:
    """Enqueue from an async handler without blocking the event loop.

    A write still running after ``AUDIT_WAIT_SECONDS`` carries on in its thread.
    """

    if recorder is None:
        return
    work = asyncio.get_running_loop().run_in_executor(
        _executor,
        partial(
            enqueue_audit,
            recorder,
            event_type=event_type,
            request_id=request_id,
            owner_id=owner_id,
            fields=fields,
        ),
    )
    try:
        await asyncio.wait_for(asyncio.shield(work), AUDIT_WAIT_SECONDS)
    except TimeoutError:
        logger.warning("audit_enqueue_slow")
