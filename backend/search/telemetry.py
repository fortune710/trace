"""Send search logs and product events to PostHog.

Both are exported in the background, and a PostHog outage never fails or
delays a search. Nothing is sent without a project token, or under tests.
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable, Mapping
from typing import Any

from opentelemetry.exporter.otlp.proto.http.log_exporter import OTLPLogExporter
from opentelemetry.logs import SeverityNumber
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import BatchLogRecordProcessor
from opentelemetry.sdk.resources import Resource
from posthog import Posthog
from pydantic import SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

from search.logging import LOGGER_NAME

SERVICE_NAME = "trace-api"
# How long shutdown waits for queued events and logs to be sent.
SHUTDOWN_SECONDS = 5.0
_SEVERITY = {
    logging.INFO: SeverityNumber.INFO,
    logging.WARNING: SeverityNumber.WARN,
    logging.ERROR: SeverityNumber.ERROR,
    logging.CRITICAL: SeverityNumber.FATAL,
}
logger = logging.getLogger(LOGGER_NAME)


class TelemetrySettings(BaseSettings):
    posthog_project_token: SecretStr | None = None
    posthog_host: str = "https://us.i.posthog.com"

    model_config = SettingsConfigDict(env_prefix="", extra="ignore")


class PostHogLogHandler(logging.Handler):
    """Forward search log records to PostHog Logs over OTLP."""

    def __init__(self, otel_logger: Any) -> None:
        super().__init__(logging.INFO)
        self._otel_logger = otel_logger

    def emit(self, record: logging.LogRecord) -> None:
        try:
            attributes = dict(getattr(record, "search_fields", {}))
            if "user_id" in attributes:
                # Links the line to the person in PostHog.
                attributes["posthogDistinctId"] = attributes["user_id"]
            self._otel_logger.emit(
                timestamp=int(record.created * 1_000_000_000),
                severity_number=_SEVERITY.get(record.levelno, SeverityNumber.INFO),
                severity_text=record.levelname,
                body=record.getMessage(),
                attributes=attributes,
            )
        except Exception:  # noqa: BLE001 - logging must never fail a request
            self.handleError(record)


class SearchTelemetry:
    def __init__(self) -> None:
        self._client: Any = None
        self._provider: LoggerProvider | None = None
        self._handler: PostHogLogHandler | None = None

    def start(
        self, environment: str, settings: TelemetrySettings | None = None
    ) -> None:
        self.shutdown()
        settings = settings or TelemetrySettings()
        token = (
            settings.posthog_project_token.get_secret_value().strip()
            if settings.posthog_project_token
            else ""
        )
        if environment == "test" or not token:
            return
        host = (settings.posthog_host or "https://us.i.posthog.com").rstrip("/")
        try:
            self._client = Posthog(
                project_api_key=token, host=host, timeout=5, max_retries=1
            )
            provider = LoggerProvider(
                resource=Resource.create(
                    {
                        "service.name": SERVICE_NAME,
                        "deployment.environment": environment,
                    }
                )
            )
            provider.add_log_record_processor(
                BatchLogRecordProcessor(
                    OTLPLogExporter(
                        endpoint=f"{host}/i/v1/logs",
                        headers={"Authorization": f"Bearer {token}"},
                    )
                )
            )
            self._provider = provider
            self._handler = PostHogLogHandler(provider.get_logger(LOGGER_NAME))
            logger.addHandler(self._handler)
        except Exception:  # noqa: BLE001 - telemetry must not stop the API
            logger.warning("search_telemetry_unavailable")

    def capture(
        self, event: str, *, distinct_id: str, properties: Mapping[str, object]
    ) -> None:
        if self._client is None:
            return
        try:
            self._client.capture(
                event, distinct_id=distinct_id, properties=dict(properties)
            )
        except Exception:  # noqa: BLE001 - analytics must never fail a request
            logger.warning("search_telemetry_capture_failed")

    def shutdown(self) -> None:
        """Flush what is queued and detach."""

        if self._handler is not None:
            logger.removeHandler(self._handler)
            self._handler = None
        _close_within(
            SHUTDOWN_SECONDS,
            [
                close
                for close in (
                    getattr(self._client, "shutdown", None),
                    getattr(self._provider, "shutdown", None),
                )
                if close is not None
            ],
        )
        self._client = None
        self._provider = None


def _close(close: Callable[[], object]) -> None:
    try:
        close()
    except Exception:  # noqa: BLE001 - shutting down anyway
        logger.warning("search_telemetry_shutdown_failed")


def _close_within(seconds: float, closes: list[Callable[[], object]]) -> None:
    """Run each flush on a daemon thread and give up on all of them in time.

    Neither SDK can bound its own flush, and the container is killed 30 seconds
    after it is asked to stop, with the database and Redis still to be closed.
    """

    threads = [
        threading.Thread(target=_close, args=(close,), daemon=True) for close in closes
    ]
    for thread in threads:
        thread.start()
    deadline = time.monotonic() + seconds
    for thread in threads:
        thread.join(max(0.0, deadline - time.monotonic()))
    if any(thread.is_alive() for thread in threads):
        logger.warning("search_telemetry_shutdown_timed_out")


telemetry = SearchTelemetry()
