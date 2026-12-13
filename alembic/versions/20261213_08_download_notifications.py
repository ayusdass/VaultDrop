"""Store opt-in download notification targets on upload sessions."""

from alembic import op
import sqlalchemy as sa

revision = "20261213_08"
down_revision = "20261211_07"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("upload_sessions", sa.Column("notify_email", sa.String(254), nullable=True))
    op.add_column("upload_sessions", sa.Column("notify_webhook", sa.String(2048), nullable=True))


def downgrade() -> None:
    op.drop_column("upload_sessions", "notify_webhook")
    op.drop_column("upload_sessions", "notify_email")
