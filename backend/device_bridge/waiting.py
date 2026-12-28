"""Reviews set aside until the user's computer can answer again.

A waiting review stays ``queued`` with ``device_wait_since`` set. The review
dispatcher puts it back in the queue when the computer returns, or fails it.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

import sqlalchemy as sa
from redis.exceptions import RedisError
from sqlalchemy.engine import Engine

from db.rls import principal_transaction
from db.types import RepositorySource
from device_bridge.relay import log_event, presence_key
from reviews.failure import fail_review
from reviews.models import (
    Review,
    ReviewDispatchJob,
    ReviewDispatchStatus,
    ReviewStatus,
)

WAIT_LIMIT = timedelta(hours=24)
# How soon to try again over a connection that never dropped.
RETRY_AFTER = timedelta(seconds=60)
# A review stopped this often is not going to finish.
MAX_INTERRUPTIONS = 50
_CHECK_SECONDS = 5.0


def _waited_on_key(review_id: UUID) -> str:
    return f"trace:device:review:{review_id}:waited_on"


def note_wait(redis: Any, *, owner_id: UUID, device_id: str, review_id: UUID) -> None:
    """Remember which connection let the review down, to notice a new one."""
    try:
        current = redis.get(presence_key(owner_id, device_id))
        redis.set(
            _waited_on_key(review_id),
            current or "",
            ex=int(WAIT_LIMIT.total_seconds()),
        )
    except RedisError:
        log_event("device_wait_unnoted", review_id=review_id)


def has_pending_local_review(engine: Engine, owner_id: UUID, device_id: str) -> bool:
    """Whether this computer still has a review to serve."""
    try:
        device = UUID(device_id)
    except ValueError:
        return False
    with principal_transaction(engine, owner_id) as connection:
        return bool(
            connection.execute(
                sa.select(
                    sa.exists().where(
                        Review.owner_id == owner_id,
                        Review.device_id == device,
                        Review.source_kind == RepositorySource.LOCAL,
                        Review.status.in_([ReviewStatus.QUEUED, ReviewStatus.RUNNING]),
                    )
                )
            ).scalar_one()
        )


class WaitingReviews:
    """Run by the review dispatcher, on the internal database role."""

    def __init__(
        self,
        engine: Engine,
        redis: Any,
        *,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self._engine = engine
        self._redis = redis
        self._now = now
        self._next_check = 0.0

    def run_if_due(self) -> None:
        if time.monotonic() < self._next_check:
            return
        self._next_check = time.monotonic() + _CHECK_SECONDS
        self.run_once()

    def run_once(self) -> None:
        with self._engine.connect() as connection:
            waiting = connection.execute(
                sa.select(
                    Review.id,
                    Review.owner_id,
                    Review.device_id,
                    Review.device_wait_since,
                ).where(
                    Review.status == ReviewStatus.QUEUED,
                    Review.device_wait_since.is_not(None),
                )
            ).all()
        for review in waiting:
            waited = self._now() - review.device_wait_since
            if waited >= WAIT_LIMIT:
                self._give_up(review.owner_id, review.id)
            elif self._is_back(review, waited):
                self._requeue(review.owner_id, review.id)
        self._delete_finished_progress()

    def _is_back(self, review: Any, waited: timedelta) -> bool:
        try:
            current = self._redis.get(
                presence_key(review.owner_id, str(review.device_id))
            )
            if current is None:
                return False
            waited_on = self._redis.get(_waited_on_key(review.id))
        except RedisError:
            return False
        return current != waited_on or waited >= RETRY_AFTER

    def _give_up(self, owner_id: UUID, review_id: UUID) -> None:
        with principal_transaction(self._engine, owner_id) as connection:
            failed = fail_review(
                connection,
                owner_id=owner_id,
                review_id=review_id,
                failure_code="device_offline",
                only_waiting=True,
            )
        if failed:
            log_event("review_gave_up_waiting", review_id=review_id)

    def _requeue(self, owner_id: UUID, review_id: UUID) -> None:
        with principal_transaction(self._engine, owner_id) as connection:
            cleared = connection.execute(
                sa.update(Review)
                .where(
                    Review.id == review_id,
                    Review.owner_id == owner_id,
                    Review.status == ReviewStatus.QUEUED,
                    Review.device_wait_since.is_not(None),
                )
                .values(device_wait_since=None)
            )
            if cleared.rowcount != 1:
                return
            # One delivery runs every unfinished agent, so one job is enough.
            job = connection.execute(
                sa.select(ReviewDispatchJob.idempotency_id)
                .where(ReviewDispatchJob.review_id == review_id)
                .order_by(
                    ReviewDispatchJob.created_at, ReviewDispatchJob.idempotency_id
                )
                .limit(1)
            ).scalar_one_or_none()
            if job is not None:
                connection.execute(
                    sa.update(ReviewDispatchJob)
                    .where(ReviewDispatchJob.idempotency_id == job)
                    .values(
                        status=ReviewDispatchStatus.PENDING,
                        attempt_count=0,
                        next_attempt_at=None,
                        claimed_at=None,
                        published_at=None,
                        failure_code=None,
                        updated_at=self._now(),
                    )
                )
        log_event("review_requeued", review_id=review_id)

    def _delete_finished_progress(self) -> None:
        """Forget saved progress once its review is over, however it ended."""
        with self._engine.begin() as connection:
            for table in ("checkpoints", "checkpoint_blobs", "checkpoint_writes"):
                connection.execute(
                    sa.text(
                        f"DELETE FROM private.{table} AS saved WHERE NOT EXISTS ("
                        "SELECT 1 FROM public.reviews AS review "
                        "WHERE review.id::text = split_part(saved.thread_id, ':', 1) "
                        "AND review.status IN ('queued', 'running'))"
                    )
                )
