"""Reviews of folders that stay on the user's computer.

Revision ID: 20261227_0059
Revises: 20261225_0058
Create Date: 2026-12-27
"""

from __future__ import annotations

from alembic import op

revision = "20261227_0059"
down_revision = "20261225_0058"
branch_labels = None
depends_on = None

# The final shape of langgraph-checkpoint-postgres 3.3.0's tables. They are
# created here, with the worker's grants, so the library's own setup never runs.
_PROGRESS_TABLES = ("checkpoints", "checkpoint_blobs", "checkpoint_writes")


def upgrade() -> None:
    op.execute(
        "ALTER TABLE public.reviews ADD COLUMN device_id uuid NULL, "
        "ADD COLUMN device_wait_since timestamptz NULL"
    )
    op.execute(
        "CREATE INDEX reviews_device_waiting_idx ON public.reviews (device_wait_since) "
        "WHERE device_wait_since IS NOT NULL"
    )
    op.execute(
        """
        CREATE TABLE private.checkpoints (
          thread_id text NOT NULL,
          checkpoint_ns text NOT NULL DEFAULT '',
          checkpoint_id text NOT NULL,
          parent_checkpoint_id text,
          type text,
          checkpoint jsonb NOT NULL,
          metadata jsonb NOT NULL DEFAULT '{}',
          PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
        );
        CREATE TABLE private.checkpoint_blobs (
          thread_id text NOT NULL,
          checkpoint_ns text NOT NULL DEFAULT '',
          channel text NOT NULL,
          version text NOT NULL,
          type text NOT NULL,
          blob bytea,
          PRIMARY KEY (thread_id, checkpoint_ns, channel, version)
        );
        CREATE TABLE private.checkpoint_writes (
          thread_id text NOT NULL,
          checkpoint_ns text NOT NULL DEFAULT '',
          checkpoint_id text NOT NULL,
          task_id text NOT NULL,
          idx integer NOT NULL,
          channel text NOT NULL,
          type text,
          blob bytea NOT NULL,
          task_path text NOT NULL DEFAULT '',
          PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
        );
        """
    )
    for table in _PROGRESS_TABLES:
        # Only the review workers touch saved progress; the API never does.
        op.execute(f"REVOKE ALL ON private.{table} FROM PUBLIC, trace_app")
        op.execute(
            f"GRANT SELECT, INSERT, UPDATE, DELETE ON private.{table} TO trace_internal"
        )


def downgrade() -> None:
    for table in _PROGRESS_TABLES:
        op.execute(f"DROP TABLE private.{table}")
    op.execute("DROP INDEX public.reviews_device_waiting_idx")
    op.execute(
        "ALTER TABLE public.reviews DROP COLUMN device_wait_since, DROP COLUMN device_id"
    )
