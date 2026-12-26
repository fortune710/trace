"""Run the search queries for one user."""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

import sqlalchemy as sa

from agents.models import Agent
from agents.skill_models import AgentSkill
from db.rls import principal_transaction
from findings.models import Finding
from projects.models import Project
from reviews.models import Review
from search.ranking import MATCH_NAMES, NO_MATCH, SearchField, match_tier
from search.schemas import SearchResponse
from search.validation import SearchRequest

STATEMENT_TIMEOUT_MILLISECONDS = 2_000
# Trailing ":line", ":line:column" or ":start-end" on a source location.
_LINE_SUFFIX = r":[0-9]+([:-][0-9]+)*$"
_FINDING_RESULT = (
    "id",
    "review_id",
    "project_id",
    "project_name",
    "title",
    "severity",
    "status",
    "source_location",
)
# What a finding still needs once it has matched: the result, and how to order it.
_FINDING_COLUMNS = (*_FINDING_RESULT, "created_at", "tier")


@dataclass(slots=True)
class SearchTrace:
    """What one search did, kept even when it fails part way."""

    durations_ms: dict[str, float] = field(default_factory=dict)
    counts: dict[str, int] = field(default_factory=dict)
    failed_type: str | None = None


class SearchService:
    def __init__(self, engine: sa.Engine) -> None:
        self._engine = engine

    def search(
        self, *, owner_id: UUID, request: SearchRequest, trace: SearchTrace
    ) -> SearchResponse:
        queries: dict[str, Callable[..., list[dict[str, Any]]]] = {
            "projects": self._projects,
            "agents": self._agents,
            "findings": self._findings,
            "skills": self._skills,
        }
        results: dict[str, list[dict[str, Any]]] = {}
        with principal_transaction(self._engine, owner_id) as connection:
            connection.execute(
                sa.select(
                    sa.func.set_config(
                        "statement_timeout",
                        str(STATEMENT_TIMEOUT_MILLISECONDS),
                        True,
                    )
                )
            )
            for name in request.types:
                trace.failed_type = name
                started = time.perf_counter()
                try:
                    results[name] = queries[name](connection, owner_id, request)
                finally:
                    trace.durations_ms[name] = (time.perf_counter() - started) * 1000
                trace.counts[name] = len(results[name])
            trace.failed_type = None
        return SearchResponse.model_validate(results)

    def _projects(
        self, connection: sa.Connection, owner_id: UUID, request: SearchRequest
    ) -> list[dict[str, Any]]:
        matched = _tiered(
            sa.select(
                Project.id,
                Project.name,
                Project.created_at,
                _lowered(Project.name, "name_text"),
            ).where(Project.owner_id == owner_id, Project.archived_at.is_(None)),
            lambda row: (SearchField(row.name_text, typo=True),),
            request,
        )
        rows = connection.execute(_ranked(matched, request.limit)).mappings()
        return [
            {"id": row["id"], "name": row["name"], "match": MATCH_NAMES[row["tier"]]}
            for row in rows
        ]

    def _agents(
        self, connection: sa.Connection, owner_id: UUID, request: SearchRequest
    ) -> list[dict[str, Any]]:
        category = sa.cast(Agent.review_category, sa.Text)
        matched = _tiered(
            sa.select(
                Agent.id,
                Agent.name,
                category.label("review_category"),
                Agent.created_at,
                _lowered(Agent.name, "name_text"),
                _lowered(category, "category_text"),
            ).where(Agent.owner_id == owner_id),
            lambda row: (
                SearchField(row.name_text, typo=True),
                SearchField(row.category_text, substring=False),
            ),
            request,
        )
        rows = connection.execute(_ranked(matched, request.limit)).mappings()
        return [
            {
                "id": row["id"],
                "name": row["name"],
                "review_category": row["review_category"],
                "match": MATCH_NAMES[row["tier"]],
            }
            for row in rows
        ]

    def _findings(
        self, connection: sa.Connection, owner_id: UUID, request: SearchRequest
    ) -> list[dict[str, Any]]:
        rows_to_match = (
            sa.select(
                Finding.id,
                Finding.review_id,
                Review.project_id,
                Project.name.label("project_name"),
                Finding.title,
                sa.cast(Finding.severity, sa.Text).label("severity"),
                sa.cast(Finding.status, sa.Text).label("status"),
                Finding.source_location,
                Finding.created_at,
                _lowered(Finding.title, "title_text"),
                _lowered(Finding.source_location, "location_text"),
                _lowered(Finding.explanation, "explanation_text"),
            )
            .select_from(Finding)
            .join(
                Review,
                sa.and_(Review.owner_id == owner_id, Review.id == Finding.review_id),
            )
            .join(
                Project,
                sa.and_(Project.owner_id == owner_id, Project.id == Review.project_id),
            )
            .where(Finding.owner_id == owner_id, Project.archived_at.is_(None))
        )
        matched = _tiered(
            rows_to_match,
            lambda row: (
                SearchField(row.title_text, typo=True),
                SearchField(row.location_text),
                # Long text: a short word would match nearly all of it, and it
                # is never usefully equal to or started by the search.
                SearchField(row.explanation_text, prefix=False, min_word_chars=3),
            ),
            request,
        )
        # Each review stores its own copy of an issue: keep the copies from the
        # newest review only. One review can hold the same title at two lines of a
        # file, and those are two findings.
        issue = (
            matched.c.project_id,
            sa.func.lower(matched.c.title),
            sa.func.regexp_replace(
                sa.func.coalesce(matched.c.source_location, ""), _LINE_SUFFIX, ""
            ),
        )
        # The lowercased copies are dropped before sorting: the explanation alone
        # is large enough to push the sort to disk.
        copies = (
            sa.select(
                *(matched.c[name] for name in _FINDING_COLUMNS),
                sa.func.first_value(matched.c.review_id)
                .over(
                    partition_by=issue,
                    order_by=(matched.c.created_at.desc(), matched.c.id.desc()),
                )
                .label("newest_review_id"),
            )
            .where(matched.c.tier < NO_MATCH)
            .subquery()
        )
        newest = (
            sa.select(*(copies.c[name] for name in _FINDING_COLUMNS))
            .where(copies.c.review_id == copies.c.newest_review_id)
            .subquery()
        )
        rows = connection.execute(_ranked(newest, request.limit)).mappings()
        return [
            {
                **{name: row[name] for name in _FINDING_RESULT},
                "match": MATCH_NAMES[row["tier"]],
            }
            for row in rows
        ]

    def _skills(
        self, connection: sa.Connection, owner_id: UUID, request: SearchRequest
    ) -> list[dict[str, Any]]:
        matched = _tiered(
            sa.select(
                AgentSkill.skill_id,
                AgentSkill.name,
                AgentSkill.source,
                AgentSkill.created_at,
                Agent.id.label("agent_id"),
                Agent.name.label("agent_name"),
                _lowered(AgentSkill.name, "name_text"),
                _lowered(AgentSkill.source, "source_text"),
            )
            .select_from(AgentSkill)
            .join(
                Agent,
                sa.and_(Agent.owner_id == owner_id, Agent.id == AgentSkill.agent_id),
            )
            .where(AgentSkill.owner_id == owner_id),
            lambda row: (
                SearchField(row.name_text, typo=True),
                SearchField(row.source_text),
            ),
            request,
        )
        rows = connection.execute(
            sa.select(matched)
            .where(matched.c.tier < NO_MATCH)
            .order_by(matched.c.tier, matched.c.created_at.desc(), matched.c.agent_name)
        ).mappings()
        skills: dict[str, dict[str, Any]] = {}
        for row in rows:
            skill = skills.setdefault(
                row["skill_id"],
                {
                    "skill_id": row["skill_id"],
                    "name": row["name"],
                    "source": row["source"],
                    "agents": [],
                    "match": MATCH_NAMES[row["tier"]],
                },
            )
            skill["agents"].append({"id": row["agent_id"], "name": row["agent_name"]})
        return list(skills.values())[: request.limit]


def _lowered(column: Any, label: str) -> Any:
    """The column as the search compares it: NFKC, like the query, and lowercase.

    Text with no multi-byte character is already NFKC, so it skips the work.
    """

    value = sa.func.coalesce(column, "")
    folded = sa.case(
        (sa.func.octet_length(value) == sa.func.char_length(value), value),
        else_=sa.func.normalize(value, sa.literal_column("NFKC")),
    )
    return sa.func.lower(folded).label(label)


def _tiered(
    rows: Any,
    fields: Callable[[Any], tuple[SearchField, ...]],
    request: SearchRequest,
) -> Any:
    """Add each row's match tier.

    ``OFFSET 0`` stops PostgreSQL merging the subqueries, which would lowercase
    every column once per comparison and work out the tier again for the filter,
    the sort and the output.
    """

    lowered = rows.offset(0).subquery()
    tier = match_tier(fields(lowered.c), text=request.text, words=request.words)
    return sa.select(lowered, tier.label("tier")).offset(0).subquery()


def _ranked(matched: Any, limit: int) -> Any:
    """Best tier first, newest first within a tier."""

    return (
        sa.select(matched)
        .where(matched.c.tier < NO_MATCH)
        .order_by(matched.c.tier, matched.c.created_at.desc(), matched.c.id.desc())
        .limit(limit)
    )
