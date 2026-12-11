"""Support encrypted member layouts and fixed-duration bundle admissions."""

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB

revision = "20261211_07"
down_revision = "20261209_06"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("upload_sessions", sa.Column("bundle", JSONB(none_as_null=True), nullable=True))
    op.create_table(
        "bundle_claims",
        sa.Column("token_hash", sa.LargeBinary(32), primary_key=True),
        sa.Column("file_id", sa.String(32), sa.ForeignKey("shared_files.id", ondelete="CASCADE"), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_bundle_claims_file_id", "bundle_claims", ["file_id"])
    op.create_index("ix_bundle_claims_expires_at", "bundle_claims", ["expires_at"])


def downgrade() -> None:
    op.execute("LOCK TABLE upload_sessions, shared_files IN ACCESS EXCLUSIVE MODE")
    op.execute("""
        DO $$
        BEGIN
            IF EXISTS (SELECT 1 FROM upload_sessions WHERE bundle IS NOT NULL)
               OR EXISTS (SELECT 1 FROM shared_files WHERE envelope_version = 2) THEN
                RAISE EXCEPTION 'Cannot downgrade while bundles or bundle uploads exist';
            END IF;
        END
        $$;
    """)
    op.drop_table("bundle_claims")
    op.drop_column("upload_sessions", "bundle")
