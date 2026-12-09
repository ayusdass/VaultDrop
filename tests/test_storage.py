from dataclasses import replace
from io import BytesIO
from pathlib import Path

import pytest
from botocore.response import StreamingBody
from botocore.stub import ANY, Stubber
from sqlalchemy.engine import make_url

from backend.config import Settings
from backend.storage.base import ObjectNotFound, StorageError
from backend.storage.local import LocalStorage
from backend.storage.r2 import R2Storage

OBJECT_ID = "4" * 32


def test_local_storage_does_not_publish_partial_object(tmp_path):
    class InterruptedUpload:
        def read(self, _size):
            raise OSError("Interrupted")

    storage = LocalStorage(tmp_path / "objects")
    storage.put(OBJECT_ID, BytesIO(b"original"))
    with pytest.raises(StorageError):
        storage.put(OBJECT_ID, InterruptedUpload())
    with storage.open(OBJECT_ID) as stored:
        assert stored.read() == b"original"
    assert [path.name for path in storage.root.iterdir()] == [OBJECT_ID]
    storage.delete(OBJECT_ID)
    storage.delete(OBJECT_ID)
    with pytest.raises(ObjectNotFound):
        storage.open(OBJECT_ID)


def test_r2_uses_private_object_api(tmp_path):
    settings = Settings(
        database_url=make_url("postgresql+psycopg://localhost/vaultdrop"),
        storage_backend="r2",
        local_storage_dir=tmp_path,
        max_file_bytes=32,
        r2_account_id="a" * 32,
        r2_bucket="test-bucket",
        r2_access_key_id="test-access",
        r2_secret_access_key="test-secret",
    )
    storage = R2Storage(settings)
    assert storage.client.meta.endpoint_url == f"https://{settings.r2_account_id}.r2.cloudflarestorage.com"

    expected = {"Bucket": settings.r2_bucket, "Key": OBJECT_ID}
    payload = b"test bytes"
    stream = StreamingBody(BytesIO(payload), len(payload))
    with Stubber(storage.client) as stub:
        put = {**expected, "Body": ANY, "ContentType": "application/octet-stream", "CacheControl": "private, no-store", "ChecksumAlgorithm": "CRC32"}
        stub.add_response("put_object", {}, put)
        stub.add_response("get_object", {"Body": stream}, expected)
        stub.add_response("delete_object", {}, expected)
        stub.add_client_error("get_object", service_error_code="NoSuchKey", expected_params=expected)
        storage.put(OBJECT_ID, BytesIO(payload))
        body = storage.open(OBJECT_ID)
        try:
            assert body.read(len(payload)) == payload
        finally:
            body.close()
        storage.delete(OBJECT_ID)
        with pytest.raises(ObjectNotFound):
            storage.open(OBJECT_ID)
        stub.assert_no_pending_responses()

    with pytest.raises(RuntimeError, match="Configure the R2 account"):
        R2Storage(replace(settings, r2_access_key_id=""))



def test_presigned_legacy_preview_requires_its_range():
    from urllib.parse import parse_qs, urlsplit

    storage = R2Storage(Settings(
        database_url=make_url("postgresql://localhost/demo"),
        storage_backend="r2", local_storage_dir=Path("."), max_file_bytes=500_000_000,
        r2_account_id="a" * 32, r2_bucket="bucket", r2_access_key_id="test", r2_secret_access_key="test",
    ))
    result = urlsplit(storage.presign("the-object", byte_range="bytes=0-4131"))
    params = parse_qs(result.query)
    assert result.hostname == f"{'a' * 32}.r2.cloudflarestorage.com"
    assert params["X-Amz-Expires"] == ["60"]
    assert params["X-Amz-SignedHeaders"] == ["host;range"]
