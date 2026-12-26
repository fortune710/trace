from __future__ import annotations

import time
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

import pytest
import sqlalchemy as sa

from agents.skill_models import AgentSkill
from auth.rate_limit import AUTH_RATE_LIMIT_POLICIES, RateLimitPolicy
from db.rls import principal_transaction
from findings.models import Finding
from projects.models import Project

pytestmark = pytest.mark.integration


def _search(account: Any, q: str, **parameters: Any) -> dict[str, Any]:
    response = account.request("GET", "/api/v1/search", params={"q": q, **parameters})
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"projects", "agents", "findings", "skills"}
    return body


def _update_finding(engine, account: Any, finding_id: UUID, **values: Any) -> None:
    with principal_transaction(engine, account.user_id) as connection:
        connection.execute(
            sa.update(Finding).where(Finding.id == finding_id).values(**values)
        )


def test_projects_rank_and_archived_ones_are_hidden(
    account_pair, local_project_factory, integration_engine
) -> None:
    owner, stranger = account_pair
    for name in ("payments", "payments-api", "legacy-payments", "paymnets", "billing"):
        local_project_factory(owner, name=name)
    archived = local_project_factory(owner, name="payments-old")
    with principal_transaction(integration_engine, owner.user_id) as connection:
        connection.execute(
            sa.update(Project)
            .where(Project.id == UUID(archived["id"]))
            .values(archived_at=datetime.now(UTC))
        )

    found = _search(owner, "Payments")["projects"]

    assert [(item["name"], item["match"]) for item in found] == [
        ("payments", "exact"),
        ("payments-api", "prefix"),
        ("legacy-payments", "substring"),
        ("paymnets", "typo"),
    ]
    assert len(_search(owner, "payments", limit=2)["projects"]) == 2
    assert _search(stranger, "payments")["projects"] == []
    # Wildcards are ordinary characters.
    assert _search(owner, "%%")["projects"] == []


def test_agents_match_by_name_and_category(account_pair, agent_factory) -> None:
    owner, stranger = account_pair
    agent_factory(owner, name="Sentinel Guard", category="security")

    assert _search(owner, "sentinle")["agents"][0]["match"] == "typo"
    assert _search(owner, "guard sentinel")["agents"][0]["name"] == "Sentinel Guard"
    by_category = _search(owner, "secur")["agents"]
    assert by_category[0]["review_category"] == "security"
    # A category is matched from its start only.
    assert _search(owner, "curity")["agents"] == []
    assert _search(stranger, "sentinel")["agents"] == []


def test_findings_collapse_repeats_and_hide_archived_projects(
    account_pair,
    local_project_factory,
    agent_factory,
    artifact_graph_factory,
    integration_engine,
) -> None:
    owner, stranger = account_pair
    project = local_project_factory(owner)
    agent = agent_factory(owner)
    project_id, agent_id = UUID(project["id"]), UUID(agent["id"])
    first, second = (
        artifact_graph_factory(owner, project_id, agent_id) for _ in range(2)
    )
    for graph, line in ((first, 10), (second, 44)):
        _update_finding(
            integration_engine,
            owner,
            graph["finding_id"],
            title="SQL injection in query builder",
            explanation="Input reaches the database unescaped. " + "x" * 300,
            source_location=f"src/db/session_store.py:{line}",
        )

    [found] = _search(owner, "injektion")["findings"]
    assert found["id"] == str(second["finding_id"])
    assert found["review_id"] == str(second["review_id"])
    assert found["project_id"] == project["id"]
    assert found["project_name"] == project["name"]
    assert found["match"] == "typo"
    # A word inside a path, one inside the explanation, and several together.
    assert _search(owner, "session_store")["findings"]
    assert _search(owner, "unescaped")["findings"][0]["match"] == "substring"
    assert _search(owner, "injection database")["findings"]
    assert _search(owner, "injection nowhere")["findings"] == []
    # Too long for levenshtein: it must not fail the search.
    assert _search(owner, "qqqqqqqq")["findings"] == []
    assert _search(stranger, "injection")["findings"] == []

    with principal_transaction(integration_engine, owner.user_id) as connection:
        connection.execute(
            sa.update(Project)
            .where(Project.id == project_id)
            .values(archived_at=datetime.now(UTC))
        )
    assert _search(owner, "injection")["findings"] == []


def test_two_findings_of_one_review_stay_apart(
    account_pair,
    local_project_factory,
    agent_factory,
    artifact_graph_factory,
    integration_engine,
) -> None:
    owner, _ = account_pair
    project = local_project_factory(owner)
    agent = agent_factory(owner)
    older, newer = (
        artifact_graph_factory(owner, UUID(project["id"]), UUID(agent["id"]))
        for _ in range(2)
    )
    for graph in (older, newer):
        _update_finding(
            integration_engine,
            owner,
            graph["finding_id"],
            title="Missing timeout",
            source_location="src/client.py:10",
        )
    with principal_transaction(integration_engine, owner.user_id) as connection:
        second_id = connection.execute(
            sa.insert(Finding)
            .values(
                owner_id=owner.user_id,
                review_id=newer["review_id"],
                agent_id=UUID(agent["id"]),
                category="security",
                severity="high",
                title="Missing timeout",
                explanation="The second call has none either.",
                source_location="src/client.py:90",
            )
            .returning(Finding.id)
        ).scalar_one()

    found = _search(owner, "missing timeout")["findings"]

    assert {item["id"] for item in found} == {
        str(newer["finding_id"]),
        str(second_id),
    }


def test_stored_names_are_matched_in_their_normalised_form(
    account_pair, local_project_factory
) -> None:
    owner, _ = account_pair
    local_project_factory(owner, name="ＡＢ tools")

    [found] = _search(owner, "ab")["projects"]

    assert (found["name"], found["match"]) == ("ＡＢ tools", "prefix")


def test_skills_are_grouped_across_the_users_agents(
    account_pair, agent_factory, integration_engine
) -> None:
    owner, stranger = account_pair
    agents = [agent_factory(owner, name=name) for name in ("Alpha", "Beta")]
    with principal_transaction(integration_engine, owner.user_id) as connection:
        for agent in agents:
            connection.execute(
                sa.insert(AgentSkill).values(
                    owner_id=owner.user_id,
                    agent_id=UUID(agent["id"]),
                    skill_id="vercel-labs/skills/find-skills",
                    slug="find-skills",
                    name="find-skills",
                    source="vercel-labs/skills",
                    source_type="github",
                    url="https://skills.sh/vercel-labs/skills/find-skills",
                    skill_md="# Find skills",
                )
            )

    [skill] = _search(owner, "find-skil")["skills"]

    assert skill["skill_id"] == "vercel-labs/skills/find-skills"
    assert sorted(item["name"] for item in skill["agents"]) == ["Alpha", "Beta"]
    assert _search(owner, "vercel-labs", types="skills")["projects"] == []
    assert _search(stranger, "find-skills")["skills"] == []


def _use_search_limit(monkeypatch, *, refill_period_seconds: int) -> None:
    """The real capacity of 100, refilled at a speed the test chooses."""

    name = "resource.search.user"
    monkeypatch.setitem(
        AUTH_RATE_LIMIT_POLICIES,
        name,
        RateLimitPolicy(
            name,
            capacity=100,
            refill_tokens=100,
            refill_period_seconds=refill_period_seconds,
        ),
    )


def test_request_101_is_rate_limited(account_pair, monkeypatch) -> None:
    owner, stranger = account_pair
    # No token comes back while the test runs, however slow the machine.
    _use_search_limit(monkeypatch, refill_period_seconds=10**8)
    statuses = [
        owner.request("GET", "/api/v1/search", params={"q": "trace"}).status_code
        for _ in range(100)
    ]
    assert statuses == [200] * 100

    limited = owner.request("GET", "/api/v1/search", params={"q": "trace"})

    assert limited.status_code == 429
    assert limited.json()["error"]["code"] == "rate_limited"
    assert int(limited.headers["Retry-After"]) >= 1
    # The limit is per user.
    assert _search(stranger, "trace")
    # At 100 tokens a second, a short wait is enough for the next one.
    _use_search_limit(monkeypatch, refill_period_seconds=1)
    time.sleep(0.05)
    assert _search(owner, "trace")
