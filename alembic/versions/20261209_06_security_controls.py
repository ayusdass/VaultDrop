"""Add bounded rate windows, upload quotas, and abuse reports."""

from alembic import op
import sqlalchemy as sa

revision = "20261209_06"
down_revision = "20261209_05"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("upload_sessions", sa.Column(
        "last_activity", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now(),
    ))
    op.create_index("ix_upload_sessions_last_activity", "upload_sessions", ["last_activity"])
    op.create_table(
        "rate_windows",
        sa.Column("identity", sa.LargeBinary(32), primary_key=True),
        sa.Column("group", sa.String(32), primary_key=True),
        sa.Column("window", sa.BigInteger(), primary_key=True),
        sa.Column("requests", sa.Integer(), nullable=False),
    )
    op.create_index("ix_rate_windows_window", "rate_windows", ["window"])
    op.create_table(
        "upload_quotas",
        sa.Column("identity", sa.LargeBinary(32), primary_key=True),
        sa.Column("day", sa.Integer(), primary_key=True),
        sa.Column("uploads", sa.Integer(), nullable=False),
        sa.Column("bytes_reserved", sa.BigInteger(), nullable=False),
    )
    op.create_index("ix_upload_quotas_day", "upload_quotas", ["day"])
    op.create_table(
        "abuse_reports",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("file_id", sa.String(32), nullable=False),
        sa.Column("reporter", sa.LargeBinary(32), nullable=False),
        sa.Column("day", sa.Integer(), nullable=False),
        sa.Column("reason", sa.String(24), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_abuse_reports_duplicate", "abuse_reports", ["file_id", "reporter", "day"], unique=True)
    op.create_index("ix_abuse_reports_created_at", "abuse_reports", ["created_at"])


def downgrade() -> None:
    op.drop_table("abuse_reports")
    op.drop_table("upload_quotas")
    op.drop_table("rate_windows")
    op.drop_index("ix_upload_sessions_last_activity", table_name="upload_sessions")
    op.drop_column("upload_sessions", "last_activity")
