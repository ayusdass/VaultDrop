"""API tests run migrations against a disposable PostgreSQL schema."""

import os
import secrets
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from hashlib import sha256
from time import monotonic, sleep

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, inspect, select, text, update
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.schema import CreateSchema, DropSchema

from starlette.requests import Request

from backend import cleanup
from backend.cleanup import cleanup_all, cleanup_once
from backend.config import ROOT
from backend.controls import admit_download, release_lease, renew_lease
from backend.envelope import CHUNK_BYTES, ENVELOPE_VERSION, HEADER, MAGIC, METADATA_PART_BYTES, part_size
from backend.main import app
from backend.models import AccessEvent, DownloadLease, ShareManagement, SharedFile, UploadSession
from backend.storage.base import StorageError

BINARY_HEADERS = {"Content-Type": "application/octet-stream"}
UNKNOWN_ID = "0" * 32


@pytest.fixture
def client(monkeypatch, tmp_path, request):
    test_url = os.environ.get("VAULTDROP_TEST_DATABASE_URL")
    if not test_url:
        pytest.skip("Set VAULTDROP_TEST_DATABASE_URL to a disposable PostgreSQL database.")

    url = make_url(test_url).set(drivername="postgresql+psycopg")
    schema = "vaultdrop_test_" + secrets.token_hex(8)
    admin = create_engine(url)
    with admin.begin() as connection:
        connection.execute(CreateSchema(schema))

    try:
        scoped_url = url.update_query_dict({"options": f"-csearch_path={schema}"})
        monkeypatch.setenv("DATABASE_URL", scoped_url.render_as_string(hide_password=False))
        monkeypatch.setenv("APP_ENV", "development")
        for variable in ("APP_ORIGIN", "TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY", "TRUSTED_PROXY_CIDRS"):
            monkeypatch.setenv(variable, "")
        monkeypatch.setenv("STORAGE_BACKEND", "local")
        monkeypatch.setenv("LOCAL_STORAGE_DIR", str(tmp_path))
        monkeypatch.setenv("MAX_FILE_BYTES", str(CHUNK_BYTES + 32))
        monkeypatch.setenv("CLEANUP_INTERVAL_SECONDS", str(getattr(request, "param", 3600)))
        monkeypatch.setenv("GEOIP_COUNTRY_DB", "")
        command.upgrade(Config(str(ROOT / "alembic.ini")), "head")
        with TestClient(app, client=("8.8.8.8", 50000)) as browser:
            yield browser, tmp_path, scoped_url
    finally:
        with admin.begin() as connection:
            connection.execute(DropSchema(schema, cascade=True))
        admin.dispose()


def start(browser, file_size):
    response = browser.post("/api/uploads", json={"file_size": file_size})
    assert response.status_code == 201
    session = response.json()
    upload_id = session["upload_id"]
    token = session["upload_token"]
    assert len(bytes.fromhex(upload_id)) == 16
    assert len(token) == 43
    return upload_id, f"/api/uploads/{upload_id}", {"Authorization": f"Bearer {token}"}


def part(file_size, index):
    """Only the recipient can verify the tags. These are server-side framing fixtures."""
    header = HEADER.pack(MAGIC, file_size, b"prefix00") if index == 0 else b""
    return header + bytes([index & 0xff]) * (part_size(file_size, index) - len(header))


def send(browser, path, auth, index, body):
    return browser.put(f"{path}/parts/{index}", content=body, headers={**auth, **BINARY_HEADERS})


@pytest.mark.parametrize("file_size,total_parts", [(0, 2), (11, 2), (CHUNK_BYTES + 17, 3)])
def test_upload_receives_parts_and_downloads_the_same_envelope(client, file_size, total_parts):
    browser, objects, url = client
    file_id, path, auth = start(browser, file_size)
    assert browser.get(path, headers=auth).json() == {
        "upload_id": file_id, "received_parts": 0, "total_parts": total_parts, "completed": False,
    }
    assert browser.get(f"/f/{file_id}").status_code == 404
    assert browser.get(f"/api/files/{file_id}/download").status_code == 404

    parts = [part(file_size, index) for index in range(total_parts)]
    for index, content in enumerate(parts):
        assert send(browser, path, auth, index, content).status_code == 204
        assert (objects / f"{file_id}.{index}").read_bytes() == content

    result = browser.post(f"{path}/complete", headers=auth)
    assert result.status_code == 200
    assert result.json() == {"file_id": file_id, "share_path": f"/f/{file_id}"}
    assert browser.get(path, headers=auth).json()["completed"] is True
    assert browser.post(f"{path}/complete", headers=auth).json() == result.json()
    share_page = browser.get(f"/f/{file_id}").text
    assert "Decrypt file" in share_page and 'data-uses="1"' in share_page
    assert "<!--" not in share_page.split("<main", 1)[1]
    response = browser.get(f"/api/files/{file_id}/download")
    assert response.status_code == 200
    assert response.content == b"".join(parts)
    assert response.headers["content-type"] == "application/octet-stream"
    assert response.headers["content-length"] == str(sum(map(len, parts)))
    assert browser.get(f"/api/files/{file_id}/download").status_code == 404

    engine = create_engine(url)
    try:
        with engine.connect() as connection:
            columns = inspect(connection).get_columns("shared_files")
            assert {column["name"] for column in columns} == {
                "id", "size_bytes", "created_at", "envelope_version", "chunk_count",
                "downloads_used", "download_limit", "expires_at", "revoked_at", "view_only",
            }
            row = connection.execute(select(SharedFile.__table__)).one()
            assert row.envelope_version == ENVELOPE_VERSION
            assert row.chunk_count == total_parts - 1
            assert row.size_bytes == len(response.content)
            assert row.download_limit == 1
            assert row.created_at.tzinfo is not None
            token_hash = connection.execute(select(UploadSession.token_hash)).scalar_one()
            assert token_hash == sha256(auth["Authorization"].split()[-1].encode()).digest()
    finally:
        engine.dispose()


def test_resume_and_duplicate_parts_do_not_replace_acknowledged_ciphertext(client):
    browser, objects, _ = client
    file_id, path, auth = start(browser, 12)
    assert send(browser, path, auth, 0, part(12, 0)).status_code == 204

    # An incomplete request stores no object and leaves the cursor for the missing part.
    assert send(browser, path, auth, 1, iter([part(12, 1)[:-1]])).status_code == 400
    assert browser.get(path, headers=auth).json()["received_parts"] == 1
    assert not (objects / f"{file_id}.1").exists()
    assert browser.post(f"{path}/complete", headers=auth).status_code == 409

    ciphertext = part(12, 1)
    assert send(browser, path, auth, 1, ciphertext).status_code == 204
    assert browser.get(path, headers=auth).json()["received_parts"] == 2
    assert send(browser, path, auth, 1, b"x" * len(ciphertext)).status_code == 204
    assert (objects / f"{file_id}.1").read_bytes() == ciphertext


def test_concurrent_retries_only_advance_the_cursor_once(client):
    browser, _, _ = client
    _, path, auth = start(browser, 12)
    metadata = part(12, 0)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: send(browser, path, auth, 0, metadata), range(2)))
    assert [result.status_code for result in results] == [204, 204]
    assert browser.get(path, headers=auth).json()["received_parts"] == 1


def test_only_authenticated_requests_can_read_or_change_a_session(client):
    browser, _, _ = client
    _, path, auth = start(browser, 16)
    invalid = {"Authorization": "Bearer " + "A" * 43}
    for headers in ({}, invalid):
        assert browser.get(path, headers=headers).status_code == 404
        assert send(browser, path, headers, 0, part(16, 0)).status_code == 404
        assert browser.post(f"{path}/complete", headers=headers).status_code == 404
    assert browser.get(path, headers=auth).json()["received_parts"] == 0


def test_requests_validate_sizes_indexes_order_and_framing(client):
    browser, objects, _ = client
    assert browser.get("/api/config").json() == {"max_file_bytes": CHUNK_BYTES + 32}
    assert browser.post("/api/uploads", json={"file_size": CHUNK_BYTES + 33}).status_code == 413
    for size in (-1, True, "15"):
        assert browser.post("/api/uploads", json={"file_size": size}).status_code == 400
    assert browser.post("/api/uploads", content=b"plain").status_code == 415
    _, path, auth = start(browser, 15)
    assert send(browser, path, auth, 1, part(15, 1)).status_code == 409
    assert send(browser, path, auth, -1, b"").status_code == 400
    assert send(browser, path, auth, 2, b"").status_code == 400
    assert send(browser, path, auth, 0, part(16, 0)).status_code == 400
    assert send(browser, path, auth, 0, b"p" * METADATA_PART_BYTES).status_code == 400
    assert send(browser, path, auth, 0, iter([part(15, 0), b"x"])).status_code == 413
    assert list(objects.iterdir()) == []


def test_storage_failure_keeps_part_retryable(client, monkeypatch):
    browser, objects, _ = client
    file_id, path, auth = start(browser, 12)

    def fail_storage(_object_id, _source):
        raise StorageError("internal storage error")

    with monkeypatch.context() as patch:
        patch.setattr(app.state.storage, "put", fail_storage)
        result = send(browser, path, auth, 0, part(12, 0))
    assert result.status_code == 503
    assert result.json() == {"detail": "Service temporarily unavailable."}
    assert not (objects / f"{file_id}.0").exists()
    assert browser.get(path, headers=auth).json()["received_parts"] == 0
    assert send(browser, path, auth, 0, part(12, 0)).status_code == 204


@pytest.mark.parametrize("file_id", ["invalid", UNKNOWN_ID])
def test_unknown_links_are_unavailable(client, file_id):
    browser, _, _ = client
    page = browser.get(f"/f/{file_id}")
    assert page.status_code == 404
    assert "This link is no longer available" in page.text
    assert browser.get(f"/api/files/{file_id}/download").status_code == 404


def test_missing_first_object_returns_404(client):
    browser, objects, _ = client
    file_id, path, auth = start(browser, 0)
    for index in (0, 1):
        assert send(browser, path, auth, index, part(0, index)).status_code == 204
    assert browser.post(f"{path}/complete", headers=auth).status_code == 200
    (objects / f"{file_id}.0").unlink()
    assert browser.get(f"/api/files/{file_id}/download").status_code == 404


def test_headers_and_no_cross_origin_upload_permission(client):
    browser, _, _ = client
    home = browser.get("/")
    policy = home.headers["content-security-policy"]
    assert "frame-ancestors 'none'" in policy
    assert "worker-src 'self'" in policy and "font-src 'self'" in policy
    assert "'unsafe-eval'" not in policy
    assert home.headers["x-content-type-options"] == "nosniff"
    assert home.headers["referrer-policy"] == "no-referrer"
    assert home.headers["cache-control"] == "no-store"

    preflight = browser.options(
        "/api/uploads",
        headers={
            "Origin": "https://example.invalid",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert "access-control-allow-origin" not in preflight.headers


def test_production_startup_is_blocked(monkeypatch):
    monkeypatch.setenv("APP_ENV", "production")
    with pytest.raises(RuntimeError, match="Production requires R2"):
        with TestClient(app):
            pass


def test_migration_keeps_phase_2_encrypted_links_and_hides_phase_1_links(client):
    browser, objects, url = client
    migration = Config(str(ROOT / "alembic.ini"))
    command.downgrade(migration, "20261209_02")
    engine = create_engine(url)
    encrypted_id, plaintext_id = "1" * 32, "2" * 32
    encrypted = part(7, 0) + part(7, 1)
    try:
        with engine.begin() as connection:
            insert = text("INSERT INTO shared_files (id, size_bytes, envelope_version) VALUES (:id, :size, :version)")
            connection.execute(insert, {"id": encrypted_id, "size": len(encrypted), "version": 1})
            connection.execute(insert, {"id": plaintext_id, "size": 3, "version": 0})
        (objects / encrypted_id).write_bytes(encrypted)
        (objects / plaintext_id).write_bytes(b"old")
        command.upgrade(migration, "head")
        assert browser.get(f"/f/{encrypted_id}").status_code == 200
        assert browser.get(f"/api/files/{encrypted_id}/download").content == encrypted
        assert browser.get(f"/f/{plaintext_id}").status_code == 404
        assert browser.get(f"/api/files/{plaintext_id}/download").status_code == 404
        assert (objects / plaintext_id).read_bytes() == b"old"
    finally:
        engine.dispose()


def test_downgrade_preserves_open_upload_sessions(client):
    browser, objects, _ = client
    file_id, path, auth = start(browser, 7)
    assert send(browser, path, auth, 0, part(7, 0)).status_code == 204
    with pytest.raises(DBAPIError, match="Cannot downgrade while controlled shares or upload sessions exist"):
        command.downgrade(Config(str(ROOT / "alembic.ini")), "20261209_02")
    assert (objects / f"{file_id}.0").read_bytes() == part(7, 0)
    assert browser.get(path, headers=auth).json()["received_parts"] == 1


def publish(browser, *, download_limit=100, expiry_hours=24, view_only=False):
    response = browser.post("/api/uploads", json={
        "file_size": 3, "download_limit": download_limit, "expiry_hours": expiry_hours, "view_only": view_only,
    })
    assert response.status_code == 201
    upload = response.json()
    share_id = upload["upload_id"]
    token = upload["manage_token"]
    assert len(token) == 43 and token != upload["upload_token"]
    path = f"/api/uploads/{share_id}"
    auth = {"Authorization": "Bearer " + upload["upload_token"]}
    assert "manage_token" not in browser.get(path, headers=auth).json()
    for index in (0, 1):
        assert send(browser, path, auth, index, part(3, index)).status_code == 204
    for _ in range(2):
        result = browser.post(f"{path}/complete", headers=auth)
        assert result.status_code == 200
        assert "manage_token" not in result.json()
    return share_id, {"Authorization": "Bearer " + token}


def test_policy_values_and_expiry_measured_from_completion(client):
    browser, _, _ = client
    for options in (
        {"expiry_hours": 2}, {"expiry_hours": True}, {"download_limit": 0},
        {"download_limit": 101}, {"download_limit": 1.5}, {"download_limit": "1"},
        {"download_limit": True}, {"download_limit": None},
    ):
        assert browser.post("/api/uploads", json={"file_size": 3, **options}).status_code == 400

    for hours in (1, 24, 168):
        file_id, _ = publish(browser, expiry_hours=hours)
        with app.state.sessions() as db:
            share = db.get(SharedFile, file_id)
            assert share.download_limit == 100
            assert abs((share.expires_at - share.created_at).total_seconds() - hours * 3600) < 2


def test_last_download_is_atomic_and_metadata_previews_are_free(client):
    browser, _, _ = client
    file_id, owner = publish(browser, download_limit=1)
    path = f"/api/files/{file_id}"
    assert browser.get(f"/f/{file_id}").status_code == 200
    for _ in range(3):
        assert browser.get(f"{path}/metadata").content == part(3, 0)
    assert browser.get(f"/api/manage/{file_id}", headers=owner).json()["downloads_used"] == 0

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda _: browser.get(f"{path}/download"), range(8)))
    assert sorted(response.status_code for response in results) == [200] + [404] * 7
    assert next(response.content for response in results if response.status_code == 200) == part(3, 0) + part(3, 1)
    details = browser.get(f"/api/manage/{file_id}", headers=owner).json()
    assert details["available"] is False
    assert details["downloads_used"] == 1
    assert [event["action"] for event in details["events"] if event["action"] == "downloaded"] == ["downloaded"]


def test_owner_can_extend_and_raise_an_active_link_but_not_revive_an_ended_one(client):
    browser, _, _ = client
    file_id, owner = publish(browser, download_limit=2, expiry_hours=1)
    path = f"/api/manage/{file_id}"
    before = browser.get(path, headers=owner).json()
    assert browser.post(f"{path}/limits", json={"expiry_hours": 168}).status_code == 404
    for invalid in ({}, {"expiry_hours": 720}, {"download_limit": 0}, {"download_limit": 101}, {"revoked_at": None}):
        assert browser.post(f"{path}/limits", json=invalid, headers=owner).status_code in (400, 422)

    assert browser.get(f"/api/files/{file_id}/download").status_code == 200
    assert browser.post(f"{path}/limits", json={"download_limit": 1}, headers=owner).status_code == 400
    assert browser.post(f"{path}/limits", json={"expiry_hours": 168, "download_limit": 3}, headers=owner).status_code == 204
    after = browser.get(path, headers=owner).json()
    assert after["download_limit"] == 3 and after["downloads_used"] == 1
    assert after["expires_at"] > before["expires_at"]

    # Extending again and again stops 30 days after the link was created.
    with app.state.sessions.begin() as db:
        db.execute(update(SharedFile).where(SharedFile.id == file_id).values(
            created_at=func.clock_timestamp() - timedelta(days=29)))
    assert browser.post(f"{path}/limits", json={"expiry_hours": 168}, headers=owner).status_code == 204
    with app.state.sessions() as db:
        share = db.get(SharedFile, file_id)
        assert share.expires_at - share.created_at == timedelta(days=30)

    for _ in range(2):
        assert browser.get(f"/api/files/{file_id}/download").status_code == 200
    assert browser.post(f"{path}/limits", json={"download_limit": 50}, headers=owner).status_code == 409
    assert browser.get(f"/api/files/{file_id}/download").status_code == 404


def test_public_unavailable_pages_are_identical(client):
    browser, _, _ = client
    expired, _ = publish(browser)
    revoked, owner = publish(browser)
    exhausted, _ = publish(browser, download_limit=1)
    with app.state.sessions.begin() as db:
        db.execute(update(SharedFile).where(SharedFile.id == expired).values(
            expires_at=func.clock_timestamp() - timedelta(seconds=1)
        ))
    assert browser.post(f"/api/manage/{revoked}/revoke", headers=owner).status_code == 204
    assert browser.get(f"/api/files/{exhausted}/download").status_code == 200

    expected = browser.get(f"/f/{UNKNOWN_ID}")
    assert b"This link is no longer available" in expected.content
    for file_id in (expired, revoked, exhausted, UNKNOWN_ID, "invalid"):
        for path in (f"/f/{file_id}", f"/api/files/{file_id}/metadata", f"/api/files/{file_id}/download"):
            result = browser.get(path)
            assert result.status_code == 404
            assert result.content == expected.content
            assert result.headers["content-type"] == expected.headers["content-type"]
            assert result.headers["cache-control"] == "no-store"


def test_manage_auth_and_country_only_access_records(client, monkeypatch):
    browser, _, _ = client
    file_id, owner = publish(browser)
    path = f"/api/manage/{file_id}"
    for invalid in ({}, {"Authorization": "Bearer " + "A" * 43}):
        assert browser.get(path, headers=invalid).status_code == 404
        assert browser.post(f"{path}/revoke", headers=invalid).status_code == 404

    class CountryReader:
        def get(self, address):
            assert address == "8.8.8.8"
            return {"country": {"iso_code": "US"}, "city": {"names": {"en": "unsaved"}}}

    monkeypatch.setattr(app.state, "country_reader", CountryReader())
    headers = {
        "User-Agent": "Android Mobile Chrome/120 custom-identifying-marker",
        "CF-IPCountry": "IN",
        "X-Forwarded-For": "1.2.3.4",
    }
    assert browser.get(f"/f/{file_id}", headers=headers).status_code == 200
    assert browser.get(f"/api/files/{file_id}/metadata", headers=headers).status_code == 200
    assert browser.get(f"/api/files/{file_id}/download", headers=headers).status_code == 200
    response = browser.get(path, headers=owner)
    events = response.json()["events"]
    # Opening the page is not logged; only the admitted download is.
    assert [event["action"] for event in events] == ["downloaded"]
    for event in events:
        assert set(event) == {"timestamp", "country", "browser", "device", "action"}
        assert (event["country"], event["browser"], event["device"]) == ("US", "Chrome", "Mobile")
    assert "8.8.8.8" not in response.text and "custom-identifying-marker" not in response.text
    with app.state.sessions() as db:
        record = db.get(ShareManagement, file_id)
        assert record.token_hash == sha256(owner["Authorization"].split()[-1].encode()).digest()


def test_cleanup_waits_for_download_then_keeps_only_audit(client):
    browser, objects, _ = client
    file_id, owner = publish(browser, download_limit=1)
    sessions, storage = app.state.sessions, app.state.storage
    request = Request({"type": "http", "app": app, "headers": [], "client": ("127.0.0.1", 1)})
    share, source, lease_id = admit_download(request, file_id)
    try:
        assert share.downloads_used == 1
        with sessions() as db:
            initial_deadline = db.get(DownloadLease, lease_id).expires_at
        renew_lease(sessions, file_id, lease_id)
        with sessions() as db:
            assert db.get(DownloadLease, lease_id).expires_at > initial_deadline
        assert cleanup_once(sessions, storage) == 0
        assert (objects / f"{file_id}.1").exists()
        assert browser.get(f"/f/{file_id}").status_code == 404
    finally:
        source.close()
        release_lease(sessions, lease_id)

    assert cleanup_once(sessions, storage) == 1
    assert not list(objects.glob(f"{file_id}.*"))
    details = browser.get(f"/api/manage/{file_id}", headers=owner).json()
    assert [event["action"] for event in details["events"]] == ["downloaded"]
    with sessions.begin() as db:
        assert db.get(SharedFile, file_id) is None
        assert db.get(UploadSession, file_id) is None
        assert db.get(DownloadLease, lease_id) is None
        db.get(ShareManagement, file_id).purged_at = func.clock_timestamp() - timedelta(days=8)
    assert cleanup_once(sessions, storage) == 0
    assert browser.get(f"/api/manage/{file_id}", headers=owner).status_code == 404
    with sessions() as db:
        assert db.scalar(select(func.count()).select_from(AccessEvent)) == 0


def test_scheduled_cleanup_drains_backlog_in_batches(client, monkeypatch):
    browser, objects, _ = client
    expired = [publish(browser)[0] for _ in range(3)]
    active, _ = publish(browser)
    with app.state.sessions.begin() as db:
        db.execute(update(SharedFile).where(SharedFile.id.in_(expired)).values(
            expires_at=func.clock_timestamp() - timedelta(seconds=1)
        ))
    monkeypatch.setattr(cleanup, "CLEANUP_BATCH_SIZE", 1)
    assert cleanup_all(app.state.sessions, app.state.storage) == 3
    assert not any(list(objects.glob(f"{file_id}.*")) for file_id in expired)
    assert (objects / f"{active}.1").exists()


@pytest.mark.parametrize("client", [1], indirect=True)
def test_background_task_purges_revoked_and_expired_files(client):
    browser, objects, _ = client
    revoked, owner = publish(browser)
    expired, _ = publish(browser)
    active, _ = publish(browser)
    with app.state.sessions.begin() as db:
        db.execute(update(SharedFile).where(SharedFile.id == expired).values(
            expires_at=func.clock_timestamp() - timedelta(seconds=1)
        ))
    assert browser.post(f"/api/manage/{revoked}/revoke", headers=owner).status_code == 204
    deadline = monotonic() + 6
    while monotonic() < deadline:
        with app.state.sessions() as db:
            if db.get(SharedFile, expired) is None and db.get(SharedFile, revoked) is None:
                break
        sleep(0.1)
    else:
        pytest.fail("The background cleanup task did not purge the retired shares.")
    assert not list(objects.glob(f"{revoked}.*"))
    assert not list(objects.glob(f"{expired}.*"))
    assert (objects / f"{active}.1").exists()


def test_view_only_uses_the_view_endpoint_and_claims_one_slot(client):
    browser, _, _ = client
    file_id, owner = publish(browser, view_only=True, download_limit=1)
    path = f"/api/files/{file_id}"
    unavailable = browser.get(f"/f/{UNKNOWN_ID}").content

    assert browser.get(f"/f/{file_id}").status_code == 200
    assert browser.get(f"{path}/metadata").content == part(3, 0)
    denied = browser.get(f"{path}/download")
    assert denied.status_code == 404 and denied.content == unavailable
    details = browser.get(f"/api/manage/{file_id}", headers=owner).json()
    assert details["view_only"] is True and details["downloads_used"] == 0
    assert details["events"] == []

    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(lambda _: browser.get(f"{path}/view"), range(6)))
    assert sorted(response.status_code for response in results) == [200] + [404] * 5
    success = next(response for response in results if response.status_code == 200)
    assert success.content == part(3, 0) + part(3, 1)
    assert success.headers["content-type"] == "application/octet-stream"
    assert "content-disposition" not in success.headers

    assert browser.get(f"/f/{file_id}").content == unavailable
    details = browser.get(f"/api/manage/{file_id}", headers=owner).json()
    assert details["downloads_used"] == 1
    assert [event["action"] for event in details["events"]] == ["viewed"]


def test_normal_shares_do_not_use_view_endpoint_and_mode_accepts_no_plaintext_label(client):
    browser, _, _ = client
    file_id, owner = publish(browser)
    assert browser.get(f"/api/files/{file_id}/view").status_code == 404
    assert browser.get(f"/api/manage/{file_id}", headers=owner).json()["view_only"] is False
    assert browser.get(f"/api/files/{file_id}/download").status_code == 200
    for extra in ({"view_only": "true"}, {"view_only": True, "recipient_label": "Private Recipient"}):
        response = browser.post("/api/uploads", json={"file_size": 3, **extra})
        assert response.status_code == 400
        assert "Private Recipient" not in response.text


def test_view_only_size_limit_leaves_larger_normal_uploads_available(client, monkeypatch):
    from dataclasses import replace

    browser, _, _ = client
    size = 32 * 1024 * 1024 + 1
    monkeypatch.setattr(app.state, "settings", replace(app.state.settings, max_file_bytes=size))
    assert browser.post("/api/uploads", json={"file_size": size, "view_only": True}).status_code == 413
    assert browser.post("/api/uploads", json={"file_size": size, "view_only": False}).status_code == 201


def test_concurrent_uploads_cannot_exceed_daily_count_or_storage_cap(client, monkeypatch):
    from dataclasses import replace
    from ipaddress import ip_network

    from backend.envelope import envelope_size
    from backend.models import UploadQuota

    browser, _, _ = client
    size = 21
    capacity = envelope_size(size)
    monkeypatch.setattr(app.state, "settings", replace(
        app.state.settings, storage_cap_bytes=capacity, daily_upload_count=1,
        trusted_proxies=(ip_network("8.8.8.8/32"),),
    ))

    def submit(ip):
        return browser.post("/api/uploads", json={"file_size": size}, headers={"X-Forwarded-For": ip})

    with ThreadPoolExecutor(max_workers=4) as executor:
        results = list(executor.map(submit, ["1.1.1.1", "2.2.2.2", "3.3.3.3", "4.4.4.4"]))
    assert sorted(result.status_code for result in results) == [201, 507, 507, 507]
    accepted = next(index for index, result in enumerate(results) if result.status_code == 201)
    winner = ("1.1.1.1", "2.2.2.2", "3.3.3.3", "4.4.4.4")[accepted]
    repeated = submit(winner)
    assert repeated.status_code == 429
    assert int(repeated.headers["retry-after"]) > 0
    with app.state.sessions() as db:
        quotas = db.scalars(select(UploadQuota)).all()
        assert len(quotas) == 1 and quotas[0].bytes_reserved == capacity
        assert len(quotas[0].identity) == 32


def test_rate_limits_ignore_forged_addresses_and_apply_to_every_route_group(client, monkeypatch):
    from backend.security import RATE_LIMITS, rate_group

    browser, _, _ = client
    paths = {
        "/": "pages", "/api/uploads": "upload_start", "/api/uploads/id/parts/1": "upload_parts",
        "/api/files/id/metadata": "delivery", "/api/transfers/id/parts/1": "transfer",
        "/api/manage/id": "manage", "/api/reports": "report", "/missing": "other",
    }
    monkeypatch.setattr("backend.main.time", lambda: 6000)
    for path, group in paths.items():
        assert rate_group(path) == group
        monkeypatch.setitem(RATE_LIMITS, group, 1)
        assert browser.get(path).status_code != 429
        blocked = browser.get(path, headers={"X-Forwarded-For": "203.0.113.42", "CF-Connecting-IP": "203.0.113.43"})
        assert blocked.status_code == 429
        assert int(blocked.headers["retry-after"]) > 0


def test_health_and_static_files_answer_without_the_database(client, monkeypatch):
    browser, _, _ = client
    monkeypatch.setattr("backend.main.enforce_rate", lambda *_: pytest.fail("used the database"))
    assert browser.get("/health").json() == {"status": "ok"}
    assert browser.get("/static/styles.css").status_code == 200


def test_static_files_are_cached_by_version_and_pages_never_are(client):
    import re

    browser, _, _ = client
    home = browser.get("/")
    assert home.headers["cache-control"] == "no-store"
    script = re.search(r'type="module" src="([^"]+)"', home.text)[1]
    assert "?v=" in script and '<link rel="modulepreload" href="/static/crypto.mjs?v=' in home.text
    forever = browser.get(script)
    assert forever.headers["cache-control"] == "public, max-age=31536000, immutable"
    # An old or missing version is never kept, so a stale page can't pin the wrong file.
    for url in (script.split("?")[0], script.split("?")[0] + "?v=old"):
        plain = browser.get(url)
        assert plain.headers["cache-control"] == "no-cache"
        repeat = browser.get(url, headers={"If-None-Match": "W/" + plain.headers["etag"]})
        assert repeat.status_code == 304 and not repeat.content
    assert browser.get("/static/fonts/rethink-sans-variable-1.001.woff2").headers["cache-control"].endswith("immutable")
    assert browser.get("/static/missing.js").headers["cache-control"] == "no-store"


def test_report_accepts_only_known_fields_and_deduplicates_without_storing_ips(client):
    from backend.models import AbuseReport

    browser, _, _ = client
    file_id, _ = publish(browser)
    for _ in range(2):
        assert browser.post("/api/reports", json={"file_id": file_id, "reason": "malware"}).status_code == 202
    assert browser.post("/api/reports", json={"file_id": UNKNOWN_ID, "reason": "spam"}).status_code == 202
    assert browser.post("/api/reports", json={
        "file_id": file_id, "reason": "other", "key": "must not be persisted",
    }).status_code == 400
    assert browser.post("/api/reports", json={"file_id": file_id, "reason": "other"},
                        headers={"Origin": "https://example.org"}).status_code == 403
    with app.state.sessions() as db:
        report = db.scalars(select(AbuseReport)).one()
        assert report.file_id == file_id and report.reason == "malware"
        assert len(report.reporter) == 32


def test_admin_lists_reports_and_revokes_the_reported_share(client, monkeypatch):
    from dataclasses import replace

    browser, _, _ = client
    file_id, _ = publish(browser)
    quiet_id, _ = publish(browser)
    from backend.models import AbuseReport

    assert browser.post("/api/reports", json={"file_id": file_id, "reason": "spam"}).status_code == 202
    with app.state.sessions.begin() as db:  # A second reporter from another network.
        db.add(AbuseReport(id=secrets.token_hex(16), file_id=file_id, reporter=bytes(32), day=0, reason="malware"))
    reports, revoke = "/api/admin/reports", f"/api/admin/shares/{file_id}/revoke"
    token = secrets.token_urlsafe(32)
    auth = {"Authorization": f"Bearer {token}"}

    # Disabled until ADMIN_TOKEN_SHA256 is configured, and then only the token works.
    assert browser.get(reports, headers=auth).status_code == 404
    monkeypatch.setattr(app.state, "settings",
                        replace(app.state.settings, admin_token_hash=sha256(token.encode()).digest()))
    for headers in ({}, {"Authorization": "Bearer " + secrets.token_urlsafe(32)}):
        assert browser.get(reports, headers=headers).status_code == 404
        assert browser.post(revoke, headers=headers).status_code == 404
    assert browser.get(f"/f/{file_id}").status_code == 200

    listed = browser.get(reports, headers=auth).json()["shares"]
    assert [(s["file_id"], s["reports"], s["reasons"], s["state"]) for s in listed] == [
        (file_id, 2, ["malware", "spam"], "available"),
    ]
    assert browser.post(revoke, headers={**auth, "Origin": "https://example.org"}).status_code == 403
    assert browser.post(revoke, headers=auth).status_code == 204
    assert browser.post(revoke, headers=auth).status_code == 204
    assert browser.get(f"/f/{file_id}").status_code == 404
    assert browser.get(f"/f/{quiet_id}").status_code == 200
    assert browser.get(reports, headers=auth).json()["shares"][0]["state"] == "revoked"
    assert browser.post("/api/admin/shares/not-an-id/revoke", headers=auth).status_code == 404
    assert "Abuse reports" in browser.get("/admin").text


def test_production_issues_signed_parts_and_blocks_new_urls_after_revoke(client, monkeypatch):
    from dataclasses import replace
    from urllib.parse import urlsplit

    from backend.storage.r2 import R2Storage

    browser, _, _ = client
    file_id, owner = publish(browser, download_limit=1)
    settings = replace(
        app.state.settings, production=True, app_origin="https://testserver",
        r2_account_id="a" * 32, r2_bucket="private-test-bucket",
        r2_access_key_id="test-access-key", r2_secret_access_key="test-signing-key",
    )
    storage = R2Storage(settings)
    checked = []
    monkeypatch.setattr(storage, "require_object", checked.append)

    def never_proxy(_):
        pytest.fail("Production cannot proxy ciphertext.")

    monkeypatch.setattr(storage, "open", never_proxy)
    monkeypatch.setattr(app.state, "storage", storage)
    monkeypatch.setattr(app.state, "settings", settings)
    path = f"/api/files/{file_id}"
    config = browser.get("/api/config")
    assert "max-age=31536000" in config.headers["strict-transport-security"]
    assert storage.origin in config.headers["content-security-policy"]
    metadata = browser.get(f"{path}/metadata").json()
    assert urlsplit(metadata["url"]).netloc == urlsplit(storage.origin).netloc
    assert "X-Amz-Expires=60" in metadata["url"]
    assert metadata["range"] is None
    grant = browser.get(f"{path}/download").json()
    assert grant["parts"] == 2
    assert browser.get(f"{path}/download").status_code == 404
    transfer = f"/api/transfers/{file_id}"
    assert browser.get(f"{transfer}/parts/1").status_code == 404
    auth = {"Authorization": "Bearer " + grant["token"]}
    signed = browser.get(f"{transfer}/parts/1", headers=auth).json()["url"]
    assert urlsplit(signed).path.endswith(f"/{file_id}.1")
    assert "X-Amz-Expires=60" in signed
    assert browser.put(transfer, headers=auth).status_code == 204
    assert browser.get(f"{transfer}/parts/2", headers=auth).status_code == 404
    assert browser.post(f"/api/manage/{file_id}/revoke", headers=owner).status_code == 204
    assert browser.get(f"{transfer}/parts/0", headers=auth).status_code == 404
    assert browser.delete(transfer, headers=auth).status_code == 204
    assert checked == [f"{file_id}.0", f"{file_id}.0"]


def test_turnstile_requires_verified_action_and_hostname(client, monkeypatch):
    import json
    from dataclasses import replace
    from io import BytesIO
    from urllib.parse import parse_qs

    browser, _, _ = client
    monkeypatch.setattr(app.state, "settings", replace(
        app.state.settings, app_origin="http://testserver",
        turnstile_site_key="test-public-key", turnstile_secret="test-private-key",
    ))
    response = browser.get("/")
    assert 'id="open-challenge"' in response.text
    assert "challenges.cloudflare.com" not in response.headers["content-security-policy"]
    challenge_page = browser.get("/challenge")
    assert 'https://challenges.cloudflare.com' in challenge_page.headers["content-security-policy"]
    assert "frame-ancestors 'none'" in challenge_page.headers["content-security-policy"]
    assert challenge_page.headers["cross-origin-opener-policy"] == "same-origin"
    assert "<footer" not in challenge_page.text
    assert "test-private-key" not in challenge_page.text
    assert browser.post("/api/uploads", json={"file_size": 2}).status_code == 403

    class Provider:
        body = {"success": True, "hostname": "wrong.example", "action": "upload"}

        def open(self, request, timeout):
            params = parse_qs(request.data.decode())
            assert params == {"secret": ["test-private-key"], "response": ["challenge-response"]}
            return BytesIO(json.dumps(self.body).encode())

    provider = Provider()
    monkeypatch.setattr("backend.turnstile.build_opener", lambda *_: provider)
    upload = {"file_size": 2, "turnstile_token": "challenge-response"}
    assert browser.post("/api/uploads", json=upload).status_code == 403
    provider.body["hostname"] = "testserver"
    provider.body["action"] = "wrong"
    assert browser.post("/api/uploads", json=upload).status_code == 403
    provider.body["action"] = "upload"
    assert browser.post("/api/uploads", json=upload).status_code == 201


def test_secret_notes_reuse_the_one_download_share_flow(client):
    # Notes are ordinary one-download shares. Only the encrypted manifest marks them.
    browser, _, _ = client
    home = browser.get("/").text
    assert 'id="mode-note"' in home and '<textarea id="note-text" rows="7" maxlength="10000"' in home
    file_id, _ = publish(browser, download_limit=1)
    share = browser.get(f"/f/{file_id}").text
    assert 'id="copy-note"' in share and 'data-uses="1"' in share
    assert browser.get(f"/api/files/{file_id}/download").status_code == 200
    assert browser.get(f"/f/{file_id}").status_code == 404


def test_integrity_hashes_guard_html_and_script_reads(client, monkeypatch):
    from backend.integrity import MANIFEST, MAP_CSP, STATIC, versioned

    browser, _, _ = client
    home = browser.get("/")
    assert 'type="file" multiple' in home.text
    assert f'data-max-bytes="{CHUNK_BYTES + 32}"' in home.text
    for path in ("/static/bundle.mjs", "/static/bundle-download.mjs"):
        assert f'"{versioned(path)}":"{MANIFEST[path]}"' in home.text
        assert browser.get(path).status_code == 200
    expected = MANIFEST["/static/upload.js"]
    assert f'integrity="{expected}"' in home.text
    assert f"'{MAP_CSP}'" in home.headers["content-security-policy"]
    assert browser.get("/static/upload.js").status_code == 200
    original = type(STATIC).read_bytes

    def changing_bytes(path):
        return b"changed asset" if path.name == "upload.js" else original(path)

    monkeypatch.setattr(type(STATIC), "read_bytes", changing_bytes)
    assert browser.get("/static/upload.js").status_code == 503


def test_self_hosted_brand_assets_and_adaptive_favicon_policy(client):
    from xml.etree import ElementTree

    from backend.integrity import sri

    browser, _, _ = client
    home = browser.get("/")
    assert "img-src 'self'" in home.headers["content-security-policy"]
    assert "font-src 'self'" in home.headers["content-security-policy"]
    for name in ("vaultdrop-icon.svg", "favicon.svg", "favicon.png", "apple-touch-icon.png"):
        path = f"/static/brand/{name}"
        assert path in home.text
        asset = browser.get(path)
        assert asset.status_code == 200
        assert asset.headers["content-type"] == ("image/svg+xml" if name.endswith(".svg") else "image/png")

    favicon = browser.get("/static/brand/favicon.svg")
    style = ElementTree.fromstring(favicon.content).find("{http://www.w3.org/2000/svg}style")
    assert f"style-src '{sri(style.text.encode(), 'sha256')}'" in favicon.headers["content-security-policy"]
    assert "default-src 'none'" in favicon.headers["content-security-policy"]
    font = browser.get("/static/fonts/rethink-sans-variable-1.001.woff2")
    assert font.status_code == 200 and font.headers["content-type"] == "font/woff2"


def test_only_homepage_has_developer_links_and_opens_them_safely(client):
    import re
    from xml.etree import ElementTree

    browser, _, _ = client
    home = browser.get("/")
    assert home.headers["referrer-policy"] == "no-referrer"
    header, = re.findall(r"<header\b[^>]*>.*?</header>", home.text, re.S)
    navigation, = re.findall(r"<nav\b[^>]*>.*?</nav>", header, re.S)
    how_link, privacy_link, source_link = ElementTree.fromstring(navigation).findall(".//a")
    assert [(link.get("href"), link.text) for link in (how_link, privacy_link)] == [
        ("#how-it-works", "How it works"),
        ("#privacy", "What we see"),
    ]
    assert source_link.get("href") == "https://github.com/ayusdass/vaultdrop"
    assert source_link.get("aria-label") == "VaultDrop source code on GitHub"
    icon = source_link.find("svg")
    assert icon.get("aria-hidden") == "true"
    assert icon.find("path").get("fill") == "currentColor"

    footer, = re.findall(r"<footer\b[^>]*>.*?</footer>", home.text, re.S)
    markup = ElementTree.fromstring(footer)
    links = [link for link in markup.findall(".//a") if link.get("href").startswith("https:")]
    assert [(link.get("href"), link.get("aria-label")) for link in links] == [
        ("https://github.com/ayusdass", "Ayus's GitHub profile"),
        ("https://www.instagram.com/ayusdass", "Ayus's Instagram profile"),
        ("https://github.com/ayusdass/vaultdrop", "View source on GitHub"),
    ]
    assert [link.get("href") for link in markup.findall(".//a")][2:5] == ["/privacy", "/terms", "/abuse"]
    for link in [source_link, *links]:
        assert link.get("target") == "_blank"
        assert set(link.get("rel").split()) == {"noopener", "noreferrer"}
    assert links[-1].text == "View source on GitHub"
    assert len(markup.findall(".//svg")) == 2

    file_id, _ = publish(browser)
    bundle_id, *_ = publish_bundle(browser)
    for path, expected_status in (
        (f"/f/{file_id}", 200), (f"/f/{bundle_id}", 200),
        (f"/manage/{file_id}", 200), ("/unavailable", 404),
    ):
        page = browser.get(path)
        assert page.status_code == expected_status
        assert "<footer" not in page.text
        assert not re.search(r'<a\b[^>]*\bhref="(?:https?:)?//', page.text, re.I)
        assert page.headers["referrer-policy"] == "no-referrer"


def test_legal_pages_and_link_previews(client):
    import re

    browser, _, _ = client
    for path in ("/privacy", "/terms", "/abuse"):
        page = browser.get(path)
        assert page.status_code == 200 and "default-src 'none'" in page.headers["content-security-policy"]
        assert f'<meta property="og:url" content="http://testserver{path}">' in page.text
        footer, = re.findall(r"<footer\b[^>]*>.*?</footer>", page.text, re.S)
        assert all(href in footer for href in ('href="/privacy"', 'href="/terms"', 'href="/abuse"'))
    assert browser.get("/static/brand/og-image.png").headers["content-type"] == "image/png"

    file_id, _ = publish(browser)
    bundle_id, *_ = publish_bundle(browser)
    previews = set()
    for share_id in (file_id, bundle_id):
        page = browser.get(f"/f/{share_id}").text
        tags = re.findall(r'<meta (?:property="og:|name="(?:twitter|robots|description))[^>]*>', page)
        assert share_id not in "".join(tags)
        assert '<meta property="og:image" content="http://testserver/static/brand/og-image.png">' in tags
        assert '<meta name="robots" content="noindex">' in tags
        previews.add(tuple(tags))
    assert len(previews) == 1


def test_storage_reservation_is_released_when_abandoned_parts_are_deleted(client, monkeypatch):
    from dataclasses import replace

    from backend.envelope import envelope_size

    browser, objects, _ = client
    monkeypatch.setattr(app.state, "settings", replace(
        app.state.settings, storage_cap_bytes=envelope_size(13),
        daily_upload_bytes=envelope_size(13) + envelope_size(12),
    ))
    upload_id, path, auth = start(browser, 13)
    assert send(browser, path, auth, 0, part(13, 0)).status_code == 204
    assert browser.post("/api/uploads", json={"file_size": 12}).status_code == 507
    with app.state.sessions.begin() as db:
        db.execute(update(UploadSession).where(UploadSession.id == upload_id).values(
            last_activity=func.clock_timestamp() - timedelta(hours=25)
        ))
    cleanup_once(app.state.sessions, app.state.storage)
    assert not list(objects.glob(f"{upload_id}.*"))
    assert browser.get(path, headers=auth).status_code == 404
    assert browser.post("/api/uploads", json={"file_size": 12}).status_code == 201
    assert browser.post("/api/uploads", json={"file_size": 1}).status_code == 429


def publish_bundle(browser, *, limit=1, sizes=(3, 0)):
    from backend.envelope import BUNDLE_MANIFEST_BYTES

    response = browser.post("/api/uploads", json={
        "member_sizes": [size + 16 * max(1, (size + CHUNK_BYTES - 1) // CHUNK_BYTES) for size in sizes],
        "download_limit": limit,
    })
    assert response.status_code == 201
    session = response.json()
    file_id = session["upload_id"]
    members = session["member_ids"]
    assert len(set(members)) == len(sizes)
    assert all(len(bytes.fromhex(member)) == 16 for member in members)
    path = f"/api/uploads/{file_id}"
    auth = {"Authorization": "Bearer " + session["upload_token"]}
    bodies = [b"m" * BUNDLE_MANIFEST_BYTES]
    for pos, size in enumerate(sizes):
        for start_byte in range(0, max(1, size), CHUNK_BYTES):
            bodies.append(bytes([pos]) * (min(CHUNK_BYTES, size - start_byte) + 16))
    assert session["total_parts"] == len(bodies)
    assert send(browser, path, auth, 1, bodies[1]).status_code == 409
    assert send(browser, path, auth, 0, b"short").status_code == 400
    for index, body in enumerate(bodies):
        assert send(browser, path, auth, index, body).status_code == 204
        assert send(browser, path, auth, index, b"x" * len(body)).status_code == 204
        state = browser.get(path, headers=auth).json()
        assert state["received_parts"] == index + 1 and state["total_parts"] == len(bodies)
    assert browser.post(path + "/complete", headers=auth).status_code == 200
    return file_id, members, {"Authorization": "Bearer " + session["manage_token"]}, bodies


def test_bundle_last_claim_is_atomic_and_scoped_even_after_exhaustion(client):
    from backend.models import BundleClaim

    browser, objects, _ = client
    file_id, members, owner, bodies = publish_bundle(browser, sizes=(CHUNK_BYTES + 1, 4))
    other, _, _, _ = publish_bundle(browser)
    path = f"/api/files/{file_id}"
    page = browser.get(f"/f/{file_id}")
    assert 'data-delivery="bundle"' in page.text
    assert "img-src 'self' blob:;" in page.headers["content-security-policy"]
    assert "blob:" not in browser.get("/").headers["content-security-policy"]
    for section in ("metadata", "download", "view"):
        assert browser.get(f"{path}/{section}").status_code == 404
    assert browser.get(f"/api/manage/{file_id}", headers=owner).json()["events"] == []
    with ThreadPoolExecutor(max_workers=8) as pool:
        responses = list(pool.map(lambda _: browser.post(path + "/claim"), range(8)))
    assert sorted(r.status_code for r in responses) == [200] + [404] * 7
    success = next(r for r in responses if r.status_code == 200)
    assert success.content == bodies[0]
    token = success.headers["X-Bundle-Claim"]
    assert int(success.headers["X-Claim-Seconds"]) == 900
    auth = {"Authorization": "Bearer " + token}
    assert browser.get(f"/f/{file_id}").status_code == 404
    assert browser.get(f"/api/transfers/{other}/manifest", headers=auth).status_code == 404
    assert cleanup_once(app.state.sessions, app.state.storage) == 0
    endpoint = f"/api/transfers/{file_id}"
    assert browser.get(endpoint + "/manifest", headers=auth).content == bodies[0]
    for member, index, body in [(1, 0, bodies[3]), (0, 1, bodies[2]), (0, 0, bodies[1]), (1, 0, bodies[3])]:
        result = browser.get(f"{endpoint}/members/{members[member]}/{index}", headers=auth)
        assert result.content == body and result.headers["content-type"] == "application/octet-stream"
    for headers in ({}, owner, {"Authorization": "Bearer " + "x" * 43}):
        assert browser.get(f"{endpoint}/members/{members[0]}/0", headers=headers).status_code == 404
    for suffix in (f"{members[0]}/-1", f"{members[1]}/1", f"{UNKNOWN_ID}/0"):
        assert browser.get(f"{endpoint}/members/{suffix}", headers=auth).status_code == 404
    details = browser.get(f"/api/manage/{file_id}", headers=owner).json()
    assert details["bundle"] and details["active_claim"] and not details["available"]
    assert details["downloads_used"] == 1 and [e["action"] for e in details["events"]] == ["viewed"]
    with app.state.sessions.begin() as db:
        claim = db.scalars(select(BundleClaim)).one()
        assert claim.token_hash == sha256(token.encode()).digest()
        claim.expires_at = func.clock_timestamp() - timedelta(seconds=1)
    assert browser.get(f"{endpoint}/members/{members[0]}/0", headers=auth).status_code == 404
    assert cleanup_once(app.state.sessions, app.state.storage) == 1
    assert not list(objects.glob(f"{file_id}.*"))


def test_bundle_expiry_revoke_and_missing_manifest(client):
    browser, objects, _ = client
    for mode in ("expired", "revoked", "missing"):
        file_id, members, owner, _ = publish_bundle(browser, limit=2)
        path = f"/api/files/{file_id}/claim"
        if mode == "missing":
            (objects / f"{file_id}.0").unlink()
            assert browser.post(path).status_code == 404
            assert browser.get(f"/api/manage/{file_id}", headers=owner).json()["downloads_used"] == 0
            continue
        grant = browser.post(path)
        auth = {"Authorization": "Bearer " + grant.headers["X-Bundle-Claim"]}
        if mode == "expired":
            with app.state.sessions.begin() as db:
                db.get(SharedFile, file_id).expires_at = func.clock_timestamp() - timedelta(seconds=1)
        else:
            assert browser.post(f"/api/manage/{file_id}/revoke", headers=owner).status_code == 204
        assert browser.post(path).status_code == 404
        assert browser.get(f"/api/transfers/{file_id}/members/{members[0]}/0", headers=auth).status_code == 404
        assert cleanup_once(app.state.sessions, app.state.storage) == 1


def test_bundle_validation_capacity_and_single_file_isolation(client, monkeypatch):
    from dataclasses import replace
    from backend.envelope import BUNDLE_MANIFEST_BYTES

    browser, _, _ = client
    for data in (
        {"member_sizes": []}, {"member_sizes": [17]}, {"member_sizes": [16] * 21},
        {"member_sizes": [16, 15]}, {"member_sizes": [17, True]}, {"member_sizes": [16, CHUNK_BYTES + 17]},
        {"member_sizes": [16, 17], "file_size": 1}, {"member_sizes": [16, 16], "view_only": True},
        {"member_sizes": [16, 16], "filename": "private"},
    ):
        assert browser.post("/api/uploads", json=data).status_code == 400
    assert browser.post("/api/uploads", json={"member_sizes": [CHUNK_BYTES + 16, 49]}).status_code == 413
    single, _ = publish(browser)
    assert browser.post(f"/api/files/{single}/claim").status_code == 404
    with app.state.sessions() as db:
        stored = db.get(SharedFile, single).size_bytes
    monkeypatch.setattr(app.state, "settings", replace(
        app.state.settings, storage_cap_bytes=stored + BUNDLE_MANIFEST_BYTES + 320,
    ))
    assert browser.post("/api/uploads", json={"member_sizes": [16] * 20}).status_code == 201
    assert browser.post("/api/uploads", json={"member_sizes": [16, 16]}).status_code == 507


def test_bundle_production_signs_only_requested_parts(client, monkeypatch):
    from dataclasses import replace
    from backend.storage.r2 import R2Storage

    browser, _, _ = client
    file_id, members, owner, _ = publish_bundle(browser)
    settings = replace(app.state.settings, production=True, app_origin="https://testserver",
                       r2_account_id="a" * 32, r2_bucket="private-test-bucket",
                       r2_access_key_id="fixture-access", r2_secret_access_key="fixture-signing")
    storage = R2Storage(settings)
    monkeypatch.setattr(storage, "require_object", lambda key: None)
    monkeypatch.setattr(storage, "open", lambda _: pytest.fail("Production must never proxy bundle data."))
    monkeypatch.setattr(app.state, "settings", settings)
    monkeypatch.setattr(app.state, "storage", storage)
    grant = browser.post(f"/api/files/{file_id}/claim")
    assert f"/{file_id}.0?" in grant.json()["url"]
    auth = {"Authorization": "Bearer " + grant.headers["X-Bundle-Claim"]}
    path = f"/api/transfers/{file_id}/members/{members[1]}/0"
    url = browser.get(path, headers=auth).json()["url"]
    assert f"/{file_id}.2?" in url and "X-Amz-Expires=60" in url
    assert browser.get(f"/api/transfers/{file_id}/parts/0", headers=auth).status_code == 404
    assert browser.post(f"/api/manage/{file_id}/revoke", headers=owner).status_code == 204
    assert browser.get(path, headers=auth).status_code == 404


def test_download_notifies_only_opted_in_shares_after_commit(client, monkeypatch):
    from backend import notifications

    browser, _, _ = client
    sent = []
    monkeypatch.setattr(notifications.EXECUTOR, "submit", lambda _fn, *args: sent.append(args))

    # The webhook option was removed.
    assert browser.post("/api/uploads", json={"file_size": 1, "notify_webhook": "https://hooks.example.com/"}).status_code == 400
    # Email stays off until Brevo is configured.
    assert browser.post("/api/uploads", json={"file_size": 1, "notify_email": "me@example.com"}).status_code == 400
    assert 'data-email=""' in browser.get("/").text

    def share(**options):
        response = browser.post("/api/uploads", json={"file_size": 11, "download_limit": 2, **options})
        session = response.json()
        path, auth = f"/api/uploads/{session['upload_id']}", {"Authorization": f"Bearer {session['upload_token']}"}
        for index in range(2):
            assert send(browser, path, auth, index, part(11, index)).status_code == 204
        assert browser.post(f"{path}/complete", headers=auth).status_code == 200
        return session["upload_id"]

    quiet = share()
    assert browser.get(f"/api/files/{quiet}/download").status_code == 200
    assert sent == []

    # A share created before the removal keeps its webhook until it expires.
    loud = share()
    with app.state.sessions.begin() as db:
        db.get(UploadSession, loud).notify_webhook = "https://hooks.example.com/vaultdrop"
    assert browser.get(f"/api/files/{loud}/download").status_code == 200
    settings, email, webhook, event = sent[0]
    assert (email, webhook) == (None, "https://hooks.example.com/vaultdrop")
    assert event["share_ref"] == loud[:8] and event["action"] == "downloaded"
    assert (event["uses_spent"], event["uses_allowed"]) == (1, 2)
