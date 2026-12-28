"""Starting a local review sends a fingerprint and a computer, never the files."""

from __future__ import annotations

import base64
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa

from db.rls import principal_transaction
from repository_intelligence import models
from reviews.models import Review

pytestmark = pytest.mark.integration

_DIGEST = "c" * 64


@pytest.fixture
def submit(local_project_factory, agent_factory, account_pair):
    owner, _ = account_pair
    project = local_project_factory(owner)
    agent = agent_factory(owner)

    def send(**changes):
        body = {
            "project_id": project["id"],
            "agent_ids": [agent["id"]],
            "device_id": str(uuid4()),
            "local_source_snapshot": {
                "source_id": project["_local_source_id"],
                "integrity_algorithm": "sha256-directory-manifest-v1",
                "digest": _DIGEST,
            },
            **changes,
        }
        return owner.request(
            "POST",
            "/api/v1/reviews",
            headers={"Idempotency-Key": str(uuid4())},
            json={key: value for key, value in body.items() if value is not None},
        )

    send.owner = owner
    send.project = project
    return send


def _reviews_of(engine, owner_id: UUID) -> int:
    with principal_transaction(engine, owner_id) as connection:
        return connection.execute(
            sa.select(sa.func.count())
            .select_from(Review)
            .where(Review.owner_id == owner_id)
        ).scalar_one()


def test_the_server_keeps_the_fingerprint_and_the_computer_only(
    submit, integration_engine
) -> None:
    device_id = uuid4()

    response = submit(device_id=str(device_id))

    assert response.status_code == 202, response.text
    assert response.json()["waiting_for_device"] is False
    review_id = UUID(response.json()["id"])
    with principal_transaction(integration_engine, submit.owner.user_id) as connection:
        row = (
            connection.execute(
                sa.select(Review.__table__).where(Review.id == review_id)
            )
            .mappings()
            .one()
        )
        stored = connection.execute(
            sa.select(sa.func.count())
            .select_from(models.local_source)
            .where(models.local_source.c.review_id == review_id)
        ).scalar_one()
    assert row["device_id"] == device_id
    assert row["source_revision"] == _DIGEST
    assert row["intelligence_snapshot_id"] is None
    assert stored == 0


def test_a_local_review_needs_the_computer_that_holds_the_folder(
    submit, integration_engine
) -> None:
    response = submit(device_id=None)

    assert response.status_code == 409, response.text
    assert response.json()["error"]["code"] == "resource_conflict"
    assert _reviews_of(integration_engine, submit.owner.user_id) == 0


def test_an_upload_from_an_old_app_is_rejected_without_echoing_it(
    submit, integration_engine
) -> None:
    content = base64.b64encode(b"SECRET-MARKER").decode()

    response = submit(
        local_source_upload={
            "digest": _DIGEST,
            "entries": [
                {"path": "a.ts", "directory": False, "content_base64": content}
            ],
        }
    )

    assert response.status_code == 422, response.text
    assert content not in response.text
    assert _reviews_of(integration_engine, submit.owner.user_id) == 0


def test_a_waiting_review_says_so_until_it_is_cancelled(
    submit, integration_engine
) -> None:
    owner = submit.owner
    review_id = submit().json()["id"]
    with principal_transaction(integration_engine, owner.user_id) as connection:
        connection.execute(
            sa.update(Review)
            .where(Review.id == UUID(review_id))
            .values(device_wait_since=sa.func.now())
        )

    single = owner.request("GET", f"/api/v1/reviews/{review_id}").json()
    listed = owner.request(
        "GET", f"/api/v1/reviews?project_id={submit.project['id']}"
    ).json()
    cancelled = owner.request("POST", f"/api/v1/reviews/{review_id}/cancel").json()

    assert single["status"] == "queued"
    assert single["waiting_for_device"] is True
    assert [item["waiting_for_device"] for item in listed["items"]] == [True]
    assert cancelled["status"] == "cancelled"
    assert cancelled["waiting_for_device"] is False
