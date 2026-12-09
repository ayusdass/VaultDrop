"""Pin same-origin scripts, including worker dependencies unsupported by native SRI."""

import base64
import hashlib
import json
import mimetypes
import re
from pathlib import Path

from fastapi import HTTPException, Response
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool

from .config import ROOT

FRONTEND = ROOT / "frontend"
STATIC = FRONTEND / "static"
PATTERN = re.compile(r'((?:src|href)="(/static/[^"]+\.m?js|/static/[^"]+\.css)")')


def sri(data: bytes, algorithm="sha384") -> str:
    checksum = hashlib.new(algorithm, data).digest()
    return algorithm + "-" + base64.b64encode(checksum).decode("ascii")


MANIFEST = json.loads((FRONTEND / "integrity.json").read_text())
IMPORT_MAP = json.dumps({"integrity": {
    path: value for path, value in MANIFEST.items() if path.endswith((".js", ".mjs"))
}}, separators=(",", ":"))
MAP_CSP = sri(IMPORT_MAP.encode(), "sha256")


def verify_assets() -> None:
    expected = {f"/static/{p.relative_to(STATIC).as_posix()}" for p in STATIC.rglob("*")
                if p.is_file() and p.suffix in {".js", ".mjs", ".css"}}
    if expected != MANIFEST.keys():
        raise RuntimeError("The frontend integrity manifest does not match the asset inventory.")
    for url, value in MANIFEST.items():
        path = STATIC / url.removeprefix("/static/")
        if sri(path.read_bytes()) != value:
            raise RuntimeError(f"Invalid frontend integrity hash for {url}.")


def page(filename: str, **replacements) -> HTMLResponse:
    source = (FRONTEND / filename).read_text()
    source = PATTERN.sub(lambda m: f'{m[1]} integrity="{MANIFEST[m[2]]}" crossorigin="anonymous"', source)
    if 'type="module"' in source:
        source = source.replace("<head>", f'<head>\n  <script type="importmap">{IMPORT_MAP}</script>', 1)
    for name, value in replacements.items():
        source = source.replace(f"<!--{name}-->", value)
    return HTMLResponse(source)


class IntegrityStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope):
        if Path(path).suffix not in {".js", ".mjs", ".css"}:
            return await super().get_response(path, scope)
        if scope["method"] not in {"GET", "HEAD"}:
            raise HTTPException(405)
        integrity = MANIFEST.get(f"/static/{path}")
        if integrity is None:
            raise HTTPException(404)
        try:
            data = await run_in_threadpool((STATIC / path).read_bytes)
        except OSError:
            raise HTTPException(404) from None
        if sri(data) != integrity:
            raise HTTPException(503, "Static asset failed verification.")
        return Response(data if scope["method"] == "GET" else b"", media_type=mimetypes.guess_type(path)[0],
                        headers={"Content-Length": str(len(data))})
