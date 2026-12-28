"""A local review waits for its computer and carries on, against real Postgres."""

from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult

from agents.execution.agent import Agent, DiffAgent
from agents.execution.executor import ReviewExecutionService
from agents.execution.patches import build_patch
from auth.credentials import credential_cipher_from_settings
from db.rls import principal_transaction
from db.session import get_redis_url
from device_bridge.relay import DeviceUnavailable
from device_bridge.waiting import WaitingReviews, has_pending_local_review
from findings.models import Finding
from remediations.models import Remediation
from remediations.patch_store import PatchStore
from reviews.config import AgentExecutionSettings
from reviews.dispatch import ReviewDispatchWorker
from reviews.models import Review, ReviewAgent, ReviewStatus
from tests.device_fakes import FakeChannel

pytestmark = pytest.mark.integration

MARKER = "MARKER_4d20_only_in_the_file"
PRESENCE = "trace:device:{owner}:{device}:connection"


class Desktop(FakeChannel):
    """A desktop that can go offline after a given number of answers."""

    def __init__(self, *, answers_left: int | None = None) -> None:
        super().__init__(
            {"a.ts": f"const a = '{MARKER}';\n", "b.ts": "export const b = 1;\n"}
        )
        self.answers_left = answers_left
        self.review_agent_id: UUID | None = None

    def call(self, action: str, parameters: dict[str, object]) -> dict[str, Any]:
        if self.answers_left == 0:
            self.calls.append((action, parameters))
            raise DeviceUnavailable("device_timeout")
        if self.answers_left is not None:
            self.answers_left -= 1
        return super().call(action, parameters)


class Model:
    """Each agent reads a.ts, then b.ts, then reports one finding."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.turns = 0
        model = self

        class ScriptedModel(BaseChatModel):
            @property
            def _llm_type(self) -> str:
                return "scripted"

            def bind_tools(self, tools, **kwargs):  # type: ignore[no-untyped-def]
                return self

            def _generate(self, messages, stop=None, run_manager=None, **kwargs):  # type: ignore[no-untyped-def]
                model.turns += 1
                turn = sum(1 for m in messages if m.type == "ai")
                name, args = [
                    ("read_file", {"source": "local", "path": "a.ts"}),
                    ("read_file", {"source": "local", "path": "b.ts"}),
                    (
                        "ReviewFindingBatch",
                        {
                            "findings": [
                                {
                                    "severity": "high",
                                    "title": "Hard-coded value",
                                    "explanation": "Written into the file.",
                                    "prompt_text": "Move it.",
                                }
                            ]
                        },
                    ),
                ][turn]
                call = {"name": name, "args": args, "id": f"call-{turn}"}
                return ChatResult(
                    generations=[
                        ChatGeneration(message=AIMessage(content="", tool_calls=[call]))
                    ]
                )

        monkeypatch.setattr(Agent, "_model", lambda self: ScriptedModel())


@pytest.fixture
def redis_client():  # type: ignore[no-untyped-def]
    from redis import Redis

    client = Redis.from_url(get_redis_url(), decode_responses=True)
    yield client
    for key in client.scan_iter("trace:device:*"):
        client.delete(key)
    client.close()


@pytest.fixture
def patches(monkeypatch: pytest.MonkeyPatch) -> list[Exception]:
    """Stand in for the patch writer; queued exceptions are raised first."""
    failures: list[Exception] = []

    def generate(self, *, review_target, **kwargs):  # type: ignore[no-untyped-def]
        if failures:
            raise failures.pop(0)
        return build_patch(
            original={"a.ts": "old\n"},
            updated={"a.ts": "new\n"},
            snapshot={
                "source_kind": "local",
                "source_identifier": review_target.source_identifier,
                "revision": review_target.source_revision,
            },
        )

    monkeypatch.setattr(DiffAgent, "run", generate)
    return failures


class LocalReview:
    def __init__(self, account, review_id: UUID, engine, redis) -> None:  # type: ignore[no-untyped-def]
        self.account = account
        self.owner_id = account.user_id
        self.id = review_id
        self.device_id = uuid4()
        self.engine = engine
        self.redis = redis
        self.set(device_id=self.device_id)

    def set(self, **values: object) -> None:
        with principal_transaction(self.engine, self.owner_id) as connection:
            connection.execute(
                sa.update(Review).where(Review.id == self.id).values(**values)
            )

    def row(self):  # type: ignore[no-untyped-def]
        with principal_transaction(self.engine, self.owner_id) as connection:
            return (
                connection.execute(
                    sa.select(Review.__table__).where(Review.id == self.id)
                )
                .mappings()
                .one()
            )

    def agent_states(self) -> list[tuple[str, str | None]]:
        with principal_transaction(self.engine, self.owner_id) as connection:
            return [
                (row.status.value, row.error_reason)
                for row in connection.execute(
                    sa.select(ReviewAgent.status, ReviewAgent.error_reason)
                    .where(ReviewAgent.review_id == self.id)
                    .order_by(ReviewAgent.assigned_at, ReviewAgent.id)
                )
            ]

    def count(self, model) -> int:  # type: ignore[no-untyped-def]
        with principal_transaction(self.engine, self.owner_id) as connection:
            query = sa.select(sa.func.count()).select_from(model)
            if model is Finding:
                query = query.where(Finding.review_id == self.id)
            return connection.execute(query).scalar_one()

    def connect(self, connection_id: str) -> None:
        key = PRESENCE.format(owner=self.owner_id, device=self.device_id)
        self.redis.set(key, connection_id, ex=60)


@pytest.fixture
def make_review(  # type: ignore[no-untyped-def]
    account_pair,
    local_project_factory,
    agent_factory,
    review_factory,
    integration_engine,
    redis_client,
):
    def create(agents: int = 1) -> LocalReview:
        owner, _ = account_pair
        project = local_project_factory(owner)
        chosen = [
            UUID(agent_factory(owner, name=f"reviewer-{index}")["id"])
            for index in range(agents)
        ]
        response = review_factory(owner, project, chosen)
        return LocalReview(
            owner, UUID(response["id"]), integration_engine, redis_client
        )

    return create


@pytest.fixture
def execute(worker_engine, integration_settings, redis_client):  # type: ignore[no-untyped-def]
    def run(review: LocalReview, desktop: Desktop) -> None:
        service = ReviewExecutionService(
            engine=worker_engine,
            credential_service=None,  # type: ignore[arg-type]
            repository_service=None,  # type: ignore[arg-type]
            settings=AgentExecutionSettings(
                REVIEW_RABBITMQ_URL="amqp://guest:guest@localhost/",
                LANGSMITH_TRACING=False,
                AGENT_OPENAI_API_KEY="fixture-key",
            ),
            device_redis=lambda: redis_client,
            channel_factory=lambda redis, **kwargs: desktop,
        )
        service._patch_store = PatchStore(
            worker_engine, credential_cipher_from_settings(integration_settings)
        )
        service.execute(
            owner_id=review.owner_id, review_id=review.id, dispatch_id=uuid4()
        )

    return run


@pytest.fixture
def waiting(worker_engine, redis_client):  # type: ignore[no-untyped-def]
    def run(*, after: timedelta = timedelta()) -> None:
        WaitingReviews(
            worker_engine, redis_client, now=lambda: datetime.now(UTC) + after
        ).run_once()

    return run


def saved_progress(worker_engine, review_id: UUID) -> bytes:  # type: ignore[no-untyped-def]
    found: list[object] = []
    with worker_engine.connect() as connection:
        for table, columns in [
            ("checkpoints", "checkpoint::text, metadata::text"),
            ("checkpoint_blobs", "channel, blob"),
            ("checkpoint_writes", "channel, blob"),
        ]:
            rows = connection.execute(
                sa.text(
                    f"SELECT {columns} FROM private.{table} "
                    "WHERE thread_id LIKE :prefix"
                ),
                {"prefix": f"{review_id}:%"},
            ).all()
            found.extend(
                bytes(v) if isinstance(v, memoryview) else v
                for row in rows
                for v in row
            )
    return repr(found).encode() if found else b""


def test_an_offline_computer_pauses_the_review_and_it_carries_on(
    make_review, execute, waiting, worker_engine, redis_client, patches, monkeypatch
) -> None:
    model = Model(monkeypatch)
    review = make_review()
    review.connect("first-connection")

    execute(review, Desktop(answers_left=1))

    paused = review.row()
    assert paused["status"] is ReviewStatus.QUEUED
    assert paused["device_wait_since"] is not None
    assert review.agent_states() == [("assigned", None)]
    saved = saved_progress(worker_engine, review.id)
    assert saved and MARKER.encode() not in saved
    for key in redis_client.scan_iter("trace:*"):
        if redis_client.type(key) == "string":
            assert MARKER not in redis_client.get(key)

    # Another queued job for the same review leaves it alone.
    untouched = Desktop()
    execute(review, untouched)
    assert untouched.calls == []

    redis_client.delete(PRESENCE.format(owner=review.owner_id, device=review.device_id))
    waiting(after=timedelta(minutes=5))
    assert review.row()["device_wait_since"] is not None

    review.connect("second-connection")
    waiting()
    assert review.row()["device_wait_since"] is None

    returned = Desktop()
    execute(review, returned)

    assert review.row()["status"] is ReviewStatus.COMPLETED
    assert returned.calls == [
        ("read_file", {"path": "b.ts"}),
        ("read_file", {"path": "a.ts"}),
    ]
    assert model.turns == 3
    assert review.count(Finding) == 1
    assert review.count(Remediation) == 1
    assert returned.closed
    assert saved_progress(worker_engine, review.id) == b""


def test_a_local_review_is_traced_by_the_client_that_hides_contents(
    make_review, execute, patches, monkeypatch
) -> None:
    Model(monkeypatch)
    asked: list[str] = []
    monkeypatch.setattr(
        ReviewExecutionService,
        "_tracing_client",
        lambda self, *, source_kind: asked.append(source_kind),
    )
    review = make_review()

    execute(review, Desktop())

    assert asked == ["local"]


def test_the_same_connection_is_tried_again_after_a_minute(
    make_review, execute, waiting, patches, monkeypatch
) -> None:
    Model(monkeypatch)
    review = make_review()
    review.connect("only-connection")
    execute(review, Desktop(answers_left=0))

    waiting()
    assert review.row()["device_wait_since"] is not None

    review.connect("only-connection")
    waiting(after=timedelta(seconds=61))
    assert review.row()["device_wait_since"] is None


def test_a_review_fails_after_a_day_offline(
    make_review, execute, waiting, worker_engine, patches, monkeypatch
) -> None:
    Model(monkeypatch)
    review = make_review()
    execute(review, Desktop(answers_left=1))

    waiting(after=timedelta(hours=23))
    assert review.row()["status"] is ReviewStatus.QUEUED

    waiting(after=timedelta(hours=25))
    failed = review.row()
    assert failed["status"] is ReviewStatus.FAILED
    assert failed["device_wait_since"] is None
    assert review.agent_states() == [("failed", "device_offline")]
    assert saved_progress(worker_engine, review.id) == b""


def test_a_review_that_keeps_timing_out_fails_instead_of_looping(
    make_review, execute, patches, monkeypatch
) -> None:
    Model(monkeypatch)
    monkeypatch.setattr("device_bridge.waiting.MAX_INTERRUPTIONS", 3)
    review = make_review()

    for _ in range(3):
        review.set(device_wait_since=None, status=ReviewStatus.QUEUED)
        execute(review, Desktop(answers_left=0))

    assert review.row()["status"] is ReviewStatus.FAILED
    assert review.agent_states() == [("failed", "device_not_responding")]


def test_a_waiting_review_can_be_cancelled(
    make_review, execute, waiting, worker_engine, patches, monkeypatch
) -> None:
    Model(monkeypatch)
    review = make_review()
    execute(review, Desktop(answers_left=1))

    response = review.account.request("POST", f"/api/v1/reviews/{review.id}/cancel")
    assert response.status_code == 200, response.text
    review.connect("a-connection")
    waiting()

    assert review.row()["status"] is ReviewStatus.CANCELLED
    assert saved_progress(worker_engine, review.id) == b""


def test_finished_agents_are_not_run_again(
    make_review, execute, waiting, patches, monkeypatch
) -> None:
    model = Model(monkeypatch)
    review = make_review(agents=2)
    # The first agent gets both files; the second finds the computer gone.
    desktop = Desktop(answers_left=2)
    original_call = desktop.call
    execute_calls: list[str] = []

    def call(action: str, parameters: dict[str, object]) -> dict[str, Any]:
        execute_calls.append(str(parameters.get("path")))
        return original_call(action, parameters)

    desktop.call = call  # type: ignore[method-assign]
    # Without a shared cache the second agent has to ask again.
    monkeypatch.setattr(
        "agents.execution.source.CachedSourceReader.read_file",
        lambda self, *, path, log_context: self.reader.read_file(
            path=path, log_context=log_context
        ),
    )
    execute(review, desktop)

    assert [state for state, _ in review.agent_states()] == ["completed", "assigned"]
    turns_before = model.turns

    review.set(device_wait_since=None)
    execute(review, Desktop())

    assert [state for state, _ in review.agent_states()] == ["completed", "completed"]
    assert review.row()["status"] is ReviewStatus.COMPLETED
    # The second agent had asked for its first file, so it carries on from there.
    assert turns_before == 4
    assert model.turns - turns_before == 2
    assert review.count(Finding) == 2


def test_interrupted_while_writing_a_fix(
    make_review, execute, patches, monkeypatch
) -> None:
    model = Model(monkeypatch)
    review = make_review()
    patches.append(DeviceUnavailable("device_timeout"))

    execute(review, Desktop())
    assert review.row()["device_wait_since"] is not None

    review.set(device_wait_since=None)
    execute(review, Desktop())

    assert review.row()["status"] is ReviewStatus.COMPLETED
    assert model.turns == 3
    assert review.count(Finding) == 1
    assert review.count(Remediation) == 1
    with principal_transaction(review.engine, review.owner_id) as connection:
        states = connection.execute(
            sa.select(Remediation.generation_status).where(
                Remediation.owner_id == review.owner_id
            )
        ).scalars()
        assert list(states) == ["ready"]


def test_a_changed_folder_copy_fails_the_review(
    make_review, execute, patches, monkeypatch
) -> None:
    Model(monkeypatch)
    review = make_review()
    execute(review, Desktop(answers_left=1))
    review.set(device_wait_since=None)

    changed = Desktop()
    changed.files["a.ts"] = "something else\n"
    execute(review, changed)

    assert review.row()["status"] is ReviewStatus.FAILED
    assert review.agent_states() == [("failed", "local_source_changed")]


def test_dispatch_leaves_a_waiting_review_alone(
    make_review, execute, worker_engine, patches, monkeypatch
) -> None:
    Model(monkeypatch)
    review = make_review()
    execute(review, Desktop(answers_left=0))
    dispatcher = ReviewDispatchWorker(engine=worker_engine, publisher=None)  # type: ignore[arg-type]

    claimed = []
    while (claim := dispatcher._claim()) is not None:
        claimed.append(claim.review_id)

    assert review.id not in claimed


def test_the_application_role_cannot_read_saved_progress(integration_engine) -> None:
    with (
        integration_engine.connect() as connection,
        pytest.raises(sa.exc.ProgrammingError, match="permission denied"),
    ):
        connection.execute(sa.text("SELECT 1 FROM private.checkpoints"))


def test_a_waiting_or_running_review_keeps_the_connection_open(
    make_review, integration_engine
) -> None:
    review = make_review()
    owner, device = review.owner_id, str(review.device_id)

    assert has_pending_local_review(integration_engine, owner, device)
    assert not has_pending_local_review(integration_engine, owner, str(uuid4()))
    assert not has_pending_local_review(integration_engine, uuid4(), device)
    assert not has_pending_local_review(integration_engine, owner, "not-a-device")

    review.set(status=ReviewStatus.CANCELLED)
    assert not has_pending_local_review(integration_engine, owner, device)
