"""Add share limits, owner audit records, and active transfer leases."""

from alembic import op
import sqlalchemy as sa

revision = "20261209_04"
down_revision = "20261209_03"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("shared_files", sa.Column("expires_at", sa.DateTime(timezone=True)))
    op.add_column("shared_files", sa.Column("revoked_at", sa.DateTime(timezone=True)))
    op.add_column("shared_files", sa.Column("download_limit", sa.SmallInteger()))
    op.add_column("shared_files", sa.Column("downloads_used", sa.SmallInteger(), nullable=False, server_default=sa.text("0")))
    op.create_index("ix_shared_files_expires_at", "shared_files", ["expires_at"])
    op.create_check_constraint("ck_shared_files_download_limit", "shared_files", "download_limit BETWEEN 1 AND 100")
    op.create_check_constraint(
        "ck_shared_files_downloads_used", "shared_files",
        "downloads_used >= 0 AND (download_limit IS NULL OR downloads_used <= download_limit)",
    )
    op.add_column("upload_sessions", sa.Column("manage_token_hash", sa.LargeBinary(32)))
    op.add_column("upload_sessions", sa.Column("expiry_hours", sa.SmallInteger(), nullable=False, server_default=sa.text("24")))
    op.add_column("upload_sessions", sa.Column("download_limit", sa.SmallInteger(), nullable=False, server_default=sa.text("100")))
    op.alter_column("upload_sessions", "expiry_hours", server_default=None)
    op.alter_column("upload_sessions", "download_limit", server_default=None)
    op.create_check_constraint("ck_upload_sessions_expiry_hours", "upload_sessions", "expiry_hours IN (1, 24, 168)")
    op.create_check_constraint("ck_upload_sessions_download_limit", "upload_sessions", "download_limit BETWEEN 1 AND 100")

    op.create_table(
        "share_management",
        sa.Column("file_id", sa.String(32), primary_key=True),
        sa.Column("token_hash", sa.LargeBinary(32), nullable=False),
        sa.Column("purged_at", sa.DateTime(timezone=True)),
    )
    op.create_index("ix_share_management_purged_at", "share_management", ["purged_at"])
    op.create_table(
        "access_events",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("file_id", sa.String(32), sa.ForeignKey("share_management.file_id", ondelete="CASCADE"), nullable=False),
        sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("country", sa.String(2)),
        sa.Column("browser", sa.String(24), nullable=False),
        sa.Column("device", sa.String(12), nullable=False),
        sa.Column("action", sa.String(10), nullable=False),
        sa.CheckConstraint("action IN ('viewed', 'downloaded')", name="ck_access_events_action"),
    )
    op.create_index("ix_access_events_file_time", "access_events", ["file_id", "occurred_at", "id"])
    op.create_table(
        "download_leases",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("file_id", sa.String(32), sa.ForeignKey("shared_files.id", ondelete="CASCADE"), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_download_leases_file_id", "download_leases", ["file_id"])


def downgrade() -> None:
    op.execute("LOCK TABLE shared_files, upload_sessions, share_management IN ACCESS EXCLUSIVE MODE")
    op.execute("""
        DO $$
        BEGIN
            IF EXISTS (SELECT 1 FROM share_management)
                OR EXISTS (SELECT 1 FROM upload_sessions WHERE manage_token_hash IS NOT NULL) THEN
                RAISE EXCEPTION 'Cannot downgrade while controlled shares or upload sessions exist';
            END IF;
        END
        $$;
    """)
    op.drop_table("download_leases")
    op.drop_table("access_events")
    op.drop_table("share_management")
    op.drop_constraint("ck_upload_sessions_download_limit", "upload_sessions", type_="check")
    op.drop_constraint("ck_upload_sessions_expiry_hours", "upload_sessions", type_="check")
    for column in ("download_limit", "expiry_hours", "manage_token_hash"):
        op.drop_column("upload_sessions", column)
    op.drop_constraint("ck_shared_files_downloads_used", "shared_files", type_="check")
    op.drop_constraint("ck_shared_files_download_limit", "shared_files", type_="check")
    op.drop_index("ix_shared_files_expires_at", table_name="shared_files")
    for column in ("downloads_used", "download_limit", "revoked_at", "expires_at"):
        op.drop_column("shared_files", column)
