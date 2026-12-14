"""add entity proxy_mode / proxy_id

Lets a target opt into routing its checks through a configured proxy —
either the one marked default in checkers.proxies (a settings-managed
list, not a DB table) or a specific one by id. proxy_mode defaults to
'off' so every existing row keeps today's behavior (no proxy) unchanged.

Revision ID: a1c7f4e9b3d2
Revises: d3f8a1c92e57
Create Date: 2026-09-25

"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "a1c7f4e9b3d2"
down_revision: str | Sequence[str] | None = "d3f8a1c92e57"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SCHEMA = "uptime_monitor"


def upgrade() -> None:
    op.add_column(
        "entity",
        sa.Column(
            "proxy_mode",
            sa.Text(),
            nullable=False,
            server_default=sa.text("'off'"),
            comment=(
                "off / default / custom — whether and how this target's checks "
                "go through a proxy. 'default' uses the configured proxy marked "
                "is_default in checkers.proxies; 'custom' uses proxy_id."
            ),
        ),
        schema=SCHEMA,
    )
    op.add_column(
        "entity",
        sa.Column(
            "proxy_id",
            sa.Text(),
            nullable=True,
            comment=(
                "id of the configured proxy (checkers.proxies[].id in settings) "
                "to use when proxy_mode='custom'. Not a foreign key: proxies "
                "are settings-managed, not a DB table."
            ),
        ),
        schema=SCHEMA,
    )


def downgrade() -> None:
    op.drop_column("entity", "proxy_id", schema=SCHEMA)
    op.drop_column("entity", "proxy_mode", schema=SCHEMA)
