"""Process entry point for publishing review-dispatch outbox rows."""

from __future__ import annotations

from audit.outbox import AuditRecorder
from db.session import get_engine
from reviews.config import ReviewDispatchSettings
from reviews.dispatch import RabbitMQReviewPublisher, ReviewDispatchWorker
from workers.shutdown import catch_stop_signals


def main() -> None:
    settings = ReviewDispatchSettings()
    settings.validate_for_dispatch()
    engine = get_engine()
    worker = ReviewDispatchWorker(
        engine=engine,
        publisher=RabbitMQReviewPublisher(url=settings.rabbitmq_url or ""),
        audit_recorder=AuditRecorder(engine),
        max_attempts=settings.max_attempts,
        retry_base_seconds=settings.retry_base_seconds,
        retry_max_seconds=settings.retry_max_seconds,
        processing_timeout_seconds=settings.processing_timeout_seconds,
    )
    worker.run_forever(
        poll_seconds=settings.poll_seconds, should_stop=catch_stop_signals()
    )


if __name__ == "__main__":
    main()
