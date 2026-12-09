"""Create the metadata table for shared files."""

import sqlalchemy as sa
from alembic import op

revision = "20261209_01"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "shared_files",
        sa.Column("id", sa.String(length=32), primary_key=True),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.CheckConstraint("size_bytes >= 0", name="ck_shared_files_size_nonnegative"),
    )


def downgrade() -> None:
    op.drop_table("shared_files")
