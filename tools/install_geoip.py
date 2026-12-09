"""Install the optional GeoLite2 Country data during a Render build."""

import base64
import io
import os
import shutil
import tarfile
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

import maxminddb
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
EDITION = "GeoLite2-Country"
FILENAME = f"{EDITION}.mmdb"
URL = f"https://download.maxmind.com/geoip/databases/{EDITION}/download?suffix=tar.gz"
MAX_BYTES = 64 * 1024 * 1024


class HTTPSRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urlsplit(newurl).scheme != "https":
            raise URLError("Non-HTTPS redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch_archive(account: str, key: str) -> bytes:
    request = Request(URL)
    token = base64.b64encode(f"{account}:{key}".encode()).decode()
    # urllib drops this header when following MaxMind's storage redirect.
    request.add_unredirected_header("Authorization", f"Basic {token}")
    try:
        with build_opener(HTTPSRedirect()).open(request, timeout=30) as response:
            data = response.read(MAX_BYTES + 1)
    except (URLError, OSError):
        raise SystemExit("GeoLite2 download failed. Check the MaxMind account and license key.") from None
    if len(data) > MAX_BYTES:
        raise SystemExit("The GeoLite2 archive exceeds the installer limit.")
    return data


def install(data: bytes, destination: Path) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        member = next((item for item in archive if Path(item.name).name == FILENAME), None)
        if member is None or not member.isfile() or not 0 < member.size <= MAX_BYTES:
            raise ValueError("Missing or invalid country database")
        with NamedTemporaryFile(dir=destination.parent, delete=False) as staging:
            temporary = Path(staging.name)
        try:
            with archive.extractfile(member) as source, temporary.open("wb") as output:
                shutil.copyfileobj(source, output)
            with maxminddb.open_database(str(temporary)) as reader:
                if reader.metadata().database_type != EDITION:
                    raise ValueError("Unexpected database edition")
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)


def main() -> None:
    load_dotenv(ROOT / ".env")
    account = os.environ.get("MAXMIND_ACCOUNT_ID")
    key = os.environ.get("MAXMIND_LICENSE_KEY")
    if not account and not key:
        return
    target = os.environ.get("GEOIP_COUNTRY_DB")
    if not account or not key or not target:
        raise SystemExit("Set MAXMIND_ACCOUNT_ID, MAXMIND_LICENSE_KEY, and GEOIP_COUNTRY_DB together.")
    destination = (ROOT / target).resolve()
    if destination.is_relative_to(ROOT / "frontend") or destination.suffix != ".mmdb":
        raise SystemExit("GEOIP_COUNTRY_DB must be a .mmdb path outside the frontend.")
    try:
        install(fetch_archive(account, key), destination)
    except (maxminddb.InvalidDatabaseError, OSError, ValueError, tarfile.TarError):
        raise SystemExit("The GeoLite2 Country database could not be installed.") from None
    print("Installed the GeoLite2 Country database.")


if __name__ == "__main__":
    main()
