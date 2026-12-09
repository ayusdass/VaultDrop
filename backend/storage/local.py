"""Local disk object store for development."""

import os
import shutil
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import BinaryIO

from .base import ObjectNotFound, StorageError


class LocalStorage:
    def __init__(self, root: Path):
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.root = root

    def put(self, object_id: str, source: BinaryIO) -> None:
        # Publish objects only after copying the full upload to the same filesystem.
        staged = None
        try:
            with NamedTemporaryFile(dir=self.root, delete=False) as target:
                staged = Path(target.name)
                shutil.copyfileobj(source, target, length=1024 * 1024)
            os.replace(staged, self.root / object_id)
            staged = None
        except OSError as exc:
            raise StorageError from exc
        finally:
            if staged is not None:
                staged.unlink(missing_ok=True)

    def open(self, object_id: str) -> BinaryIO:
        try:
            return (self.root / object_id).open("rb")
        except FileNotFoundError as exc:
            raise ObjectNotFound from exc
        except OSError as exc:
            raise StorageError from exc

    def delete(self, object_id: str) -> None:
        try:
            (self.root / object_id).unlink(missing_ok=True)
        except OSError as exc:
            raise StorageError from exc
