"""Structured search logging.

Each line is one JSON object with filterable, high-cardinality fields. The
search text, result titles and exception messages are never fields: SQLAlchemy
messages carry the bound parameters, which include what the user typed.
"""

from __future__ import annotations

import json
import logging
import sys
import traceback
from collections.abc import Mapping

LOGGER_NAME = "trace.search"
SEARCH_PATH = "/api/v1/search"
_STACK_FRAMES = 8
logger = logging.getLogger(LOGGER_NAME)


def search_log(event: str, *, level: int, fields: Mapping[str, object]) -> None:
    payload = {
        "event": event,
        **{key: value for key, value in fields.items() if value is not None},
    }
    logger.log(
        level,
        json.dumps(payload, default=str, sort_keys=True),
        extra={"search_fields": payload},
    )


def error_fields(error: BaseException) -> dict[str, object]:
    """Describe an exception by class and code location only."""

    fields: dict[str, object] = {"error_class": type(error).__name__}
    original = getattr(error, "orig", None)
    if original is not None:
        fields["db_error_class"] = type(original).__name__
        sqlstate = getattr(original, "sqlstate", None)
        if sqlstate:
            fields["db_sqlstate"] = str(sqlstate)
    frames = traceback.extract_tb(error.__traceback__)[-_STACK_FRAMES:]
    if frames:
        fields["stack"] = " < ".join(
            f"{frame.filename.rsplit('/', 1)[-1]}:{frame.lineno}:{frame.name}"
            for frame in reversed(frames)
        )
    return fields


class AccessLogQueryFilter(logging.Filter):
    """Keep search text out of uvicorn's access log."""

    def filter(self, record: logging.LogRecord) -> bool:
        # uvicorn passes (client, method, path with query, version, status).
        arguments = record.args
        if isinstance(arguments, tuple) and len(arguments) >= 3:
            target = arguments[2]
            if isinstance(target, str):
                path, separator, _ = target.partition("?")
                if separator and path.rstrip("/") == SEARCH_PATH:
                    record.args = (*arguments[:2], path, *arguments[3:])
        return True


def configure_search_logging() -> None:
    """Make search logs visible and keep queries out of access logs.

    The API configures no logging of its own, so without a handler here every
    line below WARNING would be dropped. Safe to call more than once.
    """

    if not any(getattr(item, "_trace_search", False) for item in logger.handlers):
        handler = logging.StreamHandler(sys.stdout)
        handler.setFormatter(logging.Formatter("%(message)s"))
        handler._trace_search = True  # type: ignore[attr-defined]
        logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    logger.propagate = False
    access = logging.getLogger("uvicorn.access")
    if not any(isinstance(item, AccessLogQueryFilter) for item in access.filters):
        access.addFilter(AccessLogQueryFilter())
