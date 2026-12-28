"""Durable review execution with safe logs and optional LangSmith tracing."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

import sqlalchemy as sa
from langgraph.checkpoint.base import BaseCheckpointSaver
from langsmith import Client
from langsmith.run_helpers import tracing_context
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

from agents.execution.agent import (
    Agent,
    DiffAgent,
    ReviewFindingOutput,
    ReviewOutputInvalid,
    ReviewTarget,
)
from agents.execution.checkpoint import open_saver, thread_id
from agents.execution.diagnostics import PatchGenerationError
from agents.execution.orchestrator import OrchestratorAgent
from agents.execution.redaction import redact_text
from agents.execution.source import CachedSourceReader, SourceReader, SourceRegistry
from agents.execution.tools import ToolExecutionContext
from auth.credential_service import CredentialService, CredentialServiceError
from auth.errors import (
    GithubAuthorizationRequired,
    ProviderRateLimited,
    ProviderUnavailable,
    RepositoryNotFound,
)
from auth.uuids import uuid7
from credentials.models import CredentialProvider
from db.rls import principal_transaction
from db.types import RepositorySource
from device_bridge import waiting
from device_bridge.clients import get_worker_redis
from device_bridge.relay import DeviceChannel, DeviceSnapshotMissing, DeviceUnavailable
from device_bridge.source import DeviceSourceReader
from external_repositories.service import RepositoryService
from findings.models import Finding
from notifications.models import NotificationEventType
from notifications.service import create_notification
from projects.models import Project
from remediations.models import (
    Remediation,
    RemediationPullRequestOutboxJob,
)
from remediations.patch_store import PatchStore
from reviews.config import AgentExecutionSettings
from reviews.failure import fail_review
from reviews.models import (
    Review,
    ReviewAgent,
    ReviewAgentAttempt,
    ReviewAgentAttemptStatus,
    ReviewAgentExecutionConfig,
    ReviewAgentStatus,
    ReviewStatus,
)
from users.models import User

logger = logging.getLogger("trace.agent_execution")

_FINISHED_AGENT = (ReviewAgentStatus.COMPLETED, ReviewAgentStatus.FAILED)


class ExecutionFailure(RuntimeError):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclass(frozen=True, slots=True)
class SelectedAgentExecution:
    """One selected agent's immutable review and credential snapshots."""

    review_agent: ReviewAgent
    credential_snapshot: ReviewAgentExecutionConfig


def _log(event: str, **fields: object) -> None:
    """Emit one JSON object; callers must only supply approved metadata."""
    logger.info(json.dumps({"event": event, **fields}, default=str, sort_keys=True))


def _source_failure_code(
    error: GithubAuthorizationRequired
    | ProviderRateLimited
    | ProviderUnavailable
    | RepositoryNotFound,
) -> str:
    if isinstance(error, GithubAuthorizationRequired):
        return "source_authorization_failed"
    if isinstance(error, ProviderRateLimited):
        return "source_rate_limited"
    if isinstance(error, RepositoryNotFound):
        return "source_not_found"
    return "source_unavailable"


def _withhold_error_text(traced: dict) -> dict:
    """Trace which error happened, never its message: it can quote files."""
    kind = re.match(r"\w+", str(traced.get("error", "")))
    name = kind.group() if kind else "Error"
    return {"error": f"{name}: text withheld, it can quote local files"}


class ReviewExecutionService:
    def __init__(
        self,
        *,
        engine: Engine,
        credential_service: CredentialService,
        repository_service: RepositoryService,
        settings: AgentExecutionSettings,
        device_redis: Callable[[], Any] = get_worker_redis,
        channel_factory: Callable[..., Any] = DeviceChannel,
    ) -> None:
        self._device_redis = device_redis
        self._channel_factory = channel_factory
        self._engine = engine
        self._credential_service = credential_service
        self._repository_service = repository_service
        self._settings = settings
        self._settings.validate_for_execution()
        self._langsmith: Client | None = None
        self._private_langsmith: Client | None = None
        if self._settings.langsmith_tracing:
            self._langsmith = self._new_langsmith_client(
                hide_inputs=self._settings.langsmith_hide_inputs,
                hide_outputs=self._settings.langsmith_hide_outputs,
            )
        self._orchestrator = OrchestratorAgent()
        self._patch_store = PatchStore(engine)

    def _new_langsmith_client(
        self,
        *,
        hide_inputs: bool,
        hide_outputs: bool,
        anonymizer: Callable[[dict], dict] | None = None,
    ) -> Client:
        api_key = self._settings.langsmith_api_key
        if api_key is None:
            raise RuntimeError("LangSmith API key is required when tracing is enabled")
        return Client(
            api_key=api_key.get_secret_value(),
            api_url=self._settings.langsmith_endpoint,
            hide_inputs=hide_inputs,
            hide_outputs=hide_outputs,
            anonymizer=anonymizer,
        )

    def _tracing_client(self, *, source_kind: str) -> Client | None:
        """What a local review reads is the user's files, so it is never sent."""
        if source_kind != "local" or self._langsmith is None:
            return self._langsmith
        if self._private_langsmith is None:
            # The anonymizer only ever sees errors: hidden inputs and outputs
            # are dropped before it is asked.
            self._private_langsmith = self._new_langsmith_client(
                hide_inputs=True,
                hide_outputs=True,
                anonymizer=_withhold_error_text,
            )
        return self._private_langsmith

    def execute(self, *, owner_id: UUID, review_id: UUID, dispatch_id: UUID) -> None:
        review_claimed = self._claim_queued_review(
            owner_id=owner_id, review_id=review_id
        )
        if not review_claimed:
            _log(
                "review_execution_skipped",
                review_id=review_id,
                dispatch_id=dispatch_id,
                owner_id=owner_id,
            )
            return
        review, selected_agent_executions = self._load_review_and_selected_agents(
            owner_id=owner_id,
            review_id=review_id,
        )
        selected_review_agents = [
            selected_agent.review_agent for selected_agent in selected_agent_executions
        ]
        # A review that waited for its computer keeps what already finished.
        unfinished = [
            selected_agent
            for selected_agent in selected_agent_executions
            if selected_agent.review_agent.status not in _FINISHED_AGENT
        ]
        device = self._device_reader(owner_id=owner_id, review=review)
        execution_started_at = time.monotonic()
        trace_metadata = {
            "review_id": str(review_id),
            "dispatch_id": str(dispatch_id),
            "source_kind": review.source_kind.value,
            "source_revision": review.source_revision,
        }
        try:
            with tracing_context(
                project_name=self._settings.langsmith_project,
                metadata=trace_metadata,
                client=self._tracing_client(source_kind=review.source_kind.value),
                enabled=self._settings.langsmith_tracing,
            ):
                review_target = ReviewTarget(
                    source_kind=review.source_kind.value,
                    source_identifier=review.source_identifier,
                    source_revision=review.source_revision,
                )
                with (
                    self._open_review_source_access(
                        owner_id=owner_id,
                        review=review,
                        device=device,
                    ) as repository_access,
                    self._open_saved_progress(device) as saver,
                ):
                    tool_context = ToolExecutionContext(
                        owner_id=owner_id,
                        source_kind=review.source_kind.value,
                        source_identifier=review.source_identifier,
                        source_revision=review.source_revision,
                        repository_access=CachedSourceReader(repository_access)
                        if repository_access is not None
                        else None,
                        review_id=review_id,
                        tavily_api_key=self._settings.tavily_api_key,
                        device=device,
                        saver=saver,
                    )
                    for selected_agent in unfinished:
                        self._execute_selected_agent(
                            owner_id=owner_id,
                            review=review,
                            selected_agent=selected_agent,
                            review_target=review_target,
                            tool_context=tool_context,
                            dispatch_id=dispatch_id,
                        )
                        if saver is not None:
                            saver.delete_thread(
                                thread_id(review_id, selected_agent.review_agent.id)
                            )
            self._finalize_review_status(owner_id=owner_id, review_id=review_id)
            _log(
                "review_execution_completed",
                review_id=review_id,
                dispatch_id=dispatch_id,
                graph_duration_ms=round(
                    (time.monotonic() - execution_started_at) * 1000
                ),
            )
        except DeviceUnavailable as error:
            self._pause_review(owner_id=owner_id, review=review, reason=str(error))
            return
        except DeviceSnapshotMissing as error:
            self._fail_review_and_selected_agents(
                owner_id=owner_id,
                review_id=review_id,
                review_agents=selected_review_agents,
                failure_code="local_source_changed"
                if str(error) == "source_changed"
                else "local_source_snapshot_unavailable",
            )
        except ExecutionFailure as error:
            self._fail_review_and_selected_agents(
                owner_id=owner_id,
                review_id=review_id,
                review_agents=selected_review_agents,
                failure_code=error.code,
            )
        if device is not None:
            device.close()  # The review is over; the desktop can drop its copy.

    def _device_reader(
        self, *, owner_id: UUID, review: Review
    ) -> DeviceSourceReader | None:
        """For a local review whose files are still on the user's computer."""
        if review.source_kind.value != "local" or review.device_id is None:
            return None
        channel = self._channel_factory(
            self._device_redis(),
            owner_id=owner_id,
            device_id=str(review.device_id),
            review_id=review.id,
        )
        return DeviceSourceReader(channel)

    @contextmanager
    def _open_saved_progress(
        self, device: DeviceSourceReader | None
    ) -> Iterator[BaseCheckpointSaver | None]:
        """Only a review that may have to wait saves its progress."""
        if device is None:
            yield None
            return
        with open_saver(self._engine) as saver:
            yield saver

    def _pause_review(self, *, owner_id: UUID, review: Review, reason: str) -> None:
        with principal_transaction(self._engine, owner_id) as connection:
            interruptions = connection.execute(
                sa.select(sa.func.count())
                .select_from(ReviewAgentAttempt)
                .where(
                    ReviewAgentAttempt.owner_id == owner_id,
                    ReviewAgentAttempt.review_id == review.id,
                    ReviewAgentAttempt.failure_code == "device_unavailable",
                )
            ).scalar_one()
            give_up = interruptions >= waiting.MAX_INTERRUPTIONS
            if give_up:
                fail_review(
                    connection,
                    owner_id=owner_id,
                    review_id=review.id,
                    failure_code="device_not_responding",
                )
            else:
                connection.execute(
                    sa.update(Review)
                    .where(
                        Review.id == review.id,
                        Review.owner_id == owner_id,
                        Review.status == ReviewStatus.RUNNING,
                    )
                    .values(status=ReviewStatus.QUEUED, device_wait_since=sa.func.now())
                )
                connection.execute(
                    sa.update(ReviewAgent)
                    .where(
                        ReviewAgent.owner_id == owner_id,
                        ReviewAgent.review_id == review.id,
                        ReviewAgent.status == ReviewAgentStatus.RUNNING,
                    )
                    .values(status=ReviewAgentStatus.ASSIGNED)
                )
        if not give_up:
            waiting.note_wait(
                self._device_redis(),
                owner_id=owner_id,
                device_id=str(review.device_id),
                review_id=review.id,
            )
        _log(
            "review_execution_gave_up" if give_up else "review_execution_paused",
            review_id=review.id,
            reason=reason,
        )

    @contextmanager
    def _open_review_source_access(
        self,
        *,
        owner_id: UUID,
        review: Review,
        device: DeviceSourceReader | None = None,
    ) -> Iterator[SourceReader | None]:
        """Open a provider reader only for source kinds implemented by execution.

        Tools retain responsibility for returning ``source_execution_unsupported``
        when an agent attempts an operation for a source kind without an adapter.
        This prevents a local or GitLab review identifier from being validated as a
        GitHub numeric repository ID before the agent starts.
        """
        if device is not None:
            yield device
            return
        if review.source_kind.value == "local":
            # Reviews queued before folders stayed on the computer.
            from repository_intelligence.local_source import LocalReviewSourceAccess

            try:
                reader = LocalReviewSourceAccess.open(
                    engine=self._engine,
                    owner_id=owner_id,
                    review_id=review.id,
                    revision=review.source_revision,
                    cipher=self._patch_store.cipher,
                )
            except sa.exc.SQLAlchemyError:
                raise
            except (ValueError, RuntimeError):
                raise ExecutionFailure("local_source_snapshot_unavailable") from None
            yield reader
            return
        if review.source_kind.value != "github":
            yield None
            return

        with self._repository_service.open_review_github_source_access(
            owner_id=owner_id,
            repository_identifier=review.source_identifier,
            revision=review.source_revision,
            max_concurrent_requests=self._settings.github_max_concurrent_requests,
            max_attempts=self._settings.github_get_max_attempts,
            retry_base_seconds=self._settings.github_retry_base_seconds,
            retry_max_seconds=self._settings.github_retry_max_seconds,
        ) as repository_access:
            yield repository_access

    def _claim_queued_review(self, *, owner_id: UUID, review_id: UUID) -> bool:
        with principal_transaction(self._engine, owner_id) as connection:
            review = connection.execute(
                sa.select(Review.status)
                .where(
                    Review.id == review_id,
                    Review.owner_id == owner_id,
                    # A waiting review's other queued jobs leave it alone.
                    Review.device_wait_since.is_(None),
                )
                .with_for_update()
            ).scalar_one_or_none()
            if review is not ReviewStatus.QUEUED:
                return False
            result = connection.execute(
                sa.update(Review)
                .where(
                    Review.id == review_id,
                    Review.owner_id == owner_id,
                    Review.status == ReviewStatus.QUEUED,
                )
                .values(
                    status=ReviewStatus.RUNNING,
                    started_at=sa.func.coalesce(Review.started_at, sa.func.now()),
                )
            )
            if result.rowcount != 1:
                return False
            create_notification(
                connection,
                owner_id=owner_id,
                event_type=NotificationEventType.REVIEW_STARTED,
                dedupe_key=f"review:{review_id}:started",
                review_id=review_id,
            )
            return True

    def _load_review_and_selected_agents(
        self, *, owner_id: UUID, review_id: UUID
    ) -> tuple[Review, list[SelectedAgentExecution]]:
        with (
            principal_transaction(self._engine, owner_id) as connection,
            Session(bind=connection) as session,
        ):
            review = session.execute(
                sa.select(Review).where(
                    Review.id == review_id, Review.owner_id == owner_id
                )
            ).scalar_one()
            selected_agent_executions = [
                SelectedAgentExecution(
                    review_agent=review_agent,
                    credential_snapshot=credential_snapshot,
                )
                for review_agent, credential_snapshot in session.execute(
                    sa.select(ReviewAgent, ReviewAgentExecutionConfig)
                    .join(
                        ReviewAgentExecutionConfig,
                        sa.and_(
                            ReviewAgentExecutionConfig.owner_id == ReviewAgent.owner_id,
                            ReviewAgentExecutionConfig.review_id
                            == ReviewAgent.review_id,
                            ReviewAgentExecutionConfig.review_agent_id
                            == ReviewAgent.id,
                        ),
                    )
                    .where(
                        ReviewAgent.review_id == review_id,
                        ReviewAgent.owner_id == owner_id,
                    )
                    .order_by(ReviewAgent.assigned_at, ReviewAgent.id)
                ).all()
            ]
        return review, selected_agent_executions

    def _execute_selected_agent(
        self,
        *,
        owner_id: UUID,
        review: Review,
        selected_agent: SelectedAgentExecution,
        review_target: ReviewTarget,
        tool_context: ToolExecutionContext,
        dispatch_id: UUID,
    ) -> None:
        review_agent = selected_agent.review_agent
        attempt_id = self._start_review_agent_attempt(
            owner_id=owner_id,
            review=review,
            review_agent=review_agent,
        )
        provider_call_started_at = time.monotonic()
        if tool_context.device is not None:
            tool_context.device.serving(review_agent.id)
        try:
            runtime_agent = self._build_runtime_agent(
                owner_id=owner_id,
                review_agent=review_agent,
                credential_snapshot=selected_agent.credential_snapshot,
            )
            attempt_context = replace(
                tool_context,
                review_agent_id=review_agent.id,
                attempt_id=attempt_id,
                read_paths=set(),
                source_registry=SourceRegistry(),
            )
            finding_batch = self._orchestrator.run(
                review_target=review_target,
                tool_context=attempt_context,
                agents=(runtime_agent,),
            )[0]
            if any(
                isinstance(item, ReviewFindingOutput) for item in finding_batch.findings
            ):
                staged = self._stage_findings(
                    owner_id=owner_id,
                    review=review,
                    review_agent=review_agent,
                    findings=finding_batch.findings,
                )
                for finding, remediation_id in staged:
                    self._patch_store.start(
                        owner_id=owner_id, remediation_id=remediation_id
                    )
                    try:
                        patch = DiffAgent(
                            provider=runtime_agent.provider,
                            model=runtime_agent.model,
                            api_key=runtime_agent.api_key,
                        ).run(
                            finding=finding,
                            review_target=review_target,
                            tool_context=replace(
                                attempt_context,
                                read_paths=set(),
                                source_registry=SourceRegistry(),
                            ),
                            on_submission=lambda remediation_id=remediation_id, **values: (
                                self._patch_store.record_submission(
                                    owner_id=owner_id,
                                    remediation_id=remediation_id,
                                    review_attempt_id=attempt_id,
                                    **values,
                                )
                            ),
                        )
                        self._patch_store.save(
                            owner_id=owner_id,
                            remediation_id=remediation_id,
                            patch=patch,
                        )
                    except PatchGenerationError as error:
                        self._patch_store.fail(
                            owner_id=owner_id,
                            remediation_id=remediation_id,
                            diagnostic=error.diagnostic(),
                        )
                        _log(
                            "remediation_generation_failed",
                            review_id=review.id,
                            remediation_id=remediation_id,
                            diagnostic=error.diagnostic(),
                        )
        except sa.exc.SQLAlchemyError:
            raise  # Database outages must reach delivery recovery, not become provider errors.
        except (DeviceUnavailable, DeviceSnapshotMissing) as error:
            # About the user's computer, not the model provider.
            self._close_interrupted_attempt(
                owner_id=owner_id,
                attempt_id=attempt_id,
                failure_code="device_unavailable"
                if isinstance(error, DeviceUnavailable)
                else "local_source_unavailable",
            )
            raise
        except (CredentialServiceError, ExecutionFailure, ValueError) as error:
            failure_code = (
                "review_output_invalid"
                if isinstance(error, ReviewOutputInvalid)
                else "model_access_unavailable"
            )
            self._finish_review_agent_attempt(
                owner_id=owner_id,
                review_agent=review_agent,
                attempt_id=attempt_id,
                failure_code=failure_code,
            )
            _log(
                "agent_execution_failed",
                review_id=review.id,
                review_agent_id=review_agent.id,
                attempt_id=attempt_id,
                dispatch_id=dispatch_id,
                failure_code=failure_code,
                error_class=type(error).__name__,
            )
            return
        except (
            GithubAuthorizationRequired,
            ProviderRateLimited,
            ProviderUnavailable,
            RepositoryNotFound,
        ) as error:
            failure_code = _source_failure_code(error)
            self._finish_review_agent_attempt(
                owner_id=owner_id,
                review_agent=review_agent,
                attempt_id=attempt_id,
                failure_code=failure_code,
            )
            _log(
                "agent_execution_failed",
                review_id=review.id,
                review_agent_id=review_agent.id,
                attempt_id=attempt_id,
                dispatch_id=dispatch_id,
                failure_code=failure_code,
                error_class=type(error).__name__,
            )
            return
        except Exception as error:  # noqa: BLE001 - provider SDKs have no shared error base.
            self._finish_review_agent_attempt(
                owner_id=owner_id,
                review_agent=review_agent,
                attempt_id=attempt_id,
                failure_code="provider_execution_failed",
            )
            _log(
                "agent_execution_failed",
                review_id=review.id,
                review_agent_id=review_agent.id,
                attempt_id=attempt_id,
                dispatch_id=dispatch_id,
                failure_code="provider_execution_failed",
                error_class=type(error).__name__,
            )
            return
        self._finish_review_agent_attempt(
            owner_id=owner_id,
            review_agent=review_agent,
            attempt_id=attempt_id,
            failure_code=None,
        )
        _log(
            "agent_execution_completed",
            review_id=review.id,
            review_agent_id=review_agent.id,
            agent_id=review_agent.agent_id,
            attempt_id=attempt_id,
            provider=review_agent.agent_model_provider,
            model=review_agent.agent_model_name,
            provider_latency_ms=round(
                (time.monotonic() - provider_call_started_at) * 1000
            ),
        )

    def _build_runtime_agent(
        self,
        *,
        owner_id: UUID,
        review_agent: ReviewAgent,
        credential_snapshot: ReviewAgentExecutionConfig,
    ) -> Agent:
        api_key = self._resolve_model_api_key(
            owner_id=owner_id,
            credential_id=credential_snapshot.credential_id,
            provider=review_agent.agent_model_provider,
        )
        return Agent(
            provider=review_agent.agent_model_provider,
            model=review_agent.agent_model_name,
            skills=tuple(review_agent.agent_skills),
            metadata={
                "category": review_agent.agent_specialization.value,
                "personality": review_agent.agent_personality or "",
            },
            api_key=api_key,
        )

    def _resolve_model_api_key(
        self, *, owner_id: UUID, credential_id: UUID | None, provider: str
    ) -> str | None:
        if credential_id is not None:
            credential_payload = self._credential_service.decrypt_for_provider_call(
                owner_id=owner_id, credential_id=credential_id
            )
            api_key = credential_payload.get("api_key")
            if not isinstance(api_key, str) or not api_key:
                raise ExecutionFailure("model_access_unavailable")
            return api_key
        trace_managed_api_key = {
            CredentialProvider.OPENAI.value: self._settings.openai_api_key,
            CredentialProvider.ANTHROPIC.value: self._settings.anthropic_api_key,
            CredentialProvider.GOOGLE.value: self._settings.google_api_key,
            CredentialProvider.XAI.value: self._settings.xai_api_key,
        }.get(provider)
        if (
            trace_managed_api_key is None
            or not trace_managed_api_key.get_secret_value()
        ):
            raise ExecutionFailure("model_access_unavailable")
        return trace_managed_api_key.get_secret_value()

    def _start_review_agent_attempt(
        self,
        *,
        owner_id: UUID,
        review: Review,
        review_agent: ReviewAgent,
    ) -> UUID:
        attempt_id = uuid7()
        with principal_transaction(self._engine, owner_id) as connection:
            next_attempt_number = (
                connection.execute(
                    sa.select(
                        sa.func.coalesce(
                            sa.func.max(ReviewAgentAttempt.attempt_number), 0
                        )
                    ).where(
                        ReviewAgentAttempt.owner_id == owner_id,
                        ReviewAgentAttempt.review_agent_id == review_agent.id,
                    )
                ).scalar_one()
                + 1
            )
            connection.execute(
                sa.insert(ReviewAgentAttempt).values(
                    id=attempt_id,
                    owner_id=owner_id,
                    review_id=review.id,
                    review_agent_id=review_agent.id,
                    attempt_number=next_attempt_number,
                    status=ReviewAgentAttemptStatus.STARTED,
                    started_at=datetime.now(UTC),
                )
            )
            connection.execute(
                sa.update(ReviewAgent)
                .where(
                    ReviewAgent.id == review_agent.id, ReviewAgent.owner_id == owner_id
                )
                .values(status=ReviewAgentStatus.RUNNING, started_at=sa.func.now())
            )
        return attempt_id

    def _stage_findings(self, *, owner_id, review, review_agent, findings):
        staged = []
        with principal_transaction(self._engine, owner_id) as connection:
            for finding in findings:
                normalized = finding.model_dump(mode="json", exclude={"prompt_text"})
                redacted = {
                    key: redact_text(value) if isinstance(value, str) else value
                    for key, value in normalized.items()
                }
                digest = hashlib.sha256(
                    json.dumps(redacted, sort_keys=True, separators=(",", ":")).encode()
                ).digest()
                values = dict(
                    id=uuid7(),
                    owner_id=owner_id,
                    review_id=review.id,
                    agent_id=review_agent.agent_id,
                    content_digest=digest,
                    category=review_agent.agent_specialization,
                    **redacted,
                )
                finding_id = connection.execute(
                    pg_insert(Finding)
                    .values(**values)
                    .on_conflict_do_nothing(
                        index_elements=[
                            Finding.owner_id,
                            Finding.review_id,
                            Finding.agent_id,
                            Finding.content_digest,
                        ],
                        index_where=Finding.content_digest.is_not(None),
                    )
                    .returning(Finding.id)
                ).scalar_one_or_none()
                if finding_id is None:
                    finding_id = connection.execute(
                        sa.select(Finding.id).where(
                            Finding.owner_id == owner_id,
                            Finding.review_id == review.id,
                            Finding.agent_id == review_agent.agent_id,
                            Finding.content_digest == digest,
                        )
                    ).scalar_one()
                row = connection.execute(
                    sa.select(Remediation.id, Remediation.generation_status).where(
                        Remediation.owner_id == owner_id,
                        Remediation.finding_id == finding_id,
                        Remediation.generation_contract_version == 2,
                    )
                ).one_or_none()
                if row is not None:
                    # Delivery replay never regenerates finished work, but a worker that
                    # died mid-generation must not leave "Preparing changes" forever.
                    if row.generation_status in {"pending", "running"}:
                        staged.append((finding, row.id))
                    continue
                remediation_id = uuid7()
                inserted = connection.execute(
                    pg_insert(Remediation)
                    .values(
                        id=remediation_id,
                        owner_id=owner_id,
                        project_id=review.project_id,
                        finding_id=finding_id,
                        prompt_text=redact_text(finding.prompt_text),
                        proposed_diff="",
                        generation_status="pending",
                        generation_contract_version=2,
                    )
                    .on_conflict_do_nothing(
                        index_elements=[Remediation.owner_id, Remediation.finding_id],
                        index_where=Remediation.generation_contract_version == 2,
                    )
                    .returning(Remediation.id)
                ).scalar_one_or_none()
                if inserted is not None:
                    staged.append((finding, remediation_id))
            if staged:
                create_notification(
                    connection,
                    owner_id=owner_id,
                    event_type=NotificationEventType.FINDINGS_AVAILABLE,
                    dedupe_key=f"review:{review.id}:findings_available",
                    review_id=review.id,
                )
        _log(
            "findings_staged",
            review_id=review.id,
            review_agent_id=review_agent.id,
            findings_count=len(findings),
        )
        return staged

    def _close_interrupted_attempt(
        self, *, owner_id: UUID, attempt_id: UUID, failure_code: str
    ) -> None:
        """End the attempt only; the review decides what happens to the agent."""
        with principal_transaction(self._engine, owner_id) as connection:
            connection.execute(
                sa.update(ReviewAgentAttempt)
                .where(
                    ReviewAgentAttempt.id == attempt_id,
                    ReviewAgentAttempt.owner_id == owner_id,
                )
                .values(
                    status=ReviewAgentAttemptStatus.FAILED,
                    failure_code=failure_code,
                    completed_at=sa.func.now(),
                )
            )

    def _finish_review_agent_attempt(
        self,
        *,
        owner_id: UUID,
        review_agent: ReviewAgent,
        attempt_id: UUID,
        failure_code: str | None,
    ) -> None:
        succeeded = failure_code is None
        with principal_transaction(self._engine, owner_id) as connection:
            connection.execute(
                sa.update(ReviewAgentAttempt)
                .where(
                    ReviewAgentAttempt.id == attempt_id,
                    ReviewAgentAttempt.owner_id == owner_id,
                )
                .values(
                    status=ReviewAgentAttemptStatus.SUCCEEDED
                    if succeeded
                    else ReviewAgentAttemptStatus.FAILED,
                    failure_code=failure_code,
                    completed_at=sa.func.now(),
                )
            )
            connection.execute(
                sa.update(ReviewAgent)
                .where(
                    ReviewAgent.id == review_agent.id, ReviewAgent.owner_id == owner_id
                )
                .values(
                    status=ReviewAgentStatus.COMPLETED
                    if succeeded
                    else ReviewAgentStatus.FAILED,
                    error_reason=failure_code,
                    completed_at=sa.func.now(),
                )
            )

    def _fail_review_and_selected_agents(
        self,
        *,
        owner_id: UUID,
        review_id: UUID,
        review_agents: list[ReviewAgent],
        failure_code: str,
    ) -> None:
        with principal_transaction(self._engine, owner_id) as connection:
            fail_review(
                connection,
                owner_id=owner_id,
                review_id=review_id,
                failure_code=failure_code,
            )
        _log(
            "review_execution_failed",
            review_id=review_id,
            failure_code=failure_code,
            selected_agent_count=len(review_agents),
        )

    def _finalize_review_status(self, *, owner_id: UUID, review_id: UUID) -> None:
        with principal_transaction(self._engine, owner_id) as connection:
            failed_agent_count = connection.execute(
                sa.select(sa.func.count())
                .select_from(ReviewAgent)
                .where(
                    ReviewAgent.owner_id == owner_id,
                    ReviewAgent.review_id == review_id,
                    ReviewAgent.status == ReviewAgentStatus.FAILED,
                )
            ).scalar_one()
            terminal_status = (
                ReviewStatus.FAILED if failed_agent_count else ReviewStatus.COMPLETED
            )
            updated = connection.execute(
                sa.update(Review)
                .where(
                    Review.id == review_id,
                    Review.owner_id == owner_id,
                    Review.status.in_([ReviewStatus.QUEUED, ReviewStatus.RUNNING]),
                )
                .values(status=terminal_status, completed_at=sa.func.now())
            )
            if updated.rowcount == 1:
                # PR intents become eligible only after all reviewers are terminal.
                ready_ids = (
                    connection.execute(
                        sa.select(Remediation.id)
                        .join(
                            Finding,
                            sa.and_(
                                Finding.owner_id == Remediation.owner_id,
                                Finding.id == Remediation.finding_id,
                            ),
                        )
                        .join(
                            Project,
                            sa.and_(
                                Project.owner_id == Remediation.owner_id,
                                Project.id == Remediation.project_id,
                            ),
                        )
                        .where(
                            Finding.owner_id == owner_id,
                            Finding.review_id == review_id,
                            Remediation.generation_status == "ready",
                            Project.source == RepositorySource.GITHUB,
                        )
                    )
                    .scalars()
                    .all()
                )
                automatic = connection.execute(
                    sa.select(User.automatic_pull_requests).where(User.id == owner_id)
                ).scalar_one_or_none()
                if terminal_status is ReviewStatus.COMPLETED and automatic:
                    for remediation_id in ready_ids:
                        connection.execute(
                            pg_insert(RemediationPullRequestOutboxJob)
                            .values(
                                idempotency_id=uuid7(),
                                owner_id=owner_id,
                                remediation_id=remediation_id,
                            )
                            .on_conflict_do_nothing(
                                constraint="remediation_pr_outbox_owner_remediation_key"
                            )
                        )
                create_notification(
                    connection,
                    owner_id=owner_id,
                    event_type=(
                        NotificationEventType.REVIEW_FAILED
                        if terminal_status is ReviewStatus.FAILED
                        else NotificationEventType.REVIEW_COMPLETED
                    ),
                    dedupe_key=f"review:{review_id}:{terminal_status.value}",
                    review_id=review_id,
                )
