"""Database metadata for ciphertext, uploads, and access controls."""

from datetime import datetime

from sqlalchemy import (
    BigInteger, Boolean, CheckConstraint, DateTime, ForeignKey, Index, Integer,
    LargeBinary, SmallInteger, String, false, func, text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    pass


class SharedFile(Base):
    __tablename__ = "shared_files"
    __table_args__ = (
        CheckConstraint("size_bytes >= 0", name="ck_shared_files_size_nonnegative"),
        CheckConstraint("download_limit BETWEEN 1 AND 100", name="ck_shared_files_download_limit"),
        CheckConstraint(
            "downloads_used >= 0 AND (download_limit IS NULL OR downloads_used <= download_limit)",
            name="ck_shared_files_downloads_used",
        ),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    view_only: Mapped[bool] = mapped_column(Boolean, server_default=false())
    chunk_count: Mapped[int | None] = mapped_column(Integer)
    envelope_version: Mapped[int] = mapped_column(SmallInteger, nullable=False)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    download_limit: Mapped[int | None] = mapped_column(SmallInteger)
    downloads_used: Mapped[int] = mapped_column(SmallInteger, server_default=text("0"))


class UploadSession(Base):
    __tablename__ = "upload_sessions"
    __table_args__ = (
        CheckConstraint("file_size >= 0", name="ck_upload_sessions_size_nonnegative"),
        CheckConstraint("received_parts >= 0", name="ck_upload_sessions_parts_nonnegative"),
        CheckConstraint("expiry_hours IN (1, 24, 168)", name="ck_upload_sessions_expiry_hours"),
        CheckConstraint("download_limit BETWEEN 1 AND 100", name="ck_upload_sessions_download_limit"),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    token_hash: Mapped[bytes] = mapped_column(LargeBinary(32))
    manage_token_hash: Mapped[bytes | None] = mapped_column(LargeBinary(32))
    file_size: Mapped[int] = mapped_column(BigInteger)
    # Ordered opaque member IDs and ciphertext lengths. NULL for single files.
    bundle: Mapped[list[dict] | None] = mapped_column(JSONB(none_as_null=True))
    received_parts: Mapped[int] = mapped_column(Integer)
    completed: Mapped[bool] = mapped_column(Boolean)
    view_only: Mapped[bool] = mapped_column(Boolean, server_default=false())
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_activity: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), index=True)
    expiry_hours: Mapped[int] = mapped_column(SmallInteger)
    download_limit: Mapped[int] = mapped_column(SmallInteger)
    # Opt-in download notifications. Deleted with the share by cleanup.
    notify_email: Mapped[str | None] = mapped_column(String(254))
    # No longer offered; only shares created before its removal have one.
    notify_webhook: Mapped[str | None] = mapped_column(String(2048))


class ShareManagement(Base):
    # Kept briefly after the file row is purged so the owner can see the last access.
    __tablename__ = "share_management"

    file_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    token_hash: Mapped[bytes] = mapped_column(LargeBinary(32))
    purged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)


class AccessEvent(Base):
    __tablename__ = "access_events"
    __table_args__ = (
        CheckConstraint("action IN ('viewed', 'downloaded')", name="ck_access_events_action"),
        Index("ix_access_events_file_time", "file_id", "occurred_at", "id"),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    file_id: Mapped[str] = mapped_column(ForeignKey("share_management.file_id", ondelete="CASCADE"))
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    country: Mapped[str | None] = mapped_column(String(2))
    browser: Mapped[str] = mapped_column(String(24))
    device: Mapped[str] = mapped_column(String(12))
    action: Mapped[str] = mapped_column(String(10))


class DownloadLease(Base):
    __tablename__ = "download_leases"

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    file_id: Mapped[str] = mapped_column(ForeignKey("shared_files.id", ondelete="CASCADE"), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class BundleClaim(Base):
    __tablename__ = "bundle_claims"

    token_hash: Mapped[bytes] = mapped_column(LargeBinary(32), primary_key=True)
    file_id: Mapped[str] = mapped_column(ForeignKey("shared_files.id", ondelete="CASCADE"), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)


class RateWindow(Base):
    __tablename__ = "rate_windows"

    identity: Mapped[bytes] = mapped_column(LargeBinary(32), primary_key=True)
    group: Mapped[str] = mapped_column(String(32), primary_key=True)
    window: Mapped[int] = mapped_column(BigInteger, primary_key=True, index=True)
    requests: Mapped[int] = mapped_column(Integer)


class UploadQuota(Base):
    __tablename__ = "upload_quotas"

    identity: Mapped[bytes] = mapped_column(LargeBinary(32), primary_key=True)
    day: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    uploads: Mapped[int] = mapped_column(Integer)
    bytes_reserved: Mapped[int] = mapped_column(BigInteger)


class AbuseReport(Base):
    __tablename__ = "abuse_reports"
    __table_args__ = (
        Index("ix_abuse_reports_duplicate", "file_id", "reporter", "day", unique=True),
    )

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    file_id: Mapped[str] = mapped_column(String(32))
    reporter: Mapped[bytes] = mapped_column(LargeBinary(32))
    day: Mapped[int] = mapped_column(Integer)
    reason: Mapped[str] = mapped_column(String(24))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), index=True)
