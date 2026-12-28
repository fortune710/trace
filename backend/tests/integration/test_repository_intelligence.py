"""Revision binding, stored local copies, and owner isolation."""

import base64
import os
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa

from auth.credentials import credential_cipher_from_settings
from db.rls import principal_transaction
from db.types import RepositorySource
from external_repositories.service import ReviewSourceFileError
from repository_intelligence import models
from repository_intelligence.local_source import LocalReviewSourceAccess
from repository_intelligence.service import (
    ensure_pending,
    persist_analysis,
    select_agent_surfaces,
)
from repository_intelligence.worker import IntelligenceWorker
from reviews.models import Review

pytestmark = pytest.mark.integration


def test_a_copy_uploaded_by_an_earlier_release_stays_readable_by_its_owner(
    account_pair,
    local_project_factory,
    agent_factory,
    review_factory,
    integration_engine,
    integration_settings,
) -> None:
    owner, other = account_pair
    project = local_project_factory(owner)
    agent = agent_factory(owner)
    review_id = UUID(review_factory(owner, project, [agent["id"]])["id"])
    content = b"export function POST() { return eval(input); }\n"
    revision = "a" * 64
    cipher = credential_cipher_from_settings(integration_settings)
    # Stored the way the server used to store an upload.
    encrypted = cipher.encrypt_json(
        {"files": {"route.ts": base64.b64encode(content).decode("ascii")}},
        credential_id=review_id,
        owner_id=owner.user_id,
        provider="local",
        credential_kind="review_snapshot",
    )
    with principal_transaction(integration_engine, owner.user_id) as connection:
        connection.execute(
            sa.insert(models.local_source).values(
                review_id=review_id,
                owner_id=owner.user_id,
                source_revision=revision,
                ciphertext=encrypted.ciphertext,
                nonce=encrypted.nonce,
                key_version=encrypted.key_version,
                encryption_provider=encrypted.encryption_provider,
                key_reference=encrypted.key_reference,
            )
        )

    reader = LocalReviewSourceAccess.open(
        engine=integration_engine,
        owner_id=owner.user_id,
        review_id=review_id,
        revision=revision,
        cipher=cipher,
    )
    assert reader.read_file(path="route.ts", log_context=None) == content.decode()
    with pytest.raises(ReviewSourceFileError, match="path_not_found"):
        reader.read_file(path="missing.ts", log_context=None)
    for owner_id, asked in ((owner.user_id, "0" * 64), (other.user_id, revision)):
        with pytest.raises(ValueError, match="local_source_snapshot_unavailable"):
            LocalReviewSourceAccess.open(
                engine=integration_engine,
                owner_id=owner_id,
                review_id=review_id,
                revision=asked,
                cipher=cipher,
            )
    with (
        pytest.raises(sa.exc.DBAPIError),
        principal_transaction(integration_engine, owner.user_id) as connection,
    ):
        connection.execute(
            sa.update(Review)
            .where(Review.id == review_id)
            .values(intelligence_snapshot_id=uuid4())
        )


def test_github_worker_analyzes_pinned_commit_without_a_model(
    account_pair,
    credential_factory,
    external_repository_factory,
    github_stub,
    integration_engine,
) -> None:
    owner, _ = account_pair
    credential = credential_factory(owner, access_token="intelligence-token")
    external_repository_factory(owner, credential["id"])
    github_stub.repositories_by_token["intelligence-token"] = [
        {
            "id": 771234,
            "owner": {"login": "example"},
            "name": "repo",
            "full_name": "example/repo",
            "private": True,
            "visibility": "private",
            "default_branch": "main",
            "html_url": "https://github.com/example/repo",
        }
    ]
    revision = "b" * 40
    github_stub.branches_by_repository["771234"] = [
        {
            "name": "main",
            "commit": {"sha": revision},
            "protected": False,
        }
    ]
    created = owner.request(
        "POST",
        "/api/v1/projects",
        json={
            "name": "intelligence-project",
            "source": "github",
            "repository_id": "771234",
            "branch_name": "main",
            "category": "business",
        },
    )
    assert created.status_code == 201, created.text

    class FakeReader:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def list_paths(self, **_kwargs):
            return ["app/api/route.ts"], False, 0

        def read_file(self, **_kwargs):
            return "export function POST() { eval(input); }"

    class FakeRepositoryService:
        calls = 0

        def open_review_github_source_access(self, **kwargs):
            assert kwargs["revision"] == revision
            self.calls += 1
            if self.calls == 1:
                raise RuntimeError("temporary source outage")
            return FakeReader()

    internal_url = sa.engine.make_url(os.environ["MIGRATION_DATABASE_URL"]).set(
        username="trace_internal",
        password=os.environ["TRACE_INTERNAL_PASSWORD"],
    )
    internal_engine = sa.create_engine(internal_url)
    try:
        worker = IntelligenceWorker(internal_engine, FakeRepositoryService())
        assert worker.run_once()
        with principal_transaction(integration_engine, owner.user_id) as connection:
            status = connection.execute(
                sa.select(models.snapshot.c.status).where(
                    models.snapshot.c.project_id == UUID(created.json()["id"])
                )
            ).scalar_one()
            assert status == "pending"
        assert worker.run_once()
    finally:
        internal_engine.dispose()
    with principal_transaction(integration_engine, owner.user_id) as connection:
        snapshot = (
            connection.execute(
                sa.select(models.snapshot).where(
                    models.snapshot.c.project_id == UUID(created.json()["id"])
                )
            )
            .mappings()
            .one()
        )
        assert snapshot["status"] == "ready"
        assert snapshot["source_revision"] == revision
        assert (
            connection.execute(
                sa.select(sa.func.count())
                .select_from(models.rule_hit)
                .where(models.rule_hit.c.snapshot_id == snapshot["id"])
            ).scalar_one()
            == 1
        )


class _CountingConnection:
    """Counts the statements persist_analysis sends, delegating everything else."""

    def __init__(self, connection) -> None:
        self._connection = connection
        self.inserts: list[str] = []

    def execute(self, statement, *args, **kwargs):
        table = getattr(statement, "table", None)
        if table is not None and statement.is_insert:
            self.inserts.append(table.name)
        return self._connection.execute(statement, *args, **kwargs)


def test_analysis_is_persisted_in_batches_with_its_relationships_intact(
    account_pair,
    local_project_factory,
    integration_engine,
):
    owner, _ = account_pair
    project = local_project_factory(owner)
    files = {
        f"src/module{index}.ts": (
            b'import { shared } from "./shared";\nexport const value = shared;\n'
        )
        for index in range(30)
    }
    files["src/shared.ts"] = b"export const shared = 1;\n"
    files["src/risky.py"] = b"def run(value):\n    return eval(value)\n"

    with principal_transaction(integration_engine, owner.user_id) as connection:
        snapshot_id = ensure_pending(
            connection,
            owner_id=owner.user_id,
            project_id=UUID(project["id"]),
            source_kind=RepositorySource.LOCAL,
            source_identifier="batched-local-source",
            revision="b" * 64,
            integrity_algorithm="sha256-directory-manifest-v1",
        )
        counting = _CountingConnection(connection)
        pack = persist_analysis(
            counting,  # type: ignore[arg-type]
            owner_id=owner.user_id,
            snapshot_id=snapshot_id,
            source_kind="local",
            source_identifier="batched-local-source",
            revision="b" * 64,
            files=files,
        )
        facts = (
            connection.execute(
                sa.select(models.fact).where(models.fact.c.snapshot_id == snapshot_id)
            )
            .mappings()
            .all()
        )
        edges = (
            connection.execute(
                sa.select(models.edge).where(models.edge.c.snapshot_id == snapshot_id)
            )
            .mappings()
            .all()
        )
        hits = (
            connection.execute(
                sa.select(models.rule_hit).where(
                    models.rule_hit.c.snapshot_id == snapshot_id
                )
            )
            .mappings()
            .all()
        )
        status = connection.execute(
            sa.select(models.snapshot.c.status).where(
                models.snapshot.c.id == snapshot_id
            )
        ).scalar_one()
        surfaces = select_agent_surfaces(
            connection,
            owner_id=owner.user_id,
            snapshot_id=snapshot_id,
            specialty="security",
            project_category="productivity",
        )

    # Many rows, but one statement per table rather than one per row.
    assert len(pack.facts) > 30 and len(pack.edges) == 30
    assert counting.inserts == [
        models.fact.name,
        models.edge.name,
        models.rule_hit.name,
    ]
    assert len(facts) == len(pack.facts)
    assert len(edges) == len(pack.edges)
    assert {hit["rule_id"] for hit in hits} == {"python.dynamic_execution"}
    assert status == "ready"
    assert any("src/risky.py" in surface for surface in surfaces)
    # Every edge still joins a fact of the importing file to one of the imported file.
    facts_by_id = {fact["id"]: fact for fact in facts}
    for edge in edges:
        assert facts_by_id[edge["from_fact_id"]]["path"] == edge["evidence_path"]
        assert facts_by_id[edge["to_fact_id"]]["path"] == "src/shared.ts"
        assert edge["relationship"] == "imports"
    assert len({edge["from_fact_id"] for edge in edges}) == 30
