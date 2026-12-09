"""Mark old shares as plaintext and record the format used for new shares."""

from alembic import op
import sqlalchemy as sa

revision = "20261209_02"
down_revision = "20261209_01"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "shared_files",
        sa.Column("envelope_version", sa.SmallInteger(), server_default=sa.text("0"), nullable=False),
    )
    op.alter_column("shared_files", "envelope_version", server_default=None)


def downgrade() -> None:
    # The Phase 1 server understands only plaintext and cannot serve encrypted rows.
    op.execute("LOCK TABLE shared_files IN ACCESS EXCLUSIVE MODE")
    op.execute("""
        DO $$
        BEGIN
            IF EXISTS (SELECT 1 FROM shared_files WHERE envelope_version <> 0) THEN
                RAISE EXCEPTION 'Cannot downgrade while encrypted shares exist';
            END IF;
        END
        $$;
    """)
    op.drop_column("shared_files", "envelope_version")
