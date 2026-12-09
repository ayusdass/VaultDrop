"""Storage works with opaque object IDs and byte streams."""

from typing import BinaryIO, Protocol


class ReadableObject(Protocol):
    def read(self, size: int) -> bytes: ...
    def close(self) -> None: ...


class ObjectStorage(Protocol):
    def put(self, object_id: str, source: BinaryIO) -> None: ...
    def open(self, object_id: str) -> ReadableObject: ...
    def delete(self, object_id: str) -> None: ...


class StorageError(Exception):
    """The object store could not complete an operation."""


class ObjectNotFound(StorageError):
    """The object does not exist."""
