"""Read VaultDrop settings and validate the production trust boundary."""

import os
import re
import secrets
from dataclasses import dataclass, field
from ipaddress import ip_network
from pathlib import Path
from urllib.parse import urlsplit

import certifi
from dotenv import load_dotenv
from sqlalchemy.engine import URL, make_url
from sqlalchemy.exc import ArgumentError

ROOT = Path(__file__).resolve().parents[1]
TURNSTILE_TEST_SITES = {
    "1x00000000000000000000AA", "2x00000000000000000000AB",
    "1x00000000000000000000BB", "2x00000000000000000000BB", "3x00000000000000000000FF",
}
TURNSTILE_TEST_SECRETS = {digit + "x0000000000000000000000000000000AA" for digit in ("1", "2", "3")}
DEVELOPMENT_RATE_KEY = secrets.token_bytes(32)


def load_database_url(variable: str = "DATABASE_URL") -> URL:
    load_dotenv(ROOT / ".env")
    value = os.environ.get(variable) or os.environ.get("DATABASE_URL", "")
    try:
        url = make_url(value)
    except (ArgumentError, ValueError):
        raise RuntimeError(f"Set {variable} to a valid PostgreSQL connection URL.") from None
    if url.drivername not in {"postgres", "postgresql", "postgresql+psycopg"}:
        raise RuntimeError("VaultDrop uses PostgreSQL with the psycopg driver.")
    if os.environ.get("APP_ENV") == "production":
        if variable != "DATABASE_URL" and not os.environ.get(variable):
            raise RuntimeError("Production migrations require a separate DATABASE_MIGRATION_URL.")
        root_cert = url.query.get("sslrootcert")
        if not url.host or url.query.get("sslmode") != "verify-full" or not root_cert:
            raise RuntimeError("Production PostgreSQL requires sslmode=verify-full and sslrootcert.")
        if root_cert == "system":
            # Psycopg's bundled libpq can miss the host's OpenSSL trust store.
            url = url.update_query_dict({"sslrootcert": certifi.where()})
    return url.set(drivername="postgresql+psycopg")


def positive_int(name: str, default: int, maximum: int = 2**53 - 1) -> int:
    try:
        value = int(os.environ.get(name, str(default)))
        if 1 <= value <= maximum:
            return value
    except ValueError:
        pass
    raise RuntimeError(f"{name} must be an integer between 1 and {maximum}.")


@dataclass(frozen=True, slots=True)
class Settings:
    database_url: URL
    storage_backend: str
    local_storage_dir: Path
    max_file_bytes: int
    production: bool = False
    app_origin: str = ""
    rate_key: bytes = field(default=DEVELOPMENT_RATE_KEY, repr=False)
    trusted_proxies: tuple = ()
    daily_upload_count: int = 12
    daily_upload_bytes: int = 1_000_000_000
    storage_cap_bytes: int = 8_000_000_000
    turnstile_site_key: str = ""
    turnstile_secret: str = field(default="", repr=False)
    geoip_country_db: Path | None = None
    cleanup_interval_seconds: int = 60
    admin_token_hash: bytes = field(default=b"", repr=False)
    r2_account_id: str = ""
    r2_bucket: str = ""
    r2_access_key_id: str = field(default="", repr=False)
    r2_secret_access_key: str = field(default="", repr=False)
    brevo_api_key: str = field(default="", repr=False)
    notify_email_from: str = ""

    @classmethod
    def from_env(cls) -> "Settings":
        load_dotenv(ROOT / ".env")
        environment = os.environ.get("APP_ENV", "development")
        if environment not in {"development", "production"}:
            raise RuntimeError("APP_ENV must be development or production.")
        production = environment == "production"
        storage_backend = os.environ.get("STORAGE_BACKEND", "local")
        if storage_backend not in {"local", "r2"} or (production and storage_backend != "r2"):
            raise RuntimeError("Configure local or R2 storage. Production requires R2.")

        local_dir = (ROOT / os.environ.get("LOCAL_STORAGE_DIR", "var/objects")).resolve()
        if local_dir.is_relative_to(ROOT / "frontend"):
            raise RuntimeError("LOCAL_STORAGE_DIR must be outside the frontend.")

        origin = os.environ.get("APP_ORIGIN", "").rstrip("/")
        parts = urlsplit(origin)
        if (origin or production) and (
            parts.scheme not in ({"https"} if production else {"https", "http"})
            or not parts.hostname or parts.username is not None or parts.password is not None
            or parts.path or parts.query or parts.fragment
        ):
            raise RuntimeError("APP_ORIGIN must be a web origin, with HTTPS in production.")

        raw_key = os.environ.get("SECURITY_HMAC_KEY", "")
        if raw_key and not re.fullmatch(r"[0-9a-fA-F]{64}", raw_key):
            raise RuntimeError("SECURITY_HMAC_KEY must contain 32 random bytes encoded in hex.")
        if production and not raw_key:
            raise RuntimeError("Production requires SECURITY_HMAC_KEY.")
        try:
            proxies = tuple(ip_network(item.strip()) for item in os.environ.get(
                "TRUSTED_PROXY_CIDRS", ""
            ).split(",") if item.strip())
        except ValueError:
            raise RuntimeError("TRUSTED_PROXY_CIDRS must contain valid CIDR ranges.") from None
        if any(network.prefixlen == 0 for network in proxies):
            raise RuntimeError("TRUSTED_PROXY_CIDRS cannot trust the entire internet.")

        site = os.environ.get("TURNSTILE_SITE_KEY", "")
        secret = os.environ.get("TURNSTILE_SECRET_KEY", "")
        if bool(site) != bool(secret) or (production and not site):
            raise RuntimeError("Configure both Turnstile keys. Production requires Turnstile.")
        if production and (site in TURNSTILE_TEST_SITES or secret in TURNSTILE_TEST_SECRETS):
            raise RuntimeError("Turnstile test credentials are development-only.")
        if site and not origin:
            raise RuntimeError("Configure APP_ORIGIN to use Turnstile.")

        brevo_key = os.environ.get("BREVO_API_KEY", "")
        email_from = os.environ.get("NOTIFY_EMAIL_FROM", "")
        if bool(brevo_key) != bool(email_from):
            raise RuntimeError("Set both BREVO_API_KEY and NOTIFY_EMAIL_FROM, or neither, for email notifications.")

        admin_hash = os.environ.get("ADMIN_TOKEN_SHA256", "")
        if admin_hash and not re.fullmatch(r"[0-9a-fA-F]{64}", admin_hash):
            raise RuntimeError("ADMIN_TOKEN_SHA256 must be the hex SHA-256 of the admin token.")

        geoip_path = os.environ.get("GEOIP_COUNTRY_DB")
        return cls(
            database_url=load_database_url(),
            storage_backend=storage_backend,
            local_storage_dir=local_dir,
            max_file_bytes=positive_int("MAX_FILE_BYTES", 500_000_000),
            production=production,
            app_origin=origin,
            rate_key=bytes.fromhex(raw_key) if raw_key else DEVELOPMENT_RATE_KEY,
            trusted_proxies=proxies,
            daily_upload_count=positive_int("DAILY_UPLOAD_COUNT", 12, 100_000),
            daily_upload_bytes=positive_int("DAILY_UPLOAD_BYTES", 1_000_000_000),
            storage_cap_bytes=positive_int("STORAGE_CAP_BYTES", 8_000_000_000),
            turnstile_site_key=site,
            turnstile_secret=secret,
            geoip_country_db=(ROOT / geoip_path).resolve() if geoip_path else None,
            cleanup_interval_seconds=positive_int("CLEANUP_INTERVAL_SECONDS", 60),
            admin_token_hash=bytes.fromhex(admin_hash),
            r2_account_id=os.environ.get("R2_ACCOUNT_ID", ""),
            r2_bucket=os.environ.get("R2_BUCKET", ""),
            r2_access_key_id=os.environ.get("R2_ACCESS_KEY_ID", ""),
            r2_secret_access_key=os.environ.get("R2_SECRET_ACCESS_KEY", ""),
            brevo_api_key=brevo_key,
            notify_email_from=email_from,
        )
