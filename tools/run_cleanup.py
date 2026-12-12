"""Run one cleanup pass outside the web app, for the scheduled GitHub Actions job.

Needs only DATABASE_URL (the restricted runtime role) and, for R2, the R2_* variables,
so the job never holds the HMAC key or Turnstile secret.
"""

import logging
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402

from backend.cleanup import cleanup_all  # noqa: E402
from backend.config import ROOT, Settings, load_database_url  # noqa: E402
from backend.security import verify_database_role  # noqa: E402
from backend.storage.local import LocalStorage  # noqa: E402
from backend.storage.r2 import R2Storage  # noqa: E402


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    production = os.environ.get("APP_ENV") == "production"
    backend = os.environ.get("STORAGE_BACKEND", "local")
    if backend not in {"local", "r2"} or (production and backend != "r2"):
        raise RuntimeError("Configure local or R2 storage. Production requires R2.")
    settings = Settings(
        database_url=load_database_url(),
        storage_backend=backend,
        local_storage_dir=(ROOT / os.environ.get("LOCAL_STORAGE_DIR", "var/objects")).resolve(),
        max_file_bytes=1,  # Unused by cleanup.
        r2_account_id=os.environ.get("R2_ACCOUNT_ID", ""),
        r2_bucket=os.environ.get("R2_BUCKET", ""),
        r2_access_key_id=os.environ.get("R2_ACCESS_KEY_ID", ""),
        r2_secret_access_key=os.environ.get("R2_SECRET_ACCESS_KEY", ""),
    )
    storage = R2Storage(settings) if backend == "r2" else LocalStorage(settings.local_storage_dir)
    engine = create_engine(
        settings.database_url, pool_pre_ping=True, hide_parameters=True, isolation_level="READ COMMITTED",
    )
    try:
        if production:
            verify_database_role(engine)
        removed = cleanup_all(sessionmaker(engine), storage)
    finally:
        engine.dispose()
    logging.info("VaultDrop cleanup removed %d retired shares.", removed)


if __name__ == "__main__":
    main()
