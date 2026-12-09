"""Private Cloudflare R2 object store using the S3 API."""

import re
from typing import BinaryIO

import boto3
from boto3.exceptions import Boto3Error
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from backend.config import Settings

from .base import ObjectNotFound, ReadableObject, StorageError


class R2Storage:
    def __init__(self, settings: Settings):
        if not re.fullmatch(r"[0-9a-f]{32}", settings.r2_account_id) or not all(
            (settings.r2_bucket, settings.r2_access_key_id, settings.r2_secret_access_key)
        ):
            raise RuntimeError("Configure the R2 account ID, bucket, and access credentials.")
        self.bucket = settings.r2_bucket
        self.origin = f"https://{settings.r2_account_id}.r2.cloudflarestorage.com"
        self.client = boto3.client(
            "s3",
            endpoint_url=self.origin,
            config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
            region_name="auto",
            aws_access_key_id=settings.r2_access_key_id,
            aws_secret_access_key=settings.r2_secret_access_key,
        )

    def put(self, object_id: str, source: BinaryIO) -> None:
        try:
            self.client.upload_fileobj(
                source, self.bucket, object_id,
                ExtraArgs={"ContentType": "application/octet-stream", "CacheControl": "private, no-store"},
            )
        except (Boto3Error, BotoCoreError, ClientError, OSError) as exc:
            raise StorageError from exc

    def require_object(self, object_id: str) -> None:
        try:
            self.client.head_object(Bucket=self.bucket, Key=object_id)
        except ClientError as exc:
            if exc.response["Error"]["Code"] in {"NoSuchKey", "NotFound", "404"}:
                raise ObjectNotFound from exc
            raise StorageError from exc
        except BotoCoreError as exc:
            raise StorageError from exc

    def presign(self, object_id: str, *, byte_range: str | None = None) -> str:
        params = {"Bucket": self.bucket, "Key": object_id}
        if byte_range is not None:
            params["Range"] = byte_range
        try:
            return self.client.generate_presigned_url("get_object", Params=params, ExpiresIn=60)
        except (BotoCoreError, ClientError) as exc:
            raise StorageError from exc

    def open(self, object_id: str) -> ReadableObject:
        try:
            return self.client.get_object(Bucket=self.bucket, Key=object_id)["Body"]
        except ClientError as exc:
            if exc.response["Error"]["Code"] in {"NoSuchKey", "NotFound", "404"}:
                raise ObjectNotFound from exc
            raise StorageError from exc
        except BotoCoreError as exc:
            raise StorageError from exc

    def delete(self, object_id: str) -> None:
        try:
            self.client.delete_object(Bucket=self.bucket, Key=object_id)
        except (BotoCoreError, ClientError) as exc:
            raise StorageError from exc
