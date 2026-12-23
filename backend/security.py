"""Request identity, transactional limits, and production role checks."""

from hashlib import sha256
from hmac import digest
from ipaddress import IPv6Address, ip_address, ip_network
from time import time

from fastapi import HTTPException, Request
from sqlalchemy import case, func, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from .envelope import BUNDLE_MANIFEST_BYTES, CHUNK_BYTES, GCM_TAG_BYTES, METADATA_PART_BYTES
from .models import RateWindow, SharedFile, UploadQuota, UploadSession

RATE_LIMITS = {
    "upload_start": 16, "upload_parts": 360, "delivery": 90, "transfer": 420,
    "manage": 60, "report": 6, "pages": 180, "other": 60,
}
UNCOUNTED = {"static", "health"}


def rate_group(path: str) -> str:
    if path.startswith("/static/"):
        return "static"
    if path == "/health":
        return "health"
    if path == "/api/uploads":
        return "upload_start"
    if path.startswith("/api/uploads/"):
        return "upload_parts"
    if path.startswith("/api/files/"):
        return "delivery"
    if path.startswith("/api/transfers/"):
        return "transfer"
    if path.startswith(("/api/manage/", "/api/admin/")):
        return "manage"
    if path == "/api/reports":
        return "report"
    if path in ("/", "/challenge", "/unavailable", "/api/config", "/privacy", "/terms", "/abuse", "/admin") or path.startswith(("/f/", "/manage/")):
        return "pages"
    return "other"


def client_address(request: Request):
    """Trust forwarded addresses only through explicitly configured peers."""
    try:
        peer = ip_address(request.client.host) if request.client else None
    except ValueError:
        return None
    proxies = request.app.state.settings.trusted_proxies
    if peer is None or not any(peer in proxy for proxy in proxies):
        return peer
    forwarded = request.headers.get("x-forwarded-for", "")
    if len(forwarded) > 512:
        return peer
    for value in reversed(forwarded.split(",")):
        try:
            candidate = ip_address(value.strip())
        except ValueError:
            return peer
        if not any(candidate in proxy for proxy in proxies):
            return candidate
    return peer


def client_key(request: Request, purpose: str, window: int | None = None) -> bytes:
    address = client_address(request)
    if isinstance(address, IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    # Limit an IPv6 /64 together so rotating privacy addresses cannot reset quotas.
    network = ip_network(f"{address}/64", strict=False) if isinstance(address, IPv6Address) else address
    return digest(request.app.state.settings.rate_key, f"{purpose}:{window}:{network}".encode(), sha256)


def enforce_rate(request: Request, group: str, minute: int) -> bool:
    key = client_key(request, "request-rate", minute)
    with request.app.state.sessions.begin() as db:
        action = insert(RateWindow).values(identity=key, group=group, window=minute, requests=1)
        action = action.on_conflict_do_update(
            index_elements=[RateWindow.identity, RateWindow.group, RateWindow.window],
            set_={"requests": RateWindow.requests + 1},
            where=RateWindow.requests < RATE_LIMITS[group],
        ).returning(RateWindow.requests)
        return db.scalar(action) is not None


def utc_day() -> int:
    return int(time() // 86_400)


def reserve_upload(db: Session, request: Request, required: int) -> None:
    settings = request.app.state.settings
    if required > settings.daily_upload_bytes:
        raise HTTPException(429, "This upload exceeds the daily upload quota.")
    if required > settings.storage_cap_bytes:
        raise HTTPException(507, "VaultDrop storage is at capacity.")

    day = utc_day()
    quota = insert(UploadQuota).values(
        identity=client_key(request, "upload-quota", day), day=day, uploads=1, bytes_reserved=required,
    )
    accepted = db.scalar(quota.on_conflict_do_update(
        index_elements=[UploadQuota.identity, UploadQuota.day],
        set_={"uploads": UploadQuota.uploads + 1, "bytes_reserved": UploadQuota.bytes_reserved + required},
        where=(
            (UploadQuota.uploads < settings.daily_upload_count)
            & (UploadQuota.bytes_reserved <= settings.daily_upload_bytes - required)
        ),
    ).returning(UploadQuota.uploads))
    if accepted is None:
        raise HTTPException(429, "The daily upload quota is used up.", headers={
            "Retry-After": str(86_400 - int(time()) % 86_400),
        })

    # Serialize allocations through one advisory lock. One database snapshot
    # counts a file as either reserved by its upload or published, never both.
    db.execute(select(func.pg_advisory_xact_lock(1_589_421_761)))
    pending_size = (
        UploadSession.file_size + METADATA_PART_BYTES + GCM_TAG_BYTES
        * func.greatest(1, func.div(UploadSession.file_size + CHUNK_BYTES - 1, CHUNK_BYTES))
    )
    pending_size = case(
        (UploadSession.bundle.is_not(None), UploadSession.file_size + BUNDLE_MANIFEST_BYTES),
        else_=pending_size,
    )
    pending = select(func.coalesce(func.sum(pending_size), 0)).where(
        UploadSession.completed.is_(False)
    ).scalar_subquery()
    stored = select(func.coalesce(func.sum(SharedFile.size_bytes), 0)).scalar_subquery()
    if db.scalar(select(pending + stored)) > settings.storage_cap_bytes - required:
        raise HTTPException(507, "VaultDrop storage is at capacity.")


def verify_database_role(engine) -> None:
    with engine.connect() as conn:
        can_administer = conn.scalar(text("""
            SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
                OR has_schema_privilege(current_schema(), 'CREATE')
                OR has_database_privilege(current_database(), 'CREATE')
                OR EXISTS (
                    SELECT 1 FROM pg_roles inherited
                    WHERE inherited.rolname IN (
                        'pg_read_all_data', 'pg_write_all_data', 'pg_read_server_files',
                        'pg_write_server_files', 'pg_execute_server_program', 'pg_signal_backend'
                    ) AND pg_has_role(inherited.oid, 'MEMBER')
                )
                OR EXISTS (
                    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
                      AND pg_has_role(c.relowner, 'MEMBER')
                )
            FROM pg_roles WHERE rolname = current_user
        """))
    if can_administer is not False:
        raise RuntimeError("Production DATABASE_URL must use a restricted runtime role, separate from the schema owner.")
