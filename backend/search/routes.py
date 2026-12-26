"""The search route: rate limit, validation, and one record of every outcome."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Callable, Coroutine
from dataclasses import dataclass, field
from functools import lru_cache
from typing import Any
from uuid import UUID

import sqlalchemy as sa
from fastapi import APIRouter, Request, Response
from fastapi.exceptions import ResponseValidationError
from fastapi.routing import APIRoute
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from auth.audit import AuditHasher
from auth.config import AuthSettings
from auth.errors import AuthError, RateLimitExceeded
from auth.principal import CurrentPrincipal
from auth.rate_limit import (
    AUTH_RATE_LIMIT_POLICIES,
    TokenBucketRateLimiter,
    rate_limiter_from_settings,
)
from db.session import get_engine
from search.errors import internal, unavailable
from search.logging import SEARCH_PATH, error_fields, search_log
from search.schemas import SearchResponse
from search.service import SearchService, SearchTrace
from search.telemetry import telemetry
from search.validation import (
    DEFAULT_LIMIT,
    MAX_LIMIT,
    MAX_QUERY_CHARS,
    MIN_QUERY_CHARS,
    SEARCH_TYPES,
    parse_search_request,
)

RATE_LIMIT_POLICY = "resource.search.user"
SLOW_SEARCH_MILLISECONDS = 300
# A client stuck over its limit would otherwise flood analytics.
_RATE_LIMIT_EVENT_INTERVAL_SECONDS = 60.0
_MAX_TRACKED_USERS = 10_000
# Characters of a raw query that go into its hash.
_HASHED_QUERY_CHARS = 400

_TIMEOUT_SQLSTATES = frozenset({"57014", "55P03"})
_MISSING_OBJECT_SQLSTATES = frozenset({"42883", "42704", "42P01", "42703"})
# Connection, operator intervention, rollback and resource exhaustion classes.
_UNAVAILABLE_SQLSTATE_CLASSES = ("08", "57", "40", "53")


@dataclass(slots=True)
class SearchRecord:
    """Facts about one request, filled in as far as it gets."""

    user_id: UUID | None = None
    session_id: UUID | None = None
    q_hash: str | None = None
    q_length: int | None = None
    word_count: int | None = None
    types: list[str] | None = None
    limit: int | None = None
    rate_limit_remaining: int | None = None
    retry_after: int | None = None
    best_match: str | None = None
    trace: SearchTrace = field(default_factory=SearchTrace)


def classify_failure(error: Exception) -> AuthError:
    """Turn anything that went wrong into the error the caller receives."""

    if isinstance(error, AuthError):
        return error
    if isinstance(error, sa.exc.TimeoutError):
        return unavailable("search_db_pool_exhausted", "connection_pool_exhausted")
    if isinstance(error, sa.exc.DBAPIError):
        sqlstate = str(getattr(error.orig, "sqlstate", None) or "")
        if sqlstate in _TIMEOUT_SQLSTATES:
            return unavailable("search_timeout", "statement_timeout")
        if sqlstate in _MISSING_OBJECT_SQLSTATES:
            return internal("search_misconfigured", "missing_database_object")
        if sqlstate == "42501":
            return internal("search_misconfigured", "database_permission_denied")
        if (
            error.connection_invalidated
            or sqlstate.startswith(_UNAVAILABLE_SQLSTATE_CLASSES)
            or (not sqlstate and isinstance(error, sa.exc.OperationalError))
        ):
            return unavailable("search_db_unavailable", "database_unavailable")
    if isinstance(error, (ValidationError, ResponseValidationError)):
        return internal("search_response_invalid", "response_schema_mismatch")
    return internal("search_internal_error", "unexpected_error")


def _level(failure: AuthError) -> int:
    if failure.code == "search_misconfigured":
        return logging.CRITICAL
    if failure.status_code >= 500:
        return logging.ERROR
    if failure.code == "search_query_invalid":
        return logging.INFO
    return logging.WARNING


class _Reporter:
    """Write the logs and analytics events for finished requests."""

    def __init__(self, audit_hasher: AuditHasher | None, environment: str) -> None:
        self._hasher = audit_hasher
        self._environment = environment
        self._rate_limit_events: dict[UUID, float] = {}

    def hash(self, value: str) -> str | None:
        return self._hasher.hash(value) if self._hasher else None

    def _fields(
        self,
        request: Request,
        record: SearchRecord,
        *,
        status_code: int | None,
        duration_ms: float,
    ) -> dict[str, object]:
        client = request.client.host if request.client else None
        user_agent = request.headers.get("user-agent")
        # Set by authentication, so present even if the endpoint never ran.
        user_id = record.user_id or getattr(request.state, "principal_user_id", None)
        fields: dict[str, object] = {
            "request_id": getattr(request.state, "request_id", None),
            "route": SEARCH_PATH,
            "environment": self._environment,
            "status_code": status_code,
            "duration_ms": round(duration_ms, 2),
            "user_id": str(user_id) if user_id else None,
            "session_id": str(record.session_id) if record.session_id else None,
            "q_hash": record.q_hash,
            "q_length": record.q_length,
            "word_count": record.word_count,
            "types": record.types,
            "limit": record.limit,
            "rate_limit_remaining": record.rate_limit_remaining,
            "retry_after": record.retry_after,
            "failed_type": record.trace.failed_type,
            "ip_hash": self.hash(client) if client else None,
            "user_agent_hash": self.hash(user_agent) if user_agent else None,
        }
        for name, count in record.trace.counts.items():
            fields[f"result_count_{name}"] = count
        for name, elapsed in record.trace.durations_ms.items():
            fields[f"duration_ms_{name}"] = round(elapsed, 2)
        return fields

    def _slow(self, fields: dict[str, object], duration_ms: float) -> bool:
        if duration_ms <= SLOW_SEARCH_MILLISECONDS:
            return False
        search_log("search_slow", level=logging.WARNING, fields=fields)
        return True

    def succeeded(
        self, request: Request, record: SearchRecord, duration_ms: float
    ) -> None:
        fields = self._fields(request, record, status_code=200, duration_ms=duration_ms)
        slow = self._slow(fields, duration_ms)
        if record.user_id is None:
            return
        total = sum(record.trace.counts.values())
        telemetry.capture(
            "search_performed",
            distinct_id=str(record.user_id),
            properties={
                "q_length": record.q_length,
                "word_count": record.word_count,
                "types": record.types,
                **{
                    f"result_count_{name}": count
                    for name, count in record.trace.counts.items()
                },
                "total_results": total,
                "zero_results": total == 0,
                "best_match": record.best_match,
                "duration_ms": round(duration_ms, 2),
                "slow": slow,
                "environment": self._environment,
            },
        )

    def failed(
        self,
        request: Request,
        record: SearchRecord,
        failure: AuthError,
        error: Exception,
        duration_ms: float,
    ) -> None:
        fields = self._fields(
            request,
            record,
            status_code=failure.status_code,
            duration_ms=duration_ms,
        )
        details: dict[str, object] = {
            "error_code": failure.code,
            "reason": failure.reason,
            "rule_id": getattr(failure, "rule_id", None),
        }
        if failure.status_code >= 500:
            details.update(error_fields(error))
        search_log("search_failed", level=_level(failure), fields={**fields, **details})
        self._slow({**fields, **details}, duration_ms)
        user_id = record.user_id or getattr(request.state, "principal_user_id", None)
        if user_id is None or (
            isinstance(failure, RateLimitExceeded) and self._already_reported(user_id)
        ):
            return
        telemetry.capture(
            "search_failed",
            distinct_id=str(user_id),
            properties={
                "error_code": failure.code,
                "status_code": failure.status_code,
                "reason": failure.reason,
                "duration_ms": round(duration_ms, 2),
                "environment": self._environment,
            },
        )

    def cancelled(
        self, request: Request, record: SearchRecord, duration_ms: float
    ) -> None:
        fields = self._fields(
            request, record, status_code=None, duration_ms=duration_ms
        )
        search_log(
            "search_failed",
            level=logging.INFO,
            fields={**fields, "error_code": "search_cancelled"},
        )

    def _already_reported(self, user_id: UUID) -> bool:
        now = time.monotonic()
        last = self._rate_limit_events.get(user_id)
        if last is not None and now - last < _RATE_LIMIT_EVENT_INTERVAL_SECONDS:
            return True
        if len(self._rate_limit_events) >= _MAX_TRACKED_USERS:
            self._rate_limit_events.clear()
        self._rate_limit_events[user_id] = now
        return False


def _observed_route(reporter: _Reporter) -> type[APIRoute]:
    """A route class that wraps authentication as well as the endpoint."""

    class ObservedSearchRoute(APIRoute):
        def get_route_handler(
            self,
        ) -> Callable[[Request], Coroutine[Any, Any, Response]]:
            handle = super().get_route_handler()

            async def observed(request: Request) -> Response:
                record = SearchRecord()
                request.state.search_record = record
                started = time.perf_counter()

                def elapsed() -> float:
                    return (time.perf_counter() - started) * 1000

                try:
                    response = await handle(request)
                except asyncio.CancelledError:
                    reporter.cancelled(request, record, elapsed())
                    raise
                except Exception as error:
                    failure = classify_failure(error)
                    reporter.failed(request, record, failure, error, elapsed())
                    if failure is error:
                        raise
                    raise failure from error
                if await request.is_disconnected():
                    reporter.cancelled(request, record, elapsed())
                else:
                    reporter.succeeded(request, record, elapsed())
                return response

            return observed

    return ObservedSearchRoute


def build_router(
    settings: AuthSettings,
    audit_hasher: AuditHasher | None = None,
    *,
    service_factory: Callable[[], SearchService] | None = None,
    limiter_factory: Callable[[], TokenBucketRateLimiter] | None = None,
) -> APIRouter:
    reporter = _Reporter(audit_hasher, settings.environment)
    router = APIRouter(route_class=_observed_route(reporter))
    service = service_factory or lru_cache(lambda: SearchService(get_engine()))
    limiter = limiter_factory or lru_cache(lambda: rate_limiter_from_settings(settings))

    async def enforce_limit(record: SearchRecord, user_id: UUID) -> None:
        try:
            result = await limiter().check(
                AUTH_RATE_LIMIT_POLICIES[RATE_LIMIT_POLICY], str(user_id)
            )
        # RateLimiterUnavailable, or Redis not being configured at all.
        except RuntimeError as error:
            raise unavailable("search_unavailable", "rate_limiter_unavailable") from (
                error
            )
        record.rate_limit_remaining = result.remaining_tokens
        if not result.allowed:
            record.retry_after = result.retry_after_seconds
            raise RateLimitExceeded(result.retry_after_seconds, RATE_LIMIT_POLICY)

    # Parameters are read by hand so that a bad one is logged like any other
    # failure, so they are described here for the API schema.
    documented = [
        {
            "name": "q",
            "in": "query",
            "required": True,
            "schema": {
                "type": "string",
                "minLength": MIN_QUERY_CHARS,
                "maxLength": MAX_QUERY_CHARS,
            },
        },
        {
            "name": "types",
            "in": "query",
            "schema": {
                "type": "array",
                "items": {"type": "string", "enum": list(SEARCH_TYPES)},
            },
        },
        {
            "name": "limit",
            "in": "query",
            "schema": {
                "type": "integer",
                "minimum": 1,
                "maximum": MAX_LIMIT,
                "default": DEFAULT_LIMIT,
            },
        },
    ]

    @router.get(
        "/search",
        response_model=SearchResponse,
        openapi_extra={"parameters": documented},
    )
    async def search(request: Request, principal: CurrentPrincipal) -> SearchResponse:
        record: SearchRecord = request.state.search_record
        record.user_id = principal.user_id
        record.session_id = principal.session_id
        raw = request.query_params.get("q")
        if raw is not None:
            record.q_length = len(raw)
            record.q_hash = reporter.hash(raw[:_HASHED_QUERY_CHARS].strip().lower())
        # Before validation, so rejected queries count against the limit too.
        await enforce_limit(record, principal.user_id)
        parsed = parse_search_request(request.query_params.multi_items())
        record.q_length = len(parsed.text)
        record.word_count = len(parsed.words)
        record.types = list(parsed.types)
        record.limit = parsed.limit
        response = await run_in_threadpool(
            service().search,
            owner_id=principal.user_id,
            request=parsed,
            trace=record.trace,
        )
        matches = [
            item.match
            for items in (
                response.projects,
                response.agents,
                response.findings,
                response.skills,
            )
            for item in items
        ]
        record.best_match = next(
            (
                name
                for name in ("exact", "prefix", "substring", "typo")
                if name in matches
            ),
            None,
        )
        return response

    return router
