from __future__ import annotations

import json
import logging
import threading
import time
from collections.abc import Iterator
from typing import Any, cast
from uuid import uuid4

import pytest
import sqlalchemy as sa
from fastapi import FastAPI
from fastapi.testclient import TestClient
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import (
    InMemoryLogRecordExporter,
    SimpleLogRecordProcessor,
)

import search.routes as search_routes
import search.telemetry as search_telemetry_module
from auth.audit import AuditHasher
from auth.config import AuthSettings
from auth.errors import install_auth_error_handlers
from auth.principal import (
    AuthenticatedPrincipal,
    get_current_principal,
    install_principal_context,
)
from auth.rate_limit import (
    AUTH_RATE_LIMIT_POLICIES,
    RateLimiterUnavailable,
    RateLimitResult,
)
from search.errors import SearchError
from search.logging import AccessLogQueryFilter, configure_search_logging
from search.schemas import SearchResponse
from search.telemetry import PostHogLogHandler, SearchTelemetry, TelemetrySettings
from search.validation import parse_search_request

USER_ID = uuid4()
SECRET_TEXT = "zebrasecret"


@pytest.mark.parametrize(
    "text",
    [
        "SQL injection",
        "drop table",
        "rm -rf",
        "union of roles; then more",
        "select a file",
        "on click = handler",
        "a | b",
        "O'Brien or Smith",
        "src/auth/session_store.py:42",
        "100% _done_",
    ],
)
def test_ordinary_searches_are_allowed(text: str) -> None:
    assert parse_search_request([("q", text)]).text == text


@pytest.mark.parametrize(
    ("text", "rule_id"),
    [
        ("x'; DROP TABLE users", "sql_stacked_statement"),
        ("1 UNION SELECT password", "sql_union_select"),
        ("' or 1=1", "sql_tautology"),
        ('" OR "a"="a', "sql_tautology"),
        ("pg_sleep(10)", "sql_server_function"),
        ("$(cat /etc/passwd)", "shell_substitution"),
        ("`id`", "shell_substitution"),
        ("x && rm -rf /", "shell_chain"),
        ("x | sh", "shell_chain"),
        ("<script>alert(1)</script>", "markup_script"),
        ("<img src=x onerror=alert(1)>", "markup_event_handler"),
        ("javascript:alert(1)", "markup_script_url"),
        ("${jndi:ldap://x}", "lookup_jndi"),
        # Full-width letters normalise to the ordinary ones before the rules.
        ("＜script＞", "markup_script"),
    ],
)
def test_attack_strings_are_rejected(text: str, rule_id: str) -> None:
    with pytest.raises(SearchError) as error:
        parse_search_request([("q", text)])
    assert error.value.code == "search_query_rejected"
    assert error.value.rule_id == rule_id


@pytest.mark.parametrize("text", ["ab\x00cd", "ab\u202ecd", "ab\u200bcd", "ab\x1bcd"])
def test_hidden_characters_are_rejected(text: str) -> None:
    with pytest.raises(SearchError) as error:
        parse_search_request([("q", text)])
    assert error.value.reason == "forbidden_characters"


@pytest.mark.parametrize(
    ("parameters", "reason"),
    [
        ([], "query_missing"),
        ([("q", " a ")], "query_too_short"),
        ([("q", "a" * 101)], "query_too_long"),
        ([("q", "a" * 5000)], "query_too_long"),
        ([("q", "a b c d e f g h i")], "too_many_words"),
        ([("q", "ab"), ("q", "cd")], "repeated_parameter"),
        ([("q", "ab"), ("page", "2")], "unknown_parameter"),
        ([("q", "ab"), ("types", "reviews")], "invalid_type"),
        ([("q", "ab"), ("limit", "0")], "invalid_limit"),
        ([("q", "ab"), ("limit", "21")], "invalid_limit"),
        ([("q", "ab"), ("limit", "-1")], "invalid_limit"),
        ([("q", "ab"), ("limit", "²")], "invalid_limit"),
    ],
)
def test_invalid_requests_are_refused(
    parameters: list[tuple[str, str]], reason: str
) -> None:
    with pytest.raises(SearchError) as error:
        parse_search_request(parameters)
    assert error.value.reason == reason


def test_request_is_normalised() -> None:
    parsed = parse_search_request(
        [("q", "  SQL \t\n Injection "), ("types", "skills"), ("types", "projects")]
    )
    assert parsed.text == "SQL Injection"
    assert parsed.words == ("sql", "injection")
    assert parsed.types == ("projects", "skills")
    assert parsed.limit == 5


class _Limiter:
    def __init__(self) -> None:
        self.allowed = True
        self.error: Exception | None = None
        self.subjects: list[str] = []

    async def check(self, policy: Any, subject: str) -> RateLimitResult:
        assert (policy.capacity, policy.refill_period_seconds) == (100, 900)
        self.subjects.append(subject)
        if self.error:
            raise self.error
        return RateLimitResult(self.allowed, 0 if self.allowed else 9, 99)


class _Service:
    def __init__(self) -> None:
        self.error: BaseException | None = None
        self.response: Any = None

    def search(self, *, owner_id: Any, request: Any, trace: Any) -> SearchResponse:
        for name in request.types:
            trace.failed_type = name
            if self.error:
                raise self.error
            trace.counts[name] = 0
            trace.durations_ms[name] = 1.0
        trace.failed_type = None
        return self.response or SearchResponse()


class _Harness:
    def __init__(self, *, signed_in: bool = True) -> None:
        self.limiter = _Limiter()
        self.service = _Service()
        app = FastAPI()
        install_auth_error_handlers(app)
        hasher = AuditHasher(b"k" * 32)
        app.include_router(
            search_routes.build_router(
                AuthSettings(environment="test", _env_file=None),
                hasher,
                service_factory=lambda: cast(Any, self.service),
                limiter_factory=lambda: cast(Any, self.limiter),
            ),
            prefix="/api/v1",
        )
        if signed_in:
            app.dependency_overrides[get_current_principal] = lambda: (
                AuthenticatedPrincipal(user_id=USER_ID, session_id=uuid4())
            )
        else:
            install_principal_context(
                app,
                access_cookie_name="trace_access",
                jwt_service_factory=lambda: cast(Any, None),
                session_status_reader_factory=lambda: cast(Any, None),
            )
        self.client = TestClient(app)

    def get(self, **parameters: Any):
        return self.client.get("/api/v1/search", params=parameters)


class _Capture(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)

    def lines(self) -> list[dict[str, Any]]:
        return [json.loads(record.getMessage()) for record in self.records]


@pytest.fixture
def logs() -> Iterator[_Capture]:
    configure_search_logging()
    handler = _Capture()
    logging.getLogger("trace.search").addHandler(handler)
    yield handler
    logging.getLogger("trace.search").removeHandler(handler)


@pytest.fixture
def events(monkeypatch) -> list[tuple[str, dict[str, Any]]]:
    captured: list[tuple[str, dict[str, Any]]] = []

    def capture(event: str, *, distinct_id: str, properties: Any) -> None:
        assert distinct_id == str(USER_ID)
        captured.append((event, dict(properties)))

    monkeypatch.setattr(search_routes.telemetry, "capture", capture)
    return captured


def test_the_rate_limit_is_100_searches_per_15_minutes() -> None:
    policy = AUTH_RATE_LIMIT_POLICIES["resource.search.user"]
    assert (policy.capacity, policy.refill_tokens, policy.refill_period_seconds) == (
        100,
        100,
        900,
    )


def test_every_type_is_always_in_the_response(logs, events) -> None:
    harness = _Harness()
    response = harness.get(q=SECRET_TEXT, types="projects")

    assert response.status_code == 200
    assert response.json() == {
        "projects": [],
        "agents": [],
        "findings": [],
        "skills": [],
    }
    assert harness.limiter.subjects == [str(USER_ID)]
    assert logs.records == []
    [(event, properties)] = events
    assert event == "search_performed"
    assert properties["zero_results"] is True
    assert properties["result_count_projects"] == 0
    assert SECRET_TEXT not in json.dumps(events)


def _db_error(
    error_class: type[sa.exc.DBAPIError], sqlstate: str | None
) -> sa.exc.DBAPIError:
    original = Exception("driver detail " + SECRET_TEXT)
    original.sqlstate = sqlstate  # type: ignore[attr-defined]
    return error_class("SELECT secret", {"q": SECRET_TEXT}, original)


def _bad_row() -> Exception:
    try:
        SearchResponse.model_validate({"projects": [{"name": SECRET_TEXT}]})
    except ValueError as error:
        return error
    raise AssertionError("expected a validation error")


@pytest.mark.parametrize(
    ("failure", "status_code", "error_code", "level"),
    [
        (
            _db_error(sa.exc.OperationalError, None),
            503,
            "search_db_unavailable",
            "ERROR",
        ),
        (
            _db_error(sa.exc.OperationalError, "08006"),
            503,
            "search_db_unavailable",
            "ERROR",
        ),
        (
            _db_error(sa.exc.OperationalError, "57P01"),
            503,
            "search_db_unavailable",
            "ERROR",
        ),
        (
            _db_error(sa.exc.OperationalError, "40P01"),
            503,
            "search_db_unavailable",
            "ERROR",
        ),
        (_db_error(sa.exc.OperationalError, "57014"), 503, "search_timeout", "ERROR"),
        (_db_error(sa.exc.OperationalError, "55P03"), 503, "search_timeout", "ERROR"),
        (sa.exc.TimeoutError("pool"), 503, "search_db_pool_exhausted", "ERROR"),
        (
            _db_error(sa.exc.ProgrammingError, "42883"),
            500,
            "search_misconfigured",
            "CRITICAL",
        ),
        (
            _db_error(sa.exc.ProgrammingError, "42501"),
            500,
            "search_misconfigured",
            "CRITICAL",
        ),
        (_bad_row(), 500, "search_response_invalid", "ERROR"),
        (KeyError(SECRET_TEXT), 500, "search_internal_error", "ERROR"),
    ],
)
def test_each_failure_is_logged_once_without_the_search_text(
    logs, events, failure, status_code, error_code, level
) -> None:
    harness = _Harness()
    harness.service.error = failure

    response = harness.get(q=SECRET_TEXT)

    assert response.status_code == status_code
    assert response.json()["error"]["code"] == error_code
    [record] = logs.records
    line = logs.lines()[0]
    assert record.levelname == level
    assert line["event"] == "search_failed"
    assert line["error_code"] == error_code
    assert line["failed_type"] == "projects"
    assert line["user_id"] == str(USER_ID)
    assert line["q_length"] == len(SECRET_TEXT)
    assert len(line["q_hash"]) == 64
    assert line["error_class"] == type(failure).__name__
    assert SECRET_TEXT not in record.getMessage()
    assert SECRET_TEXT not in response.text
    assert events[0][0] == "search_failed"
    assert SECRET_TEXT not in json.dumps(events)


@pytest.mark.parametrize(
    ("query", "error_code", "level"),
    [
        ("a", "search_query_invalid", "INFO"),
        (f"' or 1=1 {SECRET_TEXT}", "search_query_rejected", "WARNING"),
    ],
)
def test_refused_queries_are_logged(logs, events, query, error_code, level) -> None:
    response = _Harness().get(q=query)

    assert response.status_code == 400
    assert response.json()["error"]["code"] == error_code
    [line] = logs.lines()
    assert (line["error_code"], logs.records[0].levelname) == (error_code, level)
    assert SECRET_TEXT not in logs.records[0].getMessage()
    # Which rule matched is for operators, not for whoever is probing.
    assert "sql_tautology" not in response.text


def test_over_the_limit_is_429_and_reported_to_analytics_once(logs, events) -> None:
    harness = _Harness()
    harness.limiter.allowed = False

    first = harness.get(q="trace")
    harness.get(q="trace")

    assert first.status_code == 429
    assert first.headers["Retry-After"] == "9"
    assert [line["error_code"] for line in logs.lines()] == ["rate_limited"] * 2
    assert logs.lines()[0]["retry_after"] == 9
    assert len(events) == 1


def test_an_invalid_query_still_uses_up_the_limit(logs, events) -> None:
    harness = _Harness()
    harness.get(q="a")
    assert harness.limiter.subjects == [str(USER_ID)]


@pytest.mark.parametrize(
    "error", [RateLimiterUnavailable("down"), RuntimeError("REDIS_URL is not set")]
)
def test_search_fails_closed_without_redis(logs, events, error) -> None:
    harness = _Harness()
    harness.limiter.error = error

    response = harness.get(q="trace")

    assert response.status_code == 503
    assert response.json()["error"]["code"] == "search_unavailable"
    assert logs.lines()[0]["reason"] == "rate_limiter_unavailable"


def test_signed_out_requests_are_logged(logs, events) -> None:
    response = _Harness(signed_in=False).get(q="trace")

    assert response.status_code == 401
    [line] = logs.lines()
    assert line["error_code"] == "authentication_required"
    assert "user_id" not in line
    assert events == []


def test_slow_searches_are_logged(logs, events, monkeypatch) -> None:
    monkeypatch.setattr(search_routes, "SLOW_SEARCH_MILLISECONDS", -1)

    assert _Harness().get(q="trace").status_code == 200

    [line] = logs.lines()
    assert line["event"] == "search_slow"
    assert line["duration_ms_findings"] == 1.0
    assert events[0][1]["slow"] is True


def test_access_log_drops_the_search_text() -> None:
    def record(target: str) -> logging.LogRecord:
        item = logging.LogRecord(
            "uvicorn.access",
            logging.INFO,
            __file__,
            1,
            '%s - "%s %s HTTP/%s" %d',
            ("127.0.0.1", "GET", target, "1.1", 200),
            None,
        )
        assert AccessLogQueryFilter().filter(item)
        return item

    assert SECRET_TEXT not in record(f"/api/v1/search?q={SECRET_TEXT}").getMessage()
    assert SECRET_TEXT not in record(f"/api/v1/search/?q={SECRET_TEXT}").getMessage()
    assert "page=2" in record("/api/v1/notifications?page=2").getMessage()


def test_logs_are_exported_with_fields_and_the_person() -> None:
    exporter = InMemoryLogRecordExporter()
    provider = LoggerProvider()
    provider.add_log_record_processor(SimpleLogRecordProcessor(exporter))
    handler = PostHogLogHandler(provider.get_logger("trace.search"))
    record = logging.LogRecord(
        "trace.search", logging.ERROR, __file__, 1, "{}", (), None
    )
    record.search_fields = {"user_id": "u1", "types": ["projects"]}

    handler.emit(record)

    [exported] = exporter.get_finished_logs()
    attributes = dict(exported.log_record.attributes or {})
    assert attributes["posthogDistinctId"] == "u1"
    assert exported.log_record.severity_text == "ERROR"


@pytest.mark.parametrize(
    ("environment", "token"), [("test", "phc_x"), ("production", "")]
)
def test_nothing_is_sent_without_a_token_or_under_tests(environment, token) -> None:
    telemetry = SearchTelemetry()
    telemetry.start(
        environment,
        TelemetrySettings(posthog_project_token=token, _env_file=None),
    )
    assert telemetry._client is None
    telemetry.capture("search_performed", distinct_id="u1", properties={})
    telemetry.shutdown()


def test_a_broken_analytics_client_does_not_raise() -> None:
    class Broken:
        def capture(self, *_: Any, **__: Any) -> None:
            raise RuntimeError("offline")

    telemetry = SearchTelemetry()
    telemetry._client = Broken()
    telemetry.capture("search_performed", distinct_id="u1", properties={})


def test_shutdown_gives_up_on_a_slow_upload(monkeypatch) -> None:
    monkeypatch.setattr(search_telemetry_module, "SHUTDOWN_SECONDS", 0.2)
    release = threading.Event()
    closed: list[str] = []

    class Stuck:
        def shutdown(self) -> None:
            release.wait(5)

    class Quick:
        def shutdown(self) -> None:
            closed.append("logs")

    telemetry = SearchTelemetry()
    telemetry._client, telemetry._provider = Stuck(), Quick()

    started = time.monotonic()
    telemetry.shutdown()
    elapsed = time.monotonic() - started
    release.set()

    assert elapsed < 2
    assert closed == ["logs"]
