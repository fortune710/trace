"""Enable edit-distance matching for search.

Revision ID: 20261225_0058
Revises: 20261126_0057
Create Date: 2026-12-25
"""

from __future__ import annotations

from alembic import op

revision = "20261225_0058"
down_revision = "20261126_0057"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("CREATE EXTENSION IF NOT EXISTS fuzzystrmatch")


def downgrade() -> None:
    op.execute("DROP EXTENSION IF EXISTS fuzzystrmatch")
