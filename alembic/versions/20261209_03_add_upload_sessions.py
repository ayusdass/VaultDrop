"""Track resumable uploads and the storage layout of published shares."""

from alembic import op
import sqlalchemy as sa

revision = "20261209_03"
down_revision = "20261209_02"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("shared_files", sa.Column("chunk_count", sa.Integer(), nullable=True))
    op.create_table(
        "upload_sessions",
        sa.Column("id", sa.String(length=32), primary_key=True),
        sa.Column("token_hash", sa.LargeBinary(length=32), nullable=False),
        sa.Column("file_size", sa.BigInteger(), nullable=False),
        sa.Column("received_parts", sa.Integer(), nullable=False),
        sa.Column("completed", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.CheckConstraint("file_size >= 0", name="ck_upload_sessions_size_nonnegative"),
        sa.CheckConstraint("received_parts >= 0", name="ck_upload_sessions_parts_nonnegative"),
    )


def downgrade() -> None:
    op.execute("LOCK TABLE shared_files, upload_sessions IN ACCESS EXCLUSIVE MODE")
    op.execute("""
        DO $$
        BEGIN
            IF EXISTS (SELECT 1 FROM upload_sessions) THEN
                RAISE EXCEPTION 'Cannot downgrade while resumable upload sessions exist';
            END IF;
        END
        $$;
    """)
    op.drop_table("upload_sessions")
    op.drop_column("shared_files", "chunk_count")
