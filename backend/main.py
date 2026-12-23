"""Serve VaultDrop pages and store opaque encrypted files."""

import logging
from html import escape
from time import time
from urllib.parse import urlsplit
from contextlib import asynccontextmanager, closing, nullcontext
from itertools import chain
from typing import AsyncIterator, Iterable

import maxminddb
from anyio import CancelScope, create_task_group, sleep
from fastapi import FastAPI, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from sqlalchemy import create_engine
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import sessionmaker
from starlette.concurrency import run_in_threadpool
from starlette.types import Receive, Scope, Send

from .admin import router as admin_router
from .bundles import router as bundles_router
from .cleanup import cleanup_loop
from .config import ROOT, Settings
from .controls import (
    LEASE_HEARTBEAT_SECONDS, admit_download, first_key, manage_router,
    published_share, release_lease, renew_lease,
)
from .envelope import BUNDLE_VERSION, METADATA_PART_BYTES, approximate_file_bytes, part_key
from .integrity import MANIFEST, MAP_CSP, IntegrityStaticFiles, page, verify_assets
from .reports import router as reports_router
from .security import UNCOUNTED, enforce_rate, rate_group, verify_database_role
from .transfers import router as transfers_router
from .storage.base import ObjectNotFound, ObjectStorage, ReadableObject, StorageError
from .storage.local import LocalStorage
from .storage.r2 import R2Storage
from .uploads import OCTET_STREAM, router as uploads_router

FRONTEND = ROOT / "frontend"
UNAVAILABLE_HTML = (FRONTEND / "unavailable.html").read_text(encoding="utf-8")
CHALLENGE_CSP = " ".join(f"'{MANIFEST[path]}'" for path in ("/static/challenge-bridge.js", "/static/theme.js"))
log = logging.getLogger(__name__)


class ObjectDownload(StreamingResponse):
    def __init__(
        self, storage: ObjectStorage, first: ReadableObject, remaining_keys: Iterable[str],
        size: int, sessions, file_id: str, lease_id: str, view_only: bool,
    ):
        self.storage = storage
        self.source: ReadableObject | None = first
        self.remaining_keys = remaining_keys
        self.sessions = sessions
        self.file_id = file_id
        self.lease_id = lease_id
        headers = {"Content-Length": str(size)}
        if not view_only:
            headers["Content-Disposition"] = 'attachment; filename="vaultdrop-encrypted.bin"'
        super().__init__(self.read_chunks(), media_type=OCTET_STREAM, headers=headers)

    async def close_source(self) -> None:
        if self.source is not None:
            with CancelScope(shield=True):
                await run_in_threadpool(self.source.close)
                self.source = None

    async def read_chunks(self) -> AsyncIterator[bytes]:
        for key in chain((None,), self.remaining_keys):
            if key is not None:
                with CancelScope(shield=True):
                    self.source = await run_in_threadpool(self.storage.open, key)
            while chunk := await run_in_threadpool(self.source.read, 1024 * 1024):
                yield chunk
            await self.close_source()

    async def keep_lease(self) -> None:
        while True:
            await sleep(LEASE_HEARTBEAT_SECONDS)
            await run_in_threadpool(renew_lease, self.sessions, self.file_id, self.lease_id)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            async with create_task_group() as transfers:
                transfers.start_soon(self.keep_lease)
                try:
                    await super().__call__(scope, receive, send)
                finally:
                    transfers.cancel_scope.cancel()
        finally:
            with CancelScope(shield=True):
                try:
                    await self.close_source()
                finally:
                    try:
                        await run_in_threadpool(release_lease, self.sessions, self.lease_id)
                    except SQLAlchemyError:
                        log.warning("VaultDrop could not release a download lease. It will expire.")


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = Settings.from_env()
    verify_assets()
    storage = (
        LocalStorage(settings.local_storage_dir)
        if settings.storage_backend == "local"
        else R2Storage(settings)
    )
    engine = create_engine(
        settings.database_url, pool_pre_ping=True, hide_parameters=True, isolation_level="READ COMMITTED",
    )
    app.state.settings = settings
    app.state.storage = storage
    app.state.sessions = sessionmaker(engine)
    try:
        if settings.production:
            logging.getLogger("uvicorn.access").disabled = True
            await run_in_threadpool(verify_database_role, engine)
            if not settings.trusted_proxies:
                log.warning(
                    "TRUSTED_PROXY_CIDRS is empty: every visitor behind the host's proxy shares one "
                    "upload quota and rate limit, and countries show as Unknown."
                )
        country_db = settings.geoip_country_db
        with maxminddb.open_database(str(country_db)) if country_db else nullcontext() as reader:
            app.state.country_reader = reader
            async with create_task_group() as tasks:
                tasks.start_soon(cleanup_loop, app.state.sessions, storage, settings.cleanup_interval_seconds)
                try:
                    yield
                finally:
                    tasks.cancel_scope.cancel()
    finally:
        engine.dispose()


app = FastAPI(
    title="VaultDrop",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)
app.include_router(uploads_router)
app.include_router(bundles_router)
app.include_router(manage_router)
app.include_router(reports_router)
app.include_router(admin_router)
app.include_router(transfers_router)
app.mount("/static", IntegrityStaticFiles(directory=FRONTEND / "static"), name="static")


def content_policy(request: Request) -> str:
    settings = request.app.state.settings
    if request.url.path == "/static/brand/favicon.svg":
        # Authorize only the adaptive favicon's embedded color-scheme rule.
        return (
            "default-src 'none'; frame-ancestors 'none'; "
            "style-src 'sha256-xfwpeR7WJkruMboKo6Jf9p3TJblfTUF7/zAbAwEnEF8='"
        )
    if request.url.path == "/challenge" and settings.turnstile_site_key:
        provider = "https://challenges.cloudflare.com"
        return (
            f"default-src 'none'; script-src {CHALLENGE_CSP} {provider}; "
            f"style-src 'self'; font-src 'self'; img-src 'self'; connect-src {provider}; frame-src {provider}; "
            "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
        )

    provider = request.app.state.storage.origin if settings.production else ""
    images = "'self' blob:" if getattr(request.state, "bundle_page", False) else "'self'"
    connection = "'self'" + (f" {provider}" if provider else "")
    return (
        f"default-src 'none'; script-src 'self' '{MAP_CSP}'; style-src 'self'; connect-src {connection}; "
        f"worker-src 'self'; font-src 'self'; img-src {images}; form-action 'self'; "
        "object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    )


@app.middleware("http")
async def security_headers(request: Request, call_next):
    settings = request.app.state.settings
    origin = request.headers.get("origin")
    group = rate_group(request.url.path)
    if settings.production and request.url.path != "/health" and (
        request.headers.get("host", "").casefold() != urlsplit(settings.app_origin).netloc.casefold()
    ):
        response = JSONResponse({"detail": "Invalid host."}, status_code=400)
    elif (origin and request.method not in {"GET", "HEAD", "OPTIONS"} and
          origin != (settings.app_origin or f"{request.url.scheme}://{request.url.netloc}")):
        response = JSONResponse({"detail": "Invalid request origin."}, status_code=403)
    else:
        minute = int(time()) // 60
        try:
            # Counting a hit costs a database write, which is more than these responses cost to serve.
            allowed = group in UNCOUNTED or await run_in_threadpool(enforce_rate, request, group, minute)
        except SQLAlchemyError:
            response = JSONResponse({"detail": "Service temporarily unavailable."}, status_code=503)
        else:
            if allowed:
                response = await call_next(request)
            else:
                response = JSONResponse(
                    {"detail": "Too many requests. Try again shortly."}, status_code=429,
                    headers={"Retry-After": str(max(1, (minute + 1) * 60 - int(time())))},
                )

    response.headers.update({
        "Content-Security-Policy": content_policy(request),
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
    })
    if group != "static" or response.status_code not in (200, 304):
        response.headers["Cache-Control"] = "no-store"
    if settings.production:
        response.headers["Strict-Transport-Security"] = "max-age=31536000"
    return response


@app.exception_handler(StorageError)
@app.exception_handler(SQLAlchemyError)
async def unavailable_service(_request: Request, _error: Exception):
    log.error("A VaultDrop dependency is unavailable.")
    return JSONResponse({"detail": "Service temporarily unavailable."}, status_code=503)


@app.get("/", include_in_schema=False)
def home(request: Request):
    challenge = ""
    if request.app.state.settings.turnstile_site_key:
        challenge = (
            '<div id="upload-challenge"><p id="captcha-status" class="status" role="status"></p>'
            '<button id="open-challenge" type="button" class="secondary" hidden>Open the check again</button></div>'
        )
    return page(
        "index.html", challenge=challenge, maxbytes=str(request.app.state.settings.max_file_bytes),
        origin=public_origin(request), email="on" if request.app.state.settings.brevo_api_key else "",
    )


def public_origin(request: Request) -> str:
    # Link previews need absolute URLs. Production always sets APP_ORIGIN.
    return escape(request.app.state.settings.app_origin or str(request.base_url).rstrip("/"), quote=True)


@app.get("/privacy", include_in_schema=False)
@app.get("/terms", include_in_schema=False)
@app.get("/abuse", include_in_schema=False)
def legal_page(request: Request):
    return page(f"{request.url.path.strip('/')}.html", origin=public_origin(request))


@app.get("/challenge", include_in_schema=False)
def challenge(request: Request):
    settings = request.app.state.settings
    if not settings.turnstile_site_key:
        return unavailable_page()
    response = page("challenge.html", sitekey=escape(settings.turnstile_site_key, quote=True))
    response.headers["Cross-Origin-Opener-Policy"] = "same-origin"
    return response


@app.get("/health")
def health():
    # Liveness endpoint. It checks the process and does not open a database connection.
    return {"status": "ok"}


@app.get("/api/config")
def public_config(request: Request):
    return {"max_file_bytes": request.app.state.settings.max_file_bytes}


@app.get("/unavailable", include_in_schema=False)
def unavailable_page():
    return HTMLResponse(UNAVAILABLE_HTML, status_code=404)


@app.get("/f/{file_id}", include_in_schema=False)
def share_page(file_id: str, request: Request):
    share = published_share(request, file_id)
    if share is None:
        return unavailable_page()
    request.state.bundle_page = share.envelope_version == BUNDLE_VERSION
    uses_left = "" if share.download_limit is None else str(share.download_limit - share.downloads_used)
    return page(
        "download.html", delivery="bundle" if request.state.bundle_page else "single",
        size=str(approximate_file_bytes(share.size_bytes, share.envelope_version)), uses=uses_left,
        unit="session" if request.state.bundle_page else "view" if share.view_only else "download",
        expires=share.expires_at.isoformat() if share.expires_at else "", origin=public_origin(request),
    )


@app.get("/admin", include_in_schema=False)
def admin_page():
    return page("admin.html")


@app.get("/manage/{file_id}", include_in_schema=False)
def manage_page(file_id: str):
    return page("manage.html")


@app.get("/api/files/{file_id}/metadata")
def encrypted_metadata(file_id: str, request: Request):
    share = published_share(request, file_id)
    if share is None or share.envelope_version == BUNDLE_VERSION:
        return unavailable_page()
    state = request.app.state
    if state.settings.production:
        key = first_key(share)
        byte_range = f"bytes=0-{METADATA_PART_BYTES - 1}" if share.chunk_count is None else None
        try:
            state.storage.require_object(key)
        except ObjectNotFound:
            return unavailable_page()
        return {"url": state.storage.presign(key, byte_range=byte_range), "range": byte_range}
    try:
        with closing(state.storage.open(first_key(share))) as source:
            body = source.read(METADATA_PART_BYTES)
    except ObjectNotFound:
        return unavailable_page()
    if len(body) != METADATA_PART_BYTES:
        return unavailable_page()
    return Response(body, media_type=OCTET_STREAM)


@app.get("/api/files/{file_id}/download")
def download(file_id: str, request: Request):
    return send_encrypted_file(file_id, request, view_only=False)


@app.get("/api/files/{file_id}/view")
def view(file_id: str, request: Request):
    return send_encrypted_file(file_id, request, view_only=True)


def send_encrypted_file(file_id: str, request: Request, *, view_only: bool):
    try:
        production = request.app.state.settings.production
        admission = admit_download(request, file_id, view_only=view_only, signed=production)
    except ObjectNotFound:
        return unavailable_page()
    if admission is None:
        return unavailable_page()

    share, source, lease_id = admission
    if production:
        return {"token": lease_id, "parts": 1 + (share.chunk_count or 0)}
    keys = (
        () if share.chunk_count is None
        else (part_key(file_id, index) for index in range(1, share.chunk_count + 1))
    )
    state = request.app.state
    return ObjectDownload(state.storage, source, keys, share.size_bytes, state.sessions, file_id, lease_id, view_only)
