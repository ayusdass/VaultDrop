"""Store the delivery mode separately from the encrypted recipient label."""

from alembic import op
import sqlalchemy as sa

revision = "20261209_05"
down_revision = "20261209_04"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for table in ("shared_files", "upload_sessions"):
        op.add_column(table, sa.Column("view_only", sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade() -> None:
    op.execute("LOCK TABLE shared_files, upload_sessions IN ACCESS EXCLUSIVE MODE")
    op.execute("""
        DO $$
        BEGIN
            IF EXISTS (SELECT 1 FROM shared_files WHERE view_only)
                OR EXISTS (SELECT 1 FROM upload_sessions WHERE view_only) THEN
                RAISE EXCEPTION 'Cannot downgrade while view-only shares or upload sessions exist';
            END IF;
        END
        $$;
    """)
    for table in ("shared_files", "upload_sessions"):
        op.drop_column(table, "view_only")
