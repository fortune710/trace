"""End a review that cannot go on."""

from __future__ import annotations

from uuid import UUID

import sqlalchemy as sa
from sqlalchemy import Connection

from notifications.models import NotificationEventType
from notifications.service import create_notification
from reviews.models import Review, ReviewAgent, ReviewAgentStatus, ReviewStatus


def fail_review(
    connection: Connection,
    *,
    owner_id: UUID,
    review_id: UUID,
    failure_code: str,
    only_waiting: bool = False,
) -> bool:
    """Fail an unfinished review and the agents that had not completed."""
    conditions = [
        Review.id == review_id,
        Review.owner_id == owner_id,
        Review.status.in_([ReviewStatus.QUEUED, ReviewStatus.RUNNING]),
    ]
    if only_waiting:
        conditions.append(Review.device_wait_since.is_not(None))
    updated = connection.execute(
        sa.update(Review)
        .where(*conditions)
        .values(
            status=ReviewStatus.FAILED,
            completed_at=sa.func.now(),
            device_wait_since=None,
        )
    )
    if updated.rowcount != 1:
        return False
    connection.execute(
        sa.update(ReviewAgent)
        .where(
            ReviewAgent.owner_id == owner_id,
            ReviewAgent.review_id == review_id,
            ReviewAgent.status != ReviewAgentStatus.COMPLETED,
        )
        .values(
            status=ReviewAgentStatus.FAILED,
            error_reason=failure_code,
            completed_at=sa.func.now(),
        )
    )
    create_notification(
        connection,
        owner_id=owner_id,
        event_type=NotificationEventType.REVIEW_FAILED,
        dedupe_key=f"review:{review_id}:failed",
        review_id=review_id,
    )
    return True
